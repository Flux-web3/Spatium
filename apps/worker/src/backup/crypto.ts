import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, openSync, readSync, rmSync, statSync } from "node:fs";
import { pipeline } from "node:stream/promises";

/**
 * Backup artifact encryption: AES-256-GCM (authenticated), streaming.
 *
 * Artifact layout: MAGIC | uint32 BE header length | header JSON | ciphertext | 16-byte GCM tag.
 * The header (backup id, key reference, algorithm, IV, created-at) is the
 * GCM additional authenticated data, so a modified header, ciphertext or tag
 * fails authentication. The key itself is never written anywhere: only its
 * reference, resolved at runtime through a KeyProvider (a managed KMS in
 * production once approved; an ephemeral key in CI).
 */
export const ARTIFACT_MAGIC = Buffer.from("SPATIUM-BACKUP-1\n", "utf8");
export const ENCRYPTION_ALGORITHM = "AES-256-GCM";
export const ENCRYPTION_FORMAT_VERSION = "spatium-backup-encryption-v1";
const TAG_BYTES = 16;

export interface KeyProvider {
  readonly name: string;
  /** Returns a 32-byte key for the reference, or throws. Never logs the key. */
  key(reference: string): Buffer;
}

export class BackupKeyError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BackupKeyError";
  }
}

/**
 * Keys from environment variables SPATIUM_BACKUP_KEY_<REF> (base64, 32 bytes),
 * injected by the hosting secret store. Placeholder for an approved KMS adapter.
 */
export class EnvironmentKeyProvider implements KeyProvider {
  public readonly name = "environment-secret";
  public constructor(private readonly env: Readonly<Record<string, string | undefined>>) {}

  public key(reference: string): Buffer {
    if (!/^[a-z0-9-]{3,40}$/u.test(reference)) throw new BackupKeyError("Invalid key reference.");
    const raw = this.env["SPATIUM_BACKUP_KEY_" + reference.toUpperCase().replace(/-/gu, "_")];
    if (raw === undefined || raw === "") throw new BackupKeyError("No key material configured for reference " + reference + ".");
    const key = Buffer.from(raw, "base64");
    if (key.length !== 32) throw new BackupKeyError("Key for reference " + reference + " must be 32 bytes (base64).");
    return key;
  }
}

/** Ephemeral in-memory keys for tests and CI only. */
export class EphemeralKeyProvider implements KeyProvider {
  public readonly name = "ephemeral-test";
  private readonly keys = new Map<string, Buffer>();
  public key(reference: string): Buffer {
    let k = this.keys.get(reference);
    if (k === undefined) {
      k = randomBytes(32);
      this.keys.set(reference, k);
    }
    return k;
  }
}

export interface ArtifactHeader {
  readonly format: string;
  readonly algorithm: string;
  readonly backupId: string;
  readonly keyReference: string;
  readonly iv: string;
  readonly createdAt: string;
}

export async function encryptFile(plainPath: string, outPath: string, key: Buffer, header: Omit<ArtifactHeader, "iv" | "format" | "algorithm">): Promise<ArtifactHeader> {
  if (key.length !== 32) throw new BackupKeyError("AES-256 needs a 32-byte key.");
  const iv = randomBytes(12);
  const full: ArtifactHeader = { format: ENCRYPTION_FORMAT_VERSION, algorithm: ENCRYPTION_ALGORITHM, ...header, iv: iv.toString("base64") };
  const headerBytes = Buffer.from(JSON.stringify(full), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(headerBytes.length);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(headerBytes);
  const out = createWriteStream(outPath, { mode: 0o600 });
  out.write(Buffer.concat([ARTIFACT_MAGIC, length, headerBytes]));
  await pipeline(createReadStream(plainPath), cipher, out, { end: false });
  await new Promise<void>((resolve, reject) => out.end(cipher.getAuthTag(), (error?: Error | null) => (error ? reject(error) : resolve())));
  return full;
}

export function readArtifactHeader(path: string): { header: ArtifactHeader; headerBytes: Buffer; dataStart: number } {
  const fd = openSync(path, "r");
  try {
    const prefix = Buffer.alloc(ARTIFACT_MAGIC.length + 4);
    if (readSync(fd, prefix, 0, prefix.length, 0) !== prefix.length || !prefix.subarray(0, ARTIFACT_MAGIC.length).equals(ARTIFACT_MAGIC)) {
      throw new BackupKeyError("Not a SPATIUM backup artifact.");
    }
    const len = prefix.readUInt32BE(ARTIFACT_MAGIC.length);
    if (len <= 0 || len > 64 * 1024) throw new BackupKeyError("Corrupt artifact header.");
    const headerBytes = Buffer.alloc(len);
    readSync(fd, headerBytes, 0, len, prefix.length);
    return { header: JSON.parse(headerBytes.toString("utf8")) as ArtifactHeader, headerBytes, dataStart: prefix.length + len };
  } finally {
    closeSync(fd);
  }
}

/** Authenticated decryption. A wrong key, or any modified byte, throws; the partial output is removed. */
export async function decryptFile(artifactPath: string, outPath: string, keys: KeyProvider): Promise<ArtifactHeader> {
  const { header, headerBytes, dataStart } = readArtifactHeader(artifactPath);
  if (header.format !== ENCRYPTION_FORMAT_VERSION || header.algorithm !== ENCRYPTION_ALGORITHM) throw new BackupKeyError("Unsupported artifact format.");
  const size = statSync(artifactPath).size;
  if (size < dataStart + TAG_BYTES) throw new BackupKeyError("Truncated artifact.");
  const tag = Buffer.alloc(TAG_BYTES);
  const fd = openSync(artifactPath, "r");
  readSync(fd, tag, 0, TAG_BYTES, size - TAG_BYTES);
  closeSync(fd);
  const decipher = createDecipheriv("aes-256-gcm", keys.key(header.keyReference), Buffer.from(header.iv, "base64"));
  decipher.setAAD(headerBytes);
  decipher.setAuthTag(tag);
  try {
    await pipeline(createReadStream(artifactPath, { start: dataStart, end: size - TAG_BYTES - 1 }), decipher, createWriteStream(outPath, { mode: 0o600 }));
  } catch (error) {
    rmSync(outPath, { force: true });
    throw new BackupKeyError("Authenticated decryption failed (wrong key or modified artifact): " + (error instanceof Error ? error.message : String(error)));
  }
  return header;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}
