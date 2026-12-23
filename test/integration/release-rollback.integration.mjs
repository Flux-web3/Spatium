// Rollback and recovery rehearsals on disposable PostgreSQL 17 databases (docs/release/ROLLBACK-RECOVERY-REHEARSAL.md).
// Every database here is created and dropped by the test. Nothing connects to production.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { approvedEntitlement } from "./rights-fixtures.mjs";
import { Database, applyMigrations, loadMigrationFiles, migrationsThrough, validateSchema } from "../../packages/persistence/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DIR = path.join(ROOT, "db/migrations");
const FILES = await loadMigrationFiles(DIR);
const v = prefix => FILES.find(f => f.version.startsWith(prefix)).version;
const RUN = randomBytes(4).toString("hex");
const admin = new Database({ connectionString: url, sslMode: "disable", maxConnections: 2 });
const created = [];
test.after(async () => { for (const n of created.reverse()) await admin.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`); await admin.close(); });
let seq = 0;
async function fresh(level) {
  const name = `rollback_${RUN}_${++seq}`;
  await admin.query(`CREATE DATABASE ${name}`);
  created.push(name);
  const u = new URL(url); u.pathname = "/" + name;
  const db = new Database({ connectionString: u.toString(), sslMode: "disable", maxConnections: 4 });
  if (level) await applyMigrations(db, migrationsThrough(FILES, v(level)));
  return db;
}
const ledger = async db => (await db.query("SELECT version FROM vie.schema_migrations ORDER BY version")).rows.map(r => r.version);
const exists = async (db, rel) => (await db.query("SELECT to_regclass($1) IS NOT NULL AS e", [rel])).rows[0].e;
async function down(db, fromPrefix, toPrefix) {
  // Down migrations in reverse, each in its own transaction, as the runbook runs them.
  const versions = FILES.map(f => f.version).filter(x => x <= v(fromPrefix) && x > v(toPrefix)).reverse();
  for (const x of versions) {
    const c = await db.pool.connect();
    try { await c.query("BEGIN"); await c.query(readFileSync(path.join(DIR, x + ".down.sql"), "utf8")); await c.query("COMMIT"); }
    catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
  }
  return versions;
}
async function market(db) {
  const entitlement = await approvedEntitlement(db);
  const market_id = (await db.query("INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', 'RBACKUSDT', 'RBACK') RETURNING market_id")).rows[0].market_id;
  const series_id = (await db.query(`INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, purpose, collection_enabled, forward_evaluation_enabled)
    VALUES ('binance', 'spot', 'RBACKUSDT', '5m', 'exchange_rest', 'binance', 'https://api.binance.com/api/v3/klines', 'private_forward_research', false, false) RETURNING series_id::text`)).rows[0].series_id;
  await db.query("UPDATE vie.candle_series SET entitlement_id = $2, collection_enabled = true WHERE series_id = $1", [series_id, entitlement]);
  await db.query("UPDATE vie.scan_markets SET series_5m_id = $2 WHERE market_id = $1", [market_id, series_id]);
  return { market_id, series_id };
}
const slot = ageMs => new Date(Math.floor((Date.now() - ageMs) / 300_000) * 300_000);
const bar = (db, m, t) => db.query(`INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
  VALUES ($1, $2, 100, 101, 99, 100.5, 10, 1005, 3, now()) ON CONFLICT DO NOTHING`, [m.market_id, t]);
const mirrored = async (db, m, t) => (await db.query("SELECT count(*)::int AS n FROM vie.market_candles WHERE series_id = $1 AND open_time = $2", [m.series_id, t])).rows[0].n;

test("[RR1] failure before migrations: drifted ledger stops the release before anything is applied", async () => {
  const db = await fresh("039");
  try {
    await db.query("UPDATE vie.schema_migrations SET checksum = repeat('0', 64) WHERE version = $1", [v("019")]);
    const before = await ledger(db);
    await assert.rejects(applyMigrations(db, FILES), /Checksum mismatch for applied migration 019/u);
    assert.deepEqual(await ledger(db), before, "no migration applied");
    assert.equal(await exists(db, "vie.fi_content_sources"), false, "no 042 object created");
    const r = await validateSchema(db, FILES, { allowPending: true });
    assert.deepEqual(r.problems, ["checksum_mismatch:" + v("019")], "detected by the same rule the release's backup and worker use");
  } finally { await db.close(); }
});

test("[RR2] failure during a migration: a lock timeout rolls that migration back; earlier ones stay; retry succeeds", async () => {
  const db = await fresh("044");
  const blocker = await db.pool.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE vie.market_candles IN ACCESS SHARE MODE");
    await assert.rejects(applyMigrations(db, migrationsThrough(FILES, v("045")), { lockTimeoutMs: 500 }), /045_bound_baseline_mirror_retention failed and was rolled back/u);
    assert.equal((await ledger(db)).at(-1), v("044"));
    assert.equal(await exists(db, "vie.retention_policy_changes"), false, "no partial 045 objects");
    const trg = (await db.query("SELECT tgname FROM pg_trigger WHERE tgrelid = 'vie.market_candles'::regclass AND NOT tgisinternal ORDER BY 1")).rows.map(r => r.tgname);
    assert.ok(trg.includes("market_candles_append_only"), "the old append-only trigger is intact");
    await blocker.query("ROLLBACK");
    await applyMigrations(db, migrationsThrough(FILES, v("045")), { lockTimeoutMs: 500 });
    assert.equal((await ledger(db)).at(-1), v("045"));
  } finally { blocker.release(); await db.close(); }
});

test("[RR3] migrations succeed, deploy fails: roll the database back 051->045, re-mirror the gap, old reader whole again", async () => {
  const db = await fresh("051");
  try {
    const m = await market(db);
    const gapBar = slot(2 * 3_600_000);
    await bar(db, m, gapBar);
    assert.equal(await mirrored(db, m, gapBar), 0, "while 046 is applied, new bars are not mirrored (the degraded window)");
    const reverted = await down(db, "051", "045");
    assert.equal(reverted.length, 6);
    assert.equal((await ledger(db)).at(-1), v("045"));
    assert.equal((await validateSchema(db, migrationsThrough(FILES, v("045")))).status, "ok", "the ledger matches the 045 release exactly");
    const after = slot(3_600_000);
    await bar(db, m, after);
    assert.equal(await mirrored(db, m, after), 1, "the restored trigger mirrors new bars");
    assert.equal(await mirrored(db, m, gapBar), 0, "046 down does not backfill: the gap stays until recovered");
    const backfill = readFileSync(path.join(ROOT, "scripts/ops/sql/backfill-baseline-mirror-after-046-rollback.sql"), "utf8");
    await db.query(backfill);
    assert.equal(await mirrored(db, m, gapBar), 1, "the owner-run backfill restores the gap from scan_bars");
    const total = (await db.query("SELECT count(*)::int AS n FROM vie.market_candles")).rows[0].n;
    await db.query(backfill);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.market_candles")).rows[0].n, total, "idempotent");
    await applyMigrations(db, FILES);
    assert.equal((await validateSchema(db, FILES)).status, "ok", "roll forward again after the fix");
  } finally { await db.close(); }
});

test("[RR4] irreversible step: rows pruned after retention is enabled come back only from a backup copy", async () => {
  const db = await fresh("051");
  try {
    const m = await market(db);
    await down(db, "051", "045"); // mirror trigger on, so scan_bars rows reach market_candles as on production today
    const old = slot(20 * 86_400_000);
    await bar(db, m, old);
    assert.equal(await mirrored(db, m, old), 1);
    // The backup: a logical copy of the rows the policy will delete, taken before enablement (A0 holds the full set).
    const snapshot = (await db.query("SELECT * FROM vie.market_candles WHERE series_id = $1 AND open_time < now() - interval '10 days'", [m.series_id])).rows;
    assert.equal(snapshot.length, 1);
    await db.query("DELETE FROM vie.scan_bars WHERE market_id = $1 AND open_time = $2", [m.market_id, old]); // scan_bars has aged it out (bar_retention_days)
    assert.equal((await db.query("SELECT vie.scan_prune() AS r")).rows[0].r.mirrorCandles, 0, "applying 045 deleted nothing");
    await assert.rejects(db.query("SELECT vie.set_retention_policy('scan_mirror_5m', true, 'rehearsal', 'enable without evidence')"), /retention_enable_requires_backup_evidence/u);
    await db.query("SELECT vie.set_retention_policy('scan_mirror_5m', true, 'rehearsal', 'rehearsal enablement', 'rehearsal snapshot of 1 row')");
    assert.equal((await db.query("SELECT vie.scan_prune() AS r")).rows[0].r.mirrorCandles, 1);
    assert.equal(await mirrored(db, m, old), 0, "deleted, and scan_bars no longer has it: data loss without a backup");
    await db.query("SELECT vie.set_retention_policy('scan_mirror_5m', false, 'rehearsal', 'containment: stop further deletion')");
    for (const r of snapshot) {
      await db.query(`INSERT INTO vie.market_candles (series_id, open_time, close_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, source_endpoint, fetched_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`, [r.series_id, r.open_time, r.close_time, r.open_price, r.high_price, r.low_price, r.close_price, r.base_volume, r.quote_volume, r.trade_count, r.source_endpoint, r.fetched_at]);
    }
    assert.equal(await mirrored(db, m, old), 1, "restored from the backup copy");
    assert.equal((await db.query("SELECT vie.scan_prune() AS r")).rows[0].r.mirrorCandles, 0, "retention disabled: the restored row stays");
    const log = (await db.query("SELECT enabled FROM vie.retention_policy_changes WHERE policy = 'scan_mirror_5m' ORDER BY change_id")).rows.map(r => r.enabled);
    assert.deepEqual(log, [true, false], "every switch is recorded append-only");
  } finally { await db.close(); }
});
