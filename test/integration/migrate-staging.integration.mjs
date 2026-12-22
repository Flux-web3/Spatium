// Production remediation (Dec 2026): migrations 040-050 are applied in separately approved steps (`migrate --to`), and the
// steps that take ACCESS EXCLUSIVE locks (045/046 DROP TRIGGER, DROP INDEX) run with a lock_timeout so they roll back
// instead of queueing the scanner and every reader behind them.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Database, applyMigrations, loadMigrationFiles, migrationsThrough, pendingMigrations } from "../../packages/persistence/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });

test("[MIG-STAGE] --to plan is read-only; a lock-blocked migration times out, rolls back and records nothing", async () => {
  const files = await loadMigrationFiles(MIGRATIONS);
  await applyMigrations(db, files);
  assert.deepEqual(await pendingMigrations(db, migrationsThrough(files, "044_fundamental_forecast_research")), []);
  const synthetic = { version: "999_it_lock_probe", checksum: "it", sql: "ALTER TABLE vie.scan_settings ADD COLUMN it_lock_probe INTEGER" };
  assert.deepEqual(await pendingMigrations(db, [...files, synthetic]), ["999_it_lock_probe"]);
  const holder = await db.pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE vie.scan_settings IN ACCESS SHARE MODE"); // a reader, as the scanner would be
    const started = Date.now();
    await assert.rejects(applyMigrations(db, [...files, synthetic], { lockTimeoutMs: 300 }), /999_it_lock_probe failed and was rolled back: .*lock timeout/u);
    assert.ok(Date.now() - started < 10_000, "fails fast instead of waiting for the reader");
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.schema_migrations WHERE version = '999_it_lock_probe'")).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'vie' AND table_name = 'scan_settings' AND column_name = 'it_lock_probe'")).rows[0].n, 0);
  await assert.rejects(applyMigrations(db, files, { lockTimeoutMs: 5 }), /lockTimeoutMs/u);
});
