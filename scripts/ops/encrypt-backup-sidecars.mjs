#!/usr/bin/env node
// Encrypt the clear-text sidecar files a backup run leaves next to its encrypted artifact (the engine's
// <id>.manifest.json, the <id>.restore-report.json, and the backup/restore .diagnostics.json written by
// backup-run-summary.mjs), using the artifact's own format and key, and delete the clear-text originals. Run after the restore test (which reads the clear manifest) and before upload: the
// repository is public, so workflow artifacts are downloadable by anyone and must hold ciphertext only.
//   SPATIUM_BACKUP_KEY_PRODUCTION=<base64> node scripts/ops/encrypt-backup-sidecars.mjs <dir>
// Afterwards every file in <dir> is a SPATIUM-BACKUP-1 artifact, and SHA256SUMS lists them; otherwise it exits 1.
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ARTIFACT_MAGIC, encryptFile } from "../../apps/worker/dist/backup/crypto.js";

const dir = process.argv[2];
if (!dir) { console.error("usage: encrypt-backup-sidecars.mjs <dir>"); process.exit(2); }
const key = Buffer.from(process.env.SPATIUM_BACKUP_KEY_PRODUCTION ?? "", "base64");
if (key.length !== 32) { console.error("::error::SPATIUM_BACKUP_KEY_PRODUCTION must be a base64 32-byte key"); process.exit(1); }
const isEncrypted = file => {
  const fd = openSync(file, "r"); const head = Buffer.alloc(ARTIFACT_MAGIC.length);
  const n = readSync(fd, head, 0, head.length, 0); closeSync(fd);
  return n === head.length && head.equals(ARTIFACT_MAGIC);
};
rmSync(path.join(dir, "SHA256SUMS"), { force: true });
for (const name of readdirSync(dir).sort()) {
  const file = path.join(dir, name);
  if (isEncrypted(file)) continue;
  const diagnostics = /^(backup|restore)\.diagnostics\.json$/u.exec(name);
  const id = diagnostics ? "diagnostics-" + diagnostics[1] : name.replace(/\.(manifest|restore-report)\.json$/u, "");
  if (id === name) { console.error("::error::Unexpected clear-text file in the upload directory: " + name); process.exit(1); }
  await encryptFile(file, file + ".spatium-backup", key, { backupId: id, keyReference: "production", createdAt: new Date().toISOString() });
  rmSync(file);
  console.log("encrypted " + name);
}
const sums = [];
for (const name of readdirSync(dir).sort()) {
  const file = path.join(dir, name);
  if (!isEncrypted(file)) { console.error("::error::" + name + " is not encrypted"); process.exit(1); }
  sums.push(createHash("sha256").update(readFileSync(file)).digest("hex") + "  " + name);
}
writeFileSync(path.join(dir, "SHA256SUMS"), sums.join("\n") + (sums.length ? "\n" : ""));
console.log(sums.length + " encrypted files ready for upload");
