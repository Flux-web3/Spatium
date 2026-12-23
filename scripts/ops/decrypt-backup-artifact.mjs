#!/usr/bin/env node
// Decrypt one SPATIUM backup artifact on an owner-controlled machine:
//   SPATIUM_BACKUP_KEY_PRODUCTION=<base64> node scripts/ops/decrypt-backup-artifact.mjs <artifact> <output-file>
// Authenticated (AES-256-GCM): a wrong key or any modified byte fails and leaves no output.
import { decryptFile } from "../../apps/worker/dist/backup/crypto.js";
const [artifact, out] = process.argv.slice(2);
if (!artifact || !out) { console.error("usage: decrypt-backup-artifact.mjs <artifact> <output-file>"); process.exit(2); }
const raw = process.env.SPATIUM_BACKUP_KEY_PRODUCTION ?? "";
const key = Buffer.from(raw, "base64");
if (key.length !== 32) { console.error("SPATIUM_BACKUP_KEY_PRODUCTION must be a base64 32-byte key"); process.exit(2); }
const header = await decryptFile(artifact, out, { name: "environment-secret", key: () => key });
console.log(JSON.stringify({ decrypted: out, backupId: header.backupId, createdAt: header.createdAt, algorithm: header.algorithm }));
