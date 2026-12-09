// VIE-007 release readiness on PostgreSQL 17: database-mode evaluation inside a
// READ ONLY transaction, blockers derived from seeded state, determinism, and
// the operator CLI end to end. Fixture rows only; nothing is approved for real.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { BackupRepository, Database, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import { databaseEvidence } from "../../apps/worker/dist/readiness/evidence.js";
import { evaluateReadiness, readinessJson } from "../../apps/worker/dist/readiness/engine.js";
import { runDatabaseReadiness } from "../../apps/worker/dist/readiness/cli.js";
import { approvedEntitlement } from "./rights-fixtures.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS = path.join(ROOT, "db/migrations");
const ENV = Object.freeze({});
const AT = "2026-12-07T00:00:00Z";
const AT_MS = Date.parse(AT);
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });

async function fresh() {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
}
const evidence = () => databaseEvidence(db, { root: ROOT, env: ENV, migrationsDir: MIGRATIONS });
const codes = r => new Set(r.blockers.map(b => b.code));
const sink = () => { const o = { out: "", err: "" }; return { o, io: { stdout: s => { o.out += s; }, stderr: s => { o.err += s; } } }; };

/** Row counts of every table in the vie and vie_pub schemas. */
async function rowCounts() {
  const tables = (await db.query("SELECT table_schema || '.' || table_name AS t FROM information_schema.tables WHERE table_schema IN ('vie', 'vie_pub') AND table_type = 'BASE TABLE' ORDER BY 1")).rows.map(r => r.t);
  const out = {};
  for (const t of tables) out[t] = Number((await db.query("SELECT count(*)::text AS n FROM " + t)).rows[0].n);
  return out;
}

/** A Database proxy that records every statement issued inside withTransaction. */
function recording(inner) {
  const statements = [];
  return {
    statements,
    db: {
      query: (...args) => { statements.push(String(args[0])); return inner.query(...args); },
      withTransaction: fn => inner.withTransaction(client => fn({ query: (...args) => { statements.push(String(args[0])); return client.query(...args); } })),
      close: () => inner.close()
    }
  };
}

test("[RI1] a fresh database is evaluated in database mode and fails closed with database-derived blockers", async () => {
  await fresh();
  const e = await evidence();
  assert.equal(e.origin, "database");
  assert.equal(e.operations.schema.status, "ok");
  const r = evaluateReadiness(e, { nowMs: AT_MS });
  assert.equal(r.evaluation.mode, "database");
  assert.equal(r.releaseReady, false);
  assert.equal(r.summary.green, 0);
  const c = codes(r);
  // Database evidence is read, so "unavailable" blockers are replaced by concrete ones.
  for (const code of ["mapping_evidence_unavailable", "feed_evidence_unavailable", "coverage_evidence_unavailable", "oos_evaluations_unavailable", "backup_evidence_unavailable", "schema_unverified", "benchmark_policy_unverified"]) assert.ok(!c.has(code), code);
  assert.ok(!c.has("operating_territory_not_recorded"), "migration 017 records the owner's NG operating territory");
  for (const code of ["rights_not_approved", "mapping_missing", "no_exchange_derived_aggregates", "feed_report_missing", "vie001_no_approved_registered_policy",
    "vie006_definitions_not_registered", "qualified_history_missing", "oos_evaluation_missing", "no_verified_backup", "no_restore_test", "benchmark_policy_not_approved", "stage9_results_not_accepted"]) assert.ok(c.has(code), code);
  assert.ok(r.evidence.some(x => x.id === "db:schema" && x.source === "database"));
});

test("[RI2] evaluation runs in a READ ONLY transaction and changes no row", async () => {
  await fresh();
  const before = await rowCounts();
  const rec = recording(db);
  await databaseEvidence(rec.db, { root: ROOT, env: ENV, migrationsDir: MIGRATIONS });
  assert.equal(rec.statements[0], "SET TRANSACTION READ ONLY");
  const writes = rec.statements.filter(s => /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY)\b/iu.test(s));
  assert.deepEqual(writes, []);
  assert.deepEqual(await rowCounts(), before);
  // The mechanism relied upon: PostgreSQL rejects writes in a READ ONLY transaction (SQLSTATE 25006).
  await assert.rejects(() => db.withTransaction(async c => {
    await c.query("SET TRANSACTION READ ONLY");
    await c.query("INSERT INTO vie.operating_profiles (territory_code, location_label, location_kind, purpose, recorded_by) VALUES ('ZZ', 'x', 'test', 'private_research', 'x')");
  }), err => err.code === "25006");
  assert.deepEqual(await rowCounts(), before);
});

test("[RI3] blockers follow seeded state: entitlements, operating profile and a failed production restore", async () => {
  await fresh();
  const r0 = evaluateReadiness(await evidence(), { nowMs: AT_MS });
  const refused0 = r0.blockers.filter(b => b.code === "rights_not_approved").length;

  for (const [dataset, purpose] of [["klines", "private_historical_research"], ["klines", "private_forward_research"], ["trades", "private_forward_research"]]) {
    await approvedEntitlement(db, { provider: "binance", venue: "binance", product: "spot", dataset, purpose });
  }
  const backups = new BackupRepository(db);
  const base = { manifest: { fixture: true }, artifactUri: "file:///tmp/fixture", artifactSha256: "a".repeat(64), artifactBytes: 1, keyReference: "env:FIXTURE" };
  await backups.recordManifest({ ...base, backupId: "test-only-backup-1", status: "verified", recordClass: "test_only", createdAtMs: AT_MS - 3_600_000 });
  await backups.recordRestoreTest({ backupId: "test-only-backup-1", target: "fixture", startedAtMs: AT_MS - 3_000_000, endedAtMs: AT_MS - 2_900_000, result: "passed", report: { fixture: true } });

  const r1 = evaluateReadiness(await evidence(), { nowMs: AT_MS });
  const c1 = codes(r1);
  assert.ok(!c1.has("operating_territory_not_recorded"), "operating profile recorded");
  const refused1 = r1.blockers.filter(b => b.code === "rights_not_approved");
  assert.ok(refused1.length < refused0, refused1.length + " < " + refused0);
  assert.ok(refused1.every(b => !b.scope.startsWith("binance:spot:historical_collection")), "approved historical entitlement is honoured");
  // test_only backups and restore drills never satisfy production durability.
  assert.ok(c1.has("no_verified_backup") && c1.has("no_restore_test"));

  await backups.recordManifest({ ...base, backupId: "production-backup-1", status: "verified", recordClass: "production", createdAtMs: AT_MS - 3_600_000 });
  await backups.recordRestoreTest({ backupId: "production-backup-1", target: "fixture", startedAtMs: AT_MS - 1_800_000, endedAtMs: AT_MS - 1_700_000, result: "failed", report: { fixture: true } });
  const r2 = evaluateReadiness(await evidence(), { nowMs: AT_MS });
  const c2 = codes(r2);
  assert.ok(!c2.has("no_verified_backup"));
  assert.ok(c2.has("restore_test_failed"));
  assert.equal(r2.gates.find(g => g.id === "operational_durability").state, "blocked");
  assert.equal(r2.releaseReady, false);
});

test("[RI4] database evaluation is deterministic for a fixed --at, and the fingerprint tracks evidence changes", async () => {
  await fresh();
  const flags = new Map([["at", AT], ["format", "json"]]);
  const a = sink(), b = sink();
  const prev = process.exitCode;
  try {
    const ra = await runDatabaseReadiness(db, flags, MIGRATIONS, ENV, a.io);
    const rb = await runDatabaseReadiness(db, flags, MIGRATIONS, ENV, b.io);
    assert.equal(a.o.out, b.o.out);
    assert.equal(ra.reportFingerprint, rb.reportFingerprint);
    assert.equal(process.exitCode, 3);
    await approvedEntitlement(db, { provider: "bybit", venue: "bybit", product: "linear_perpetual", dataset: "klines", purpose: "private_historical_research" });
    const rc = await runDatabaseReadiness(db, flags, MIGRATIONS, ENV, sink().io);
    assert.notEqual(rc.evidenceFingerprint, ra.evidenceFingerprint);
    assert.equal(readinessJson(rc), readinessJson(await runDatabaseReadiness(db, flags, MIGRATIONS, ENV, sink().io)));
  } finally {
    process.exitCode = prev;
  }
});

test("[RI5] CLI: database mode exits 3 with a JSON report; unreachable database exits 1; offline needs no database", async () => {
  await fresh();
  const admin = path.join(ROOT, "apps/worker/dist/admin.js");
  const env = { PATH: process.env.PATH, DATABASE_URL: url, VIE_DATABASE_SSL_MODE: "disable", VIE_LOG_LEVEL: "error" };
  const r = spawnSync(process.execPath, [admin, "vie:release:readiness", "--at", AT, "--format", "json"], { env, cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 3, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, "spatium-release-readiness-v1");
  assert.equal(report.evaluation.mode, "database");
  assert.equal(report.releaseReady, false);
  assert.equal(report.gates.length, 9);
  const down = spawnSync(process.execPath, [admin, "vie:release:readiness", "--at", AT], { env: { ...env, DATABASE_URL: "postgres://nobody:none@127.0.0.1:1/none" }, cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  assert.equal(down.status, 1, "an evaluation error is distinct from not-ready");
  const offline = spawnSync(process.execPath, [admin, "vie:release:readiness", "--offline", "true", "--at", AT, "--format", "json"], { env: { PATH: process.env.PATH }, cwd: ROOT, encoding: "utf8" });
  assert.equal(offline.status, 3, offline.stderr);
  assert.equal(JSON.parse(offline.stdout).evaluation.mode, "offline");
});
