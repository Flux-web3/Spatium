// The daily backup workflow runs in a PUBLIC repository: its logs and artifacts are readable by anyone.
// These tests prove that (1) nothing it uploads is clear text, (2) a failed encryption never leads to an upload,
// and (3) failure output never prints raw database errors, connection strings, passwords or check details.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { ARTIFACT_MAGIC, decryptFile, encryptFile } from "../../apps/worker/dist/backup/crypto.js";
import { RestoreRefusedError, assertLocalRestoreServer, restoreTest } from "../../apps/worker/dist/backup/restore.js";
import { summarize } from "../../scripts/ops/backup-run-summary.mjs";

const SEAL = "scripts/ops/encrypt-backup-sidecars.mjs";
const SUMMARY = "scripts/ops/backup-run-summary.mjs";
const WORKFLOW = readFileSync(".github/workflows/spatium-production-database.yml", "utf8");

// A fake token in the Supabase personal-access-token shape, built at runtime so secret scanners do not flag it.
const FAKE_TOKEN = ["sbp", "0123456789abcdef".repeat(2) + "01234567"].join("_");
// Every string below must never appear in public output.
const SECRETS = [
  "hunter2-s3cret",
  "postgresql://postgres.xvlahjereqrwamjhnqhc:hunter2-s3cret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres",
  "aws-0-eu-central-1.pooler.supabase.com",
  "xvlahjereqrwamjhnqhc",
  FAKE_TOKEN,
  "vie_restore_test_20261222",
];
const RAW_PG_ERROR = `connection to server at "aws-0-eu-central-1.pooler.supabase.com" (3.65.1.2), port 5432 failed: FATAL:  password authentication failed for user "postgres.xvlahjereqrwamjhnqhc" (postgresql://postgres.xvlahjereqrwamjhnqhc:hunter2-s3cret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres) token ${FAKE_TOKEN}`;

const dirs = [];
const tempDir = () => { const d = mkdtempSync(path.join(tmpdir(), "spatium-daily-")); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const node = (args, env = {}) => spawnSync(process.execPath, args, { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
const assertNoSecrets = (text, label) => { for (const s of SECRETS) assert.ok(!text.includes(s), `${label} leaked: ${s.slice(0, 24)}…`); };
const isEncrypted = file => readFileSync(file).subarray(0, ARTIFACT_MAGIC.length).equals(ARTIFACT_MAGIC);
const sha256 = file => createHash("sha256").update(readFileSync(file)).digest("hex");

// --- Sanitised failure output -------------------------------------------------------------------------------

test("backup failure summary prints status and backup id only, never the raw PostgreSQL error or stderr", () => {
  const d = tempDir();
  const json = { status: "failed", backupId: null, manifest: null, error: RAW_PG_ERROR };
  writeFileSync(path.join(d, "backup.json"), JSON.stringify(json));
  writeFileSync(path.join(d, "backup.stderr"), RAW_PG_ERROR + "\n" + "at Client.connect (pg) " + SECRETS[1] + "\n");
  const dest = tempDir();
  const r = node([SUMMARY, "backup", path.join(d, "backup.json"), path.join(d, "backup.stderr"), dest]);
  assert.equal(r.status, 0);
  const out = r.stdout + r.stderr;
  assertNoSecrets(out, "backup summary");
  assert.doesNotMatch(out, /password authentication failed|FATAL/u);
  const summary = JSON.parse(r.stdout.split("\n")[0]);
  assert.equal(summary.status, "failed");
  assert.equal(summary.backupId, null);
  assert.match(summary.error, /^present \(\d+ chars withheld\)$/u);
  assert.equal(summary.stderr, "2 lines withheld");
  // The full output is kept for the owner, and only inside the upload directory (encrypted later).
  const diag = JSON.parse(readFileSync(path.join(dest, "backup.diagnostics.json"), "utf8"));
  assert.equal(diag.result.error, RAW_PG_ERROR);
});

test("restore failure summary names failed checks but never prints check details, odd check names or the target database", () => {
  const d = tempDir();
  const report = {
    backupId: "bk_20261222T031700Z_ab12", result: "failed", targetDatabase: "vie_restore_test_20261222",
    checks: {
      artifact_checksum: { ok: true, detail: "sha256 vs manifest" },
      migrations_match_manifest: { ok: false, detail: RAW_PG_ERROR },
      "bad name; password=hunter2-s3cret": { ok: false, detail: "x" },
    },
  };
  writeFileSync(path.join(d, "restore.json"), JSON.stringify(report));
  const r = node([SUMMARY, "restore", path.join(d, "restore.json"), path.join(d, "missing.stderr")]);
  const out = r.stdout + r.stderr;
  assertNoSecrets(out, "restore summary");
  const summary = JSON.parse(r.stdout.split("\n")[0]);
  assert.deepEqual(summary.failedChecks, ["migrations_match_manifest"]);
  assert.equal(summary.unnamedFailedChecks, 1);
  assert.deepEqual(summary.checks, { total: 3, failed: 2 });
  assert.equal(summary.checkDetails, "withheld");
  assert.equal(summary.stderr, "empty");
});

test("unexpected values are withheld, not echoed; unparseable output reports only its size", () => {
  assert.equal(summarize("backup", { status: "completed password=hunter2-s3cret", backupId: SECRETS[1] }, "", "").status, "withheld");
  assert.equal(summarize("backup", { status: "completed", backupId: SECRETS[1] }, "", "").backupId, "withheld");
  const raw = "not json " + RAW_PG_ERROR;
  const s = summarize("backup", null, raw, "");
  assert.equal(s.output, `unparseable (${raw.length} bytes withheld)`);
  assertNoSecrets(JSON.stringify(s), "unparseable summary");
});

// --- Encryption, plaintext deletion, checksums ----------------------------------------------------------------

async function uploadDir(key) {
  const dir = tempDir();
  const id = "bk_20261222T031700Z_ab12";
  const dump = path.join(dir, "dump.plain");
  writeFileSync(dump, randomBytes(4096));
  await encryptFile(dump, path.join(dir, id + ".dump.spatium-backup"), key, { backupId: id, keyReference: "production", createdAt: "2026-12-22T03:17:00Z" });
  rmSync(dump);
  const plain = {
    [id + ".manifest.json"]: JSON.stringify({ backupId: id, source: SECRETS[1] }),
    [id + ".restore-report.json"]: JSON.stringify({ backupId: id, targetDatabase: SECRETS[5] }),
    "backup.diagnostics.json": JSON.stringify({ stderr: RAW_PG_ERROR }),
    "restore.diagnostics.json": JSON.stringify({ stderr: RAW_PG_ERROR }),
  };
  for (const [name, body] of Object.entries(plain)) writeFileSync(path.join(dir, name), body);
  return { dir, plain };
}

test("sealing encrypts every sidecar, deletes the clear text, writes verifiable SHA256SUMS and round-trips", async () => {
  const key = randomBytes(32);
  const { dir, plain } = await uploadDir(key);
  const r = node([SEAL, dir], { SPATIUM_BACKUP_KEY_PRODUCTION: key.toString("base64") });
  assert.equal(r.status, 0, r.stderr);
  assertNoSecrets(r.stdout + r.stderr, "seal output");
  const files = readdirSync(dir).sort();
  for (const name of Object.keys(plain)) assert.ok(!files.includes(name), "clear text left behind: " + name);
  for (const name of files.filter(f => f !== "SHA256SUMS")) assert.ok(isEncrypted(path.join(dir, name)), name + " is not encrypted");
  for (const name of files) assertNoSecrets(readFileSync(path.join(dir, name), "latin1"), name);
  // Checksums cover exactly the encrypted files and match their bytes.
  const sums = readFileSync(path.join(dir, "SHA256SUMS"), "utf8").trim().split("\n").map(l => l.split(/\s+/u));
  assert.deepEqual(sums.map(([, n]) => n), files.filter(f => f !== "SHA256SUMS"));
  for (const [hash, name] of sums) assert.equal(hash, sha256(path.join(dir, name)), name);
  // The owner can decrypt each sidecar back to the exact original.
  const keys = { name: "test", key: () => key };
  for (const [name, body] of Object.entries(plain)) {
    const out = path.join(tempDir(), "out");
    await decryptFile(path.join(dir, name + ".spatium-backup"), out, keys);
    assert.equal(readFileSync(out, "utf8"), body);
  }
  // A wrong key cannot decrypt.
  await assert.rejects(decryptFile(path.join(dir, Object.keys(plain)[0] + ".spatium-backup"), path.join(tempDir(), "x"), { name: "w", key: () => randomBytes(32) }));
});

test("an unexpected clear-text file stops sealing with exit 1 and no SHA256SUMS", async () => {
  const key = randomBytes(32);
  const { dir } = await uploadDir(key);
  writeFileSync(path.join(dir, "notes.txt"), RAW_PG_ERROR);
  const r = node([SEAL, dir], { SPATIUM_BACKUP_KEY_PRODUCTION: key.toString("base64") });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unexpected clear-text file in the upload directory: notes\.txt/u);
  assertNoSecrets(r.stdout + r.stderr, "rejection output");
  assert.ok(!existsSync(path.join(dir, "SHA256SUMS")));
});

test("a missing or malformed key stops sealing before anything is written", async () => {
  for (const bad of ["", "c2hvcnQ=", "not base64 !!"]) {
    const { dir, plain } = await uploadDir(randomBytes(32));
    const r = node([SEAL, dir], { SPATIUM_BACKUP_KEY_PRODUCTION: bad });
    assert.notEqual(r.status, 0);
    assert.ok(!existsSync(path.join(dir, "SHA256SUMS")));
    for (const name of Object.keys(plain)) assert.ok(existsSync(path.join(dir, name)), "left untouched for diagnosis: " + name);
  }
});

// --- Workflow wiring ------------------------------------------------------------------------------------------

function step(name) {
  const start = WORKFLOW.indexOf("- name: " + name);
  assert.ok(start >= 0, "missing step: " + name);
  const next = WORKFLOW.indexOf("\n      - name:", start + 1);
  return WORKFLOW.slice(start, next < 0 ? undefined : next);
}

test("workflow: no unattended schedule; manual dispatch only", () => {
  assert.doesNotMatch(WORKFLOW, /^\s*schedule:/mu);
  assert.doesNotMatch(WORKFLOW, /^\s*-\s*cron:/mu);
  assert.match(WORKFLOW, /^\s*workflow_dispatch:/mu);
});

test("workflow: the backup step never prints raw stderr, PostgreSQL errors or check details", () => {
  const s = step("Encrypted backup and restore test");
  assert.doesNotMatch(s, /cat\s+"?\$RUNNER_TEMP/u, "raw files are never printed");
  assert.doesNotMatch(s, /\.error\b|\.detail\b|targetDatabase/u, "error text, check details and database names are never selected for output");
  assert.match(s, /scripts\/ops\/backup-run-summary\.mjs/u);
  assert.match(s, /summary backup/u);
  assert.match(s, /summary restore/u);
});

test("workflow: upload happens only after sealing succeeded, and only ciphertext is uploaded", () => {
  const seal = step("Encrypt the manifest and restore report");
  assert.match(seal, /id: seal/u);
  assert.match(seal, /set -euo pipefail/u);
  const run = seal.indexOf("node scripts/ops/encrypt-backup-sidecars.mjs");
  const flag = seal.indexOf('echo "upload=true" >> "$GITHUB_OUTPUT"');
  assert.ok(run > 0 && flag > run, "upload=true is set only after the sealing command returned 0 (set -e stops the step otherwise)");
  const upload = step("Keep the encrypted artifact");
  assert.match(upload, /steps\.seal\.outputs\.upload == 'true'/u);
  assert.match(upload, /if-no-files-found: error/u);
  assert.match(upload, /retention-days: 30/u);
  assert.ok(WORKFLOW.indexOf("id: seal") < WORKFLOW.indexOf("actions/upload-artifact@"), "sealing runs before upload");
});

// --- The restore test never reaches production ----------------------------------------------------------------

test("restore: a remote restore server is refused before any connection; loopback is accepted", async () => {
  for (const url of [SECRETS[1], "postgres://u:p@192.0.2.1:5432/postgres", "postgres://u:p@localhost.example.com/postgres",
    "postgres://u:p@127.0.0.1:5432/postgres?host=db.example.com", "postgres://u:p@127.0.0.1:5432/postgres?hostaddr=192.0.2.1"]) {
    assert.throws(() => assertLocalRestoreServer(url), e => e instanceof RestoreRefusedError && !e.message.includes("hunter2"));
    // Only adminUrl is given: reaching the destination or a database would fail with a different error.
    await assert.rejects(restoreTest({ adminUrl: url, backupId: "bk-1", environment: "production" }), RestoreRefusedError);
  }
  for (const url of ["postgres://u:p@127.0.0.1:55432/postgres?sslmode=disable", "postgres://u:p@localhost/postgres", "postgres://u:p@[::1]:5432/postgres"]) assertLocalRestoreServer(url);
});

test("workflow: the restore test uses an isolated loopback PostgreSQL 17, never the production secret", () => {
  const backup = step("Encrypted backup and restore test");
  const admin = /SPATIUM_RESTORE_ADMIN_DATABASE_URL: (\S.*)/u.exec(backup)[1];
  assert.doesNotMatch(admin, /secrets\./u);
  assertLocalRestoreServer(admin);
  assert.equal(new URL(admin).searchParams.get("sslmode"), "disable", "overrides the job's PGSSLMODE=verify-full for pg_restore on loopback only");
  assert.match(WORKFLOW, /^      PGSSLMODE: verify-full$/mu, "production connections stay verify-full");
  assert.match(WORKFLOW, /^      VIE_DATABASE_SSL_MODE: verify-full$/mu);
  const server = step("Isolated PostgreSQL 17 for the restore test");
  assert.match(server, /if: env\.OPERATION == 'backup'/u);
  assert.match(server, /--publish 127\.0\.0\.1:55432:5432 postgres:17/u);
  assert.ok(WORKFLOW.indexOf("Isolated PostgreSQL 17 for the restore test") < WORKFLOW.indexOf("Encrypted backup and restore test"));
});

test("workflow: backup is main-only, install steps never see the database URL, the restore data is removed", () => {
  assert.match(step("Isolated PostgreSQL 17 for the restore test"), /\[ "\$GITHUB_REF" = refs\/heads\/main \] \|\| \{ echo "::error::backup runs from main only"; exit 1; \}\n\s+docker run/u);
  for (const name of ["Install and build", "PostgreSQL 17 client tools", "Isolated PostgreSQL 17 for the restore test"]) assert.match(step(name), /^ {10}DATABASE_URL: ""/mu, name);
  assert.match(step("Checkout"), /persist-credentials: false/u);
  const cleanup = step("Remove the restore server and its data");
  assert.match(cleanup, /always\(\) && steps\.approved\.outcome == 'success' && env\.OPERATION == 'backup'/u, "also after a failure, but never in a run that was not approved");
  assert.match(cleanup, /docker rm --force --volumes spatium-restore/u);
  assert.match(WORKFLOW, /^permissions:\n  contents: read\n(?:  actions: read[^\n]*\n)?\n/mu, "read-only token");
  assert.doesNotMatch(WORKFLOW, /event_name == 'schedule'/u);
});

test("documentation does not promise a scheduled backup", () => {
  assert.match(readFileSync("deploy/supabase/README.md", "utf8"), /no automatic backup/u);
  assert.match(readFileSync("docs/FREE-TIER-DEPLOYMENT.md", "utf8"), /run by hand \(no schedule\)/u);
  for (const f of ["deploy/supabase/README.md", "docs/FREE-TIER-DEPLOYMENT.md", "docs/TELEGRAM-SETUP.md", "docs/IMPLEMENTATION-STATUS.md", "docs/VIE-009-SPATIUM-PRODUCT.md",
    "docs/VIE-010-LIVE-MARKET-SCANNING.md", "docs/runbooks/one-off-full-backup.md", "docs/release/MIGRATION-CHECKSUM-RECONCILIATION-019-025.md"]) {
    assert.doesNotMatch(readFileSync(f, "utf8"), /daily encrypted (backup|`pg_dump`)|the daily backup|runs daily|first scheduled backup|03:17/iu, f);
  }
});
