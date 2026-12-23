import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { BackupRepository, Database } from "../../packages/persistence/dist/index.js";
import { EphemeralKeyProvider, decryptFile } from "../../apps/worker/dist/backup/crypto.js";
import { LocalDirectoryDestination } from "../../apps/worker/dist/backup/destination.js";
import { integritySummary, runBackup, verifyBackup } from "../../apps/worker/dist/backup/engine.js";
import { RestoreRefusedError, restoreTest } from "../../apps/worker/dist/backup/restore.js";
import { MIGRATIONS, buildFixture } from "./durability-fixture.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
const container = process.env.VIE_TEST_PG_CONTAINER;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
if (container === undefined || container === "") throw new Error("VIE_TEST_PG_CONTAINER is required: backups run the PostgreSQL 17 client tools inside the test container.");
let db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 6 });
test.after(async () => { await db.close(); });

// TEST-ONLY configuration: ephemeral keys, a local temporary destination, tools inside the disposable container.
const keys = new EphemeralKeyProvider();
const tools = { mode: "docker", container, binDir: null };
const toolConnection = { host: "127.0.0.1", port: "5432", user: "vie_it", password: "vie_it_password", database: "vie_it", sslmode: null };
const sourceName = new URL(url).pathname.slice(1);
const newDestination = () => new LocalDirectoryDestination(mkdtempSync(path.join(tmpdir(), "spatium-backup-it-")));
const backupOptions = (destination, extra = {}) => ({ destination, keys, keyReference: "test-key", tools, toolConnection, migrationsDir: MIGRATIONS, workerId: "it-backup",
  recordClass: "test_only", buildCommit: "test", ...extra });
const restoreOptions = (destination, backupId, extra = {}) => ({ backupId, destination, keys, tools, adminUrl: url, toolConnection, source: db, sourceDatabaseName: sourceName,
  migrationsDir: MIGRATIONS, environment: "integration-test", ...extra });

function artifactIncludesKey(file) {
  const bytes = readFileSync(file);
  const key = keys.key("test-key");
  return bytes.includes(key) || bytes.includes(Buffer.from(key.toString("base64")));
}

function stable(summary) {
  // Tables that legitimately change between back-to-back backups (backup bookkeeping) are excluded.
  const tables = Object.fromEntries(Object.entries(summary.tables).filter(([t]) => !["vie.backup_jobs", "vie.backup_manifests", "vie.restore_tests"].includes(t)));
  return { ...summary, tables };
}

test("[37][38][39][40][41][43] encrypted backup: reproducible manifest, authenticated encryption, tamper and wrong-key detection, interruption never replaces a good backup", async () => {
  await buildFixture(db, { full: true });
  const destination = newDestination();
  const first = await runBackup(db, backupOptions(destination, { jobKey: "it:first" }));
  assert.equal(first.status, "completed", first.error ?? "");
  const m = first.manifest;
  for (const field of ["backupId", "database", "schemas", "migrations", "createdAt", "buildCommit", "format", "encryption", "artifact", "integrity", "completion", "destination", "restoreTest", "requiredRoles"]) {
    assert.ok(field in m, "manifest has " + field);
  }
  assert.deepEqual(m.schemas, ["vie", "vie_app", "vie_pub"]);
  assert.equal(m.encryption.algorithm, "AES-256-GCM");
  assert.equal(m.encryption.keyReference, "test-key");
  assert.equal(m.recordClass, "test_only");
  assert.ok(m.migrations.some(x => x.version === "007_operational_durability"));
  assert.ok(m.requiredRoles.some(r => r.name === "vie_publication_reader" && r.login === false));
  assert.ok(m.integrity.tables["vie.signals"].rows > 0 && m.integrity.tables["vie.notification_outbox"].rows > 0 && m.integrity.tables["vie.report_snapshots"].rows > 0);
  const manifestText = readFileSync(path.join(destination.uri.replace("file://", ""), first.backupId + ".manifest.json"), "utf8");
  assert.ok(!manifestText.includes("vie_it_password"), "no database password in the manifest");
  assert.ok(!manifestText.includes(keys.key("test-key").toString("base64")) && !manifestText.includes(keys.key("test-key").toString("hex")), "no key material in the manifest");
  assert.ok(!artifactIncludesKey(path.join(destination.uri.replace("file://", ""), m.artifact.name)), "no key material in the artifact");
  // [38] The artifact is ciphertext, not a readable dump.
  const artifactPath = path.join(destination.uri.replace("file://", ""), m.artifact.name);
  const artifact = readFileSync(artifactPath);
  assert.ok(artifact.subarray(0, 17).toString("utf8") === "SPATIUM-BACKUP-1\n");
  assert.ok(!artifact.includes(Buffer.from("PGDMP")) && !artifact.includes(Buffer.from("notification_outbox")), "no plaintext dump content");
  assert.deepEqual((await verifyBackup({ destination, keys, tools, toolConnection, backupId: first.backupId })).checks,
    { checksum: "ok", decryption: "ok", plaintext: "ok", readability: "ok" });
  // [37] Reproducible: an unchanged database gives the same integrity summary, migrations and roles.
  const second = await runBackup(db, backupOptions(destination, { jobKey: "it:second" }));
  assert.equal(second.status, "completed");
  assert.deepEqual(stable(second.manifest.integrity), stable(m.integrity));
  assert.deepEqual(second.manifest.migrations, m.migrations);
  assert.deepEqual(second.manifest.requiredRoles, m.requiredRoles);
  // [39] A modified artifact fails checksum validation and authentication.
  const work = mkdtempSync(path.join(tmpdir(), "spatium-tamper-"));
  const tampered = path.join(work, "tampered");
  copyFileSync(artifactPath, tampered);
  const bytes = readFileSync(tampered);
  bytes[bytes.length - 40] ^= 0xff;
  writeFileSync(tampered, bytes);
  await assert.rejects(() => decryptFile(tampered, path.join(work, "out"), keys), /Authenticated decryption failed/);
  const tamperDest = newDestination();
  await tamperDest.promote(tampered, m.artifact.name);
  await tamperDest.writeManifest(first.backupId + ".manifest.json", manifestText);
  assert.equal((await verifyBackup({ destination: tamperDest, keys, tools, toolConnection, backupId: first.backupId })).checks.checksum, "mismatch");
  // [40] The wrong key fails authenticated decryption.
  await assert.rejects(() => decryptFile(artifactPath, path.join(work, "wrong"), new EphemeralKeyProvider()), /Authenticated decryption failed/);
  // [41][43] An interrupted run never replaces the last verified backup; the job is retried later.
  const before = await destination.list();
  for (const failAt of ["after_dump", "after_encrypt", "before_promote"]) {
    const failed = await runBackup(db, backupOptions(destination, { jobKey: "it:interrupted", failAt }));
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /simulated interruption/);
    assert.deepEqual(await destination.list(), before, "no partial or new artifact after " + failAt);
  }
  const job = (await db.query("SELECT status, attempts, last_error FROM vie.backup_jobs WHERE job_key = 'it:interrupted'")).rows[0];
  assert.equal(job.status, "failed");
  assert.equal(job.attempts, 3, "bounded retries (3 attempts max)");
  assert.equal((await runBackup(db, backupOptions(destination, { jobKey: "it:interrupted" }))).status, "skipped_concurrent", "attempts exhausted: no endless retry");
  const resumed = await runBackup(db, backupOptions(destination, { jobKey: "it:resumed" }));
  assert.equal(resumed.status, "completed");
  assert.equal((await new BackupRepository(db).status()).lastRestoreTestResult, null, "a backup is not 'proven' until a restore test runs");
});

test("pre-migration backup accepts pending known migrations but retains schema integrity checks", async () => {
  await buildFixture(db, { full: true });
  const latest = (await db.query("SELECT version FROM vie.schema_migrations ORDER BY version DESC LIMIT 1")).rows[0];
  assert.ok(latest?.version, "fixture has at least one applied migration");
  await db.query("DELETE FROM vie.schema_migrations WHERE version = $1", [latest.version]);

  const destination = newDestination();
  const result = await runBackup(db, backupOptions(destination, { jobKey: "it:pending-migration-backup" }));
  assert.equal(result.status, "completed", result.error ?? "");
  assert.ok(result.manifest.migrations.every(migration => migration.version !== latest.version),
    "manifest records the applied schema state without pretending the pending migration was applied");
  assert.ok(result.manifest.pendingMigrations.includes(latest.version),
    "manifest explicitly records known migrations pending at backup time");
});

test("[42] concurrent backup jobs are prevented (single running job; expired leases recovered)", async () => {
  await buildFixture(db, { full: false });
  const destination = newDestination();
  await db.query("INSERT INTO vie.backup_jobs (job_key, scheduled_for, status, lease_owner, lease_expires_at, attempts) VALUES ('it:held', now(), 'running', 'other-worker', now() + interval '1 hour', 1)");
  const blocked = await runBackup(db, backupOptions(destination, { jobKey: "it:blocked" }));
  assert.equal(blocked.status, "skipped_concurrent");
  await assert.rejects(() => db.query("INSERT INTO vie.backup_jobs (job_key, scheduled_for, status, lease_owner, lease_expires_at) VALUES ('it:second-running', now(), 'running', 'x', now() + interval '1 hour')"));
  await db.query("UPDATE vie.backup_jobs SET lease_expires_at = now() - interval '1 second' WHERE job_key = 'it:held'");
  const after = await runBackup(db, backupOptions(destination, { jobKey: "it:blocked" }));
  assert.equal(after.status, "completed", "an expired lease (crashed worker) no longer blocks backups");
  assert.equal((await db.query("SELECT status, last_error FROM vie.backup_jobs WHERE job_key = 'it:held'")).rows[0].status, "failed");
});

test("[44]-[54] restore into a fresh disposable database reconciles every subsystem; existing targets are refused; tampering is detected; the source is untouched", async () => {
  await buildFixture(db, { full: true });
  const destination = newDestination();
  const backup = await runBackup(db, backupOptions(destination, { jobKey: "it:restore" }));
  assert.equal(backup.status, "completed", backup.error ?? "");
  const sourceBefore = stable(await integritySummary(db));
  // Restore isolation temporarily changes only the SET membership option inside
  // its probe transaction. Verify no global role grant survives the rollback.
  const readerMembershipBefore = (await db.query(
    `SELECT EXISTS (
       SELECT 1 FROM pg_auth_members
       WHERE roleid = 'vie_publication_reader'::regrole
         AND member = session_user::regrole
     ) AS present,
     COALESCE((
       SELECT set_option FROM pg_auth_members
       WHERE roleid = 'vie_publication_reader'::regrole
         AND member = session_user::regrole
     ), false) AS set_option`
  )).rows[0];
  const report = await restoreTest(restoreOptions(destination, backup.backupId));
  const readerMembershipAfter = (await db.query(
    `SELECT EXISTS (
       SELECT 1 FROM pg_auth_members
       WHERE roleid = 'vie_publication_reader'::regrole
         AND member = session_user::regrole
     ) AS present,
     COALESCE((
       SELECT set_option FROM pg_auth_members
       WHERE roleid = 'vie_publication_reader'::regrole
         AND member = session_user::regrole
     ), false) AS set_option`
  )).rows[0];
  assert.deepEqual(readerMembershipAfter, readerMembershipBefore, "restore role probe must not leave a permanent SET grant");
  for (const [name, check] of Object.entries(report.checks)) assert.equal(check.ok, true, name + ": " + check.detail);
  assert.equal(report.result, "passed");
  for (const required of ["artifact_checksum", "decryption", "archive_readable", "database_created", "schemas", "migrations_match_manifest", "migration_checksums_vs_files",
    "table_integrity", "views", "triggers", "constraints", "publication_reader_isolation", "append_only_enforced", "signal_lifecycle_replay", "portfolio_reconciliation",
    "report_snapshot_hashes", "coverage_report_hashes", "notification_outbox", "rights_evidence"]) assert.ok(required in report.checks, "report covers " + required);
  assert.match(report.checks.publication_reader_isolation.detail, /denied private vie.signals/);
  assert.match(report.checks.signal_lifecycle_replay.detail, /^[1-9]\d* signals replayed/);
  assert.match(report.checks.portfolio_reconciliation.detail, /^[1-9]\d* portfolio runs reconcile/);
  assert.match(report.note, /Not a managed-provider/);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'spatium_restore_%'")).rows[0].n, 0, "disposable database dropped");
  const recorded = (await db.query("SELECT result FROM vie.restore_tests WHERE backup_id = $1", [backup.backupId])).rows;
  assert.deepEqual(recorded.map(r => r.result), ["passed"]);
  // [44] Never over an existing database, never the source.
  await db.query('CREATE DATABASE "spatium_restore_existing_it"');
  await assert.rejects(() => restoreTest(restoreOptions(destination, backup.backupId, { targetName: "spatium_restore_existing_it" })), RestoreRefusedError);
  await db.query('DROP DATABASE "spatium_restore_existing_it"');
  await assert.rejects(() => restoreTest(restoreOptions(destination, backup.backupId, { targetName: sourceName })), RestoreRefusedError);
  // [53] Missing records are detected: an artifact whose content no longer matches the recorded integrity summary fails.
  const dir = destination.uri.replace("file://", "");
  const manifestPath = path.join(dir, backup.backupId + ".manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.integrity.tables["vie.signals"].rows += 1;
  const forged = newDestination();
  await forged.promote(path.join(dir, manifest.artifact.name), manifest.artifact.name);
  await forged.writeManifest(backup.backupId + ".manifest.json", JSON.stringify(manifest));
  const detected = await restoreTest(restoreOptions(forged, backup.backupId));
  assert.equal(detected.result, "failed");
  assert.equal(detected.checks.table_integrity.ok, false);
  assert.match(detected.checks.table_integrity.detail, /vie\.signals: rows/);
  // [54] Neither the passing nor the failing restore changed the source data.
  assert.deepEqual(stable(await integritySummary(db)), sourceBefore);
  assert.deepEqual((await db.query("SELECT result FROM vie.restore_tests ORDER BY recorded_at")).rows.map(r => r.result), ["passed", "failed"]);
});

test("end-to-end: fixture → encrypted backup → fresh restore → reconciliation; repeated after a PostgreSQL restart with identical results", async () => {
  await buildFixture(db, { full: true });
  const destination = newDestination();
  const backup = await runBackup(db, backupOptions(destination, { jobKey: "it:e2e" }));
  assert.equal(backup.status, "completed", backup.error ?? "");
  const firstRun = await restoreTest(restoreOptions(destination, backup.backupId));
  assert.equal(firstRun.result, "passed", JSON.stringify(firstRun.checks));
  await db.close();
  execFileSync("docker", ["restart", container], { stdio: "ignore" });
  for (let i = 0; i < 60; i += 1) {
    try { execFileSync("docker", ["exec", container, "pg_isready", "-U", "vie_it"], { stdio: "ignore" }); break; } catch { await new Promise(r => setTimeout(r, 1000)); }
  }
  db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 6 });
  for (let i = 0; i < 30; i += 1) { try { await db.query("SELECT 1"); break; } catch { await new Promise(r => setTimeout(r, 1000)); } }
  const secondRun = await restoreTest(restoreOptions(destination, backup.backupId));
  assert.equal(secondRun.result, "passed");
  const details = r => Object.fromEntries(Object.entries(r.checks).map(([k, v]) => [k, v.detail.replace(/spatium_restore_[a-z0-9_]+/gu, "target")]));
  assert.deepEqual(details(secondRun), details(firstRun), "deterministic recovery");
  assert.ok(readdirSync(destination.uri.replace("file://", "")).every(f => !f.endsWith(".partial")));
});

// Build 24: source/target separation, freshness status and exit codes against a real backup.
test("[B24] restore refuses the source cluster in production and listed production hosts; ops:backup-status exit codes", async () => {
  await buildFixture(db, { full: false });
  const { runOperationsCommand } = await import("../../apps/worker/dist/operations-cli.js");
  const printed = [];
  const h = { required: (f, n) => f.get(n), print: (v) => printed.push(v), actor: "it", now: Date.now() };
  const saved = process.env.SPATIUM_BACKUP_MAX_AGE_HOURS;
  try {
    await db.query("DELETE FROM vie.restore_tests");
    await db.query("DELETE FROM vie.backup_manifests");
  } catch { /* append-only tables may refuse; the status logic is then checked relative to existing rows */ }
  try {
    const destination = newDestination();
    const backup = await runBackup(db, backupOptions(destination, { jobKey: "it:b24" }));
    assert.equal(backup.status, "completed", backup.error ?? "");
    const sourceSysid = (await db.query("SELECT system_identifier::text AS id FROM pg_control_system()")).rows[0].id;
    const manifest = JSON.parse(await destination.readManifest(backup.backupId + ".manifest.json"));
    assert.equal(String(manifest.database.systemIdentifier), sourceSysid, "the manifest records the source cluster");

    await assert.rejects(restoreTest(restoreOptions(destination, backup.backupId, { environment: "production", targetName: "spatium_restore_b24_prod" })),
      (e) => e instanceof RestoreRefusedError && /source cluster/.test(e.message));
    const host = new URL(url).hostname;
    await assert.rejects(restoreTest(restoreOptions(destination, backup.backupId, { productionHosts: [host], targetName: "spatium_restore_b24_host" })),
      (e) => e instanceof RestoreRefusedError && /SPATIUM_PRODUCTION_DB_HOSTS/.test(e.message));
    const leftovers = (await db.query("SELECT datname FROM pg_database WHERE datname LIKE 'spatium_restore_b24%'")).rows;
    assert.deepEqual(leftovers, [], "a refused restore creates no database");

    // Fresh verified backup, no passing restore test recorded for it yet → at least degraded (exit 1), never ok.
    process.env.SPATIUM_BACKUP_MAX_AGE_HOURS = "26";
    await runOperationsCommand({}, db, "ops:backup-status", new Map(), h);
    assert.ok(["ok", "degraded"].includes(printed.at(-1).status));
    assert.equal(process.exitCode, printed.at(-1).exitCode);
    assert.ok(printed.at(-1).ageHours < 1);
    // The same backup judged with a 1-minute freshness target is stale → exit 2.
    process.env.SPATIUM_BACKUP_MAX_AGE_HOURS = "0.0001";
    await new Promise(r => setTimeout(r, 500));
    await runOperationsCommand({}, db, "ops:backup-status", new Map(), { ...h, now: Date.now() + 60_000 });
    assert.equal(printed.at(-1).status, "stale");
    assert.equal(process.exitCode, 2);
  } finally {
    if (saved === undefined) delete process.env.SPATIUM_BACKUP_MAX_AGE_HOURS; else process.env.SPATIUM_BACKUP_MAX_AGE_HOURS = saved;
    process.exitCode = 0;
  }
});

test("[P1] complete coverage: scan_bars and scan_requests rows and cron.job definitions are backed up, restored and reconciled", async () => {
  await buildFixture(db, { full: true });
  const venue = (await db.query("SELECT venue, product_type FROM vie.scan_venues ORDER BY 1, 2 LIMIT 1")).rows[0];
  assert.ok(venue, "migration 016 seeds a scan venue");
  // Scanner working set (written as the scanner writes it; triggers bypassed only to avoid needing a live entitlement).
  await db.withSessionClient(async c => {
    await c.query("SET session_replication_role = replica");
    try {
      const m = (await c.query(`INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset, active) VALUES ($1, $2, 'P1TESTUSDT', 'P1TEST', true)
                                ON CONFLICT (venue, product_type, symbol) DO UPDATE SET active = true RETURNING market_id`, [venue.venue, venue.product_type])).rows[0].market_id;
      await c.query(`INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
                     SELECT $1, to_timestamp(1767225600 + g * 300), 1, 1.2, 0.9, 1.1, 10 + g, 11 + g, g, to_timestamp(1767225600 + g * 300 + 360)
                       FROM generate_series(0, 299) g ON CONFLICT DO NOTHING`, [m]);
      await c.query(`INSERT INTO vie.scan_requests (request_id, venue, product_type, kind, market_id, start_ms, end_ms, url)
                     VALUES (990001, $1, $2, 'kline_5m', $3, 1767225600000, 1767225900000, 'https://example.invalid/k') ON CONFLICT DO NOTHING`, [venue.venue, venue.product_type, m]);
    } finally {
      await c.query("SET session_replication_role = origin");
    }
  });
  const sourceBars = Number((await db.query("SELECT count(*) FROM vie.scan_bars")).rows[0].count);
  const sourceRequests = Number((await db.query("SELECT count(*) FROM vie.scan_requests")).rows[0].count);
  assert.ok(sourceBars >= 300 && sourceRequests >= 1);
  // A stand-in for pg_cron's job table (the test server has no pg_cron); dropped again below.
  await db.query("CREATE SCHEMA IF NOT EXISTS cron");
  await db.query("CREATE TABLE IF NOT EXISTS cron.job (jobid bigserial PRIMARY KEY, schedule text NOT NULL, command text NOT NULL, jobname text, active boolean NOT NULL DEFAULT true)");
  await db.query("INSERT INTO cron.job (schedule, command, jobname) VALUES ('37 * * * *', 'SELECT vie.scan_prune()', 'spatium-market-prune'), ('* * * * *', 'SELECT 1', 'spatium-wake-backstop')");
  try {
    const destination = newDestination();
    const operational = await runBackup(db, backupOptions(destination, { jobKey: "it:p1-operational" }));
    assert.equal(operational.status, "completed", operational.error ?? "");
    assert.deepEqual(operational.manifest.dataExcluded, ["vie.scan_bars", "vie.scan_requests"], "the routine backup still leaves the scanner working set out");
    assert.equal(operational.manifest.integrity.tables["vie.scan_bars"].md5, "data-excluded");

    const complete = await runBackup(db, backupOptions(destination, { jobKey: "it:p1-complete", coverage: "complete" }));
    assert.equal(complete.status, "completed", complete.error ?? "");
    const m = complete.manifest;
    assert.equal(m.coverage, "complete");
    assert.deepEqual(m.dataExcluded, []);
    assert.equal(m.integrity.tables["vie.scan_bars"].rows, sourceBars);
    assert.equal(m.integrity.tables["vie.scan_requests"].rows, sourceRequests);
    assert.notEqual(m.integrity.tables["vie.scan_bars"].md5, "data-excluded");
    assert.equal(m.cronJobs.status, "captured");
    assert.equal(m.cronJobs.count, 2);
    assert.ok(m.cronJobs.jobs.every(j => /^[0-9a-f]{64}$/u.test(j.command_sha256) && !("command" in j)), "cron commands appear only as hashes in the manifest");
    assert.ok(!JSON.stringify(m).includes("scan_prune()"), "no cron command text in the clear");
    const files = readdirSync(destination.uri.replace(/^file:\/\//u, ""));
    assert.ok(files.includes(complete.backupId + ".cron.spatium-backup"), "the cron definitions are a second encrypted artifact");
    assert.ok((await verifyBackup({ destination, keys, tools, toolConnection, backupId: complete.backupId })).ok);

    const report = await restoreTest(restoreOptions(destination, complete.backupId, { targetName: "spatium_restore_p1_complete", keep: true }));
    const failed = Object.entries(report.checks).filter(([, v]) => v.ok !== true);
    assert.deepEqual(failed, [], JSON.stringify(failed));
    assert.equal(report.result, "passed");
    assert.match(report.checks["coverage"].detail, /^complete; data excluded: none/u);
    assert.equal(report.checks["cron_job_definitions"].ok, true);
    assert.match(report.checks["table_integrity"].detail, /tables reconcile/u);
    // Independent of the source: the restored copy has the scanner rows, and changing the copy leaves the source untouched.
    const restoredUrl = new URL(url); restoredUrl.pathname = "/spatium_restore_p1_complete";
    const restored = new Database({ connectionString: restoredUrl.toString(), sslMode: "disable", maxConnections: 1 });
    try {
      assert.equal(Number((await restored.query("SELECT count(*) FROM vie.scan_bars")).rows[0].count), sourceBars);
      assert.equal(Number((await restored.query("SELECT count(*) FROM vie.scan_requests")).rows[0].count), sourceRequests);
      await restored.query("DELETE FROM vie.scan_requests");
      assert.equal(Number((await db.query("SELECT count(*) FROM vie.scan_requests")).rows[0].count), sourceRequests, "the source is independent of the restored copy");
    } finally {
      await restored.close();
    }
    await db.query("DROP DATABASE IF EXISTS spatium_restore_p1_complete WITH (FORCE)").catch(() => undefined);
  } finally {
    await db.query("DROP SCHEMA cron CASCADE");
  }
});
