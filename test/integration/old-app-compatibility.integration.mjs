// Old-application compatibility during the release window, on PostgreSQL 17.
//
// "Old application" is the production build (8801c02 when this was written): its compiled code and its own
// db/migrations (001-039), from VIE_OLD_APP_DIR (a checkout of that commit with `npm ci && npm run build`).
// scripts/ops/rehearse-release-compatibility.sh prepares it. Without VIE_OLD_APP_DIR these tests are skipped,
// so ordinary CI does not need a second build; the rehearsal report records a run.
//
// The old application's own integration and E2E suites, run against the 040-051 schema, are the broad check
// (see docs/release/MIGRATION-COMPATIBILITY.md). These tests pin the hazards those suites do not exercise.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { approvedEntitlement } from "./rights-fixtures.mjs";

import { Database, applyMigrations, candleReadRelation, loadMigrationFiles, migrationsThrough, validateSchema } from "../../packages/persistence/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
const OLD = process.env.VIE_OLD_APP_DIR ?? "";
const skip = OLD === "" ? "VIE_OLD_APP_DIR not set (run scripts/ops/rehearse-release-compatibility.sh)" : false;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NEW_FILES = await loadMigrationFiles(path.join(ROOT, "db/migrations"));
const old = OLD === "" ? null : await import(path.join(OLD, "packages/persistence/dist/index.js"));
const OLD_FILES = old === null ? [] : await old.loadMigrationFiles(path.join(OLD, "db/migrations"));
const RUN = randomBytes(4).toString("hex");
const admin = new Database({ connectionString: url, sslMode: "disable", maxConnections: 2 });
const created = [];
const dbUrl = name => { const u = new URL(url); u.pathname = "/" + name; return u.toString(); };
test.after(async () => {
  for (const n of created.reverse()) await admin.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`);
  await admin.close();
});
let seq = 0;
async function atLevel(version, fn) {
  const name = `oldcompat_${RUN}_${++seq}`;
  await admin.query(`CREATE DATABASE ${name}`);
  created.push(name);
  const db = new Database({ connectionString: dbUrl(name), sslMode: "disable", maxConnections: 3 });
  try {
    await applyMigrations(db, migrationsThrough(NEW_FILES, version));
    return await fn(db);
  } finally { await db.close(); }
}
const v = prefix => NEW_FILES.find(f => f.version.startsWith(prefix)).version;

test("[OC0] the old build's migrations are byte-identical to the release's 001-039 (no historical rewrite)", { skip }, () => {
  assert.equal(OLD_FILES.length, 39);
  for (const f of OLD_FILES) assert.equal(NEW_FILES.find(n => n.version === f.version)?.checksum, f.checksum, f.version);
});

test("[OC1] old worker/backup schema rule: refuses drift and every 040-051 version; the release's rule tolerates pending ones", { skip }, async () => {
  await atLevel(v("039"), async db => {
    assert.equal((await old.validateSchema(db, OLD_FILES, { allowPending: true })).status, "ok", "old nightly backup works at 039 without drift");
    await db.query("UPDATE vie.schema_migrations SET checksum = repeat('0', 64) WHERE version = $1", [v("019")]);
    assert.deepEqual((await old.validateSchema(db, OLD_FILES, { allowPending: true })).problems, ["checksum_mismatch:" + v("019")],
      "the production nightly-backup failure (019-025 drift) reproduces with the old code");
    await db.query("UPDATE vie.schema_migrations SET checksum = $1 WHERE version = $2", [NEW_FILES.find(f => f.version === v("019")).checksum, v("019")]);
    const release = await validateSchema(db, NEW_FILES, { allowPending: true });
    assert.equal(release.status, "ok", "the release's backup rule accepts 040-051 as pending");
    assert.equal(release.pending.length, NEW_FILES.length - 39);
  });
  for (const level of ["040", "045", "046", "051"]) {
    await atLevel(v(level), async db => {
      const r = await old.validateSchema(db, OLD_FILES, { allowPending: true });
      assert.equal(r.status, "invalid", "old backup refuses at " + level);
      assert.ok(r.problems.every(p => p.startsWith("unknown_applied_migration:0")), JSON.stringify(r.problems));
      assert.equal(r.problems.length, Number(level) - 39);
    });
  }
});

async function mirroredMarket(db) {
  // Synthetic scanner market with an entitled, collection-enabled 5m mirror series (as storage-remediation tests do).
  const entitlement = await approvedEntitlement(db);
  const market_id = (await db.query("INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', 'OCOMPATUSDT', 'OCOMPAT') RETURNING market_id")).rows[0].market_id;
  const series_5m_id = (await db.query(`INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, purpose, collection_enabled, forward_evaluation_enabled)
    VALUES ('binance', 'spot', 'OCOMPATUSDT', '5m', 'exchange_rest', 'binance', 'https://api.binance.com/api/v3/klines', 'private_forward_research', false, false) RETURNING series_id::text`)).rows[0].series_id;
  await db.query("UPDATE vie.candle_series SET entitlement_id = $2, collection_enabled = true WHERE series_id = $1", [series_5m_id, entitlement]);
  await db.query("UPDATE vie.scan_markets SET series_5m_id = $2 WHERE market_id = $1", [market_id, series_5m_id]);
  return { market_id, series_5m_id };
}
async function insertBar(db, marketId, ageMs) {
  const t = new Date(Math.floor((Date.now() - ageMs) / 300_000) * 300_000);
  await db.query(`INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
                  VALUES ($1, $2, 100, 101, 99, 100.5, 10, 1005, 3, now()) ON CONFLICT DO NOTHING`, [marketId, t]);
  return t;
}

test("[OC2] 046 contract: after it the old 5m reader no longer sees new scanner bars; the release reader does", { skip }, async () => {
  await atLevel(v("045"), async db => {
    const m = await mirroredMarket(db);
    const t = await insertBar(db, m.market_id, 3_600_000);
    const oldRepo = new old.CandleRepository(db);
    const seen = await oldRepo.loadCandles({ seriesId: m.series_5m_id }, t.getTime(), t.getTime() + 1);
    assert.equal(seen.length, 1, "through 045 the mirror trigger copies the bar for the old reader");
  });
  await atLevel(v("046"), async db => {
    const m = await mirroredMarket(db);
    const t = await insertBar(db, m.market_id, 3_600_000);
    const oldRepo = new old.CandleRepository(db);
    assert.equal((await oldRepo.loadCandles({ seriesId: m.series_5m_id }, t.getTime(), t.getTime() + 1)).length, 0,
      "after 046 the old baseline reader is starved of new 5m bars (reduced functionality until the release is deployed)");
    assert.equal(await candleReadRelation(db), "vie.market_candles_resolved");
    const n = (await db.query("SELECT count(*)::int AS n FROM vie.market_candles_resolved WHERE series_id = $1 AND open_time = $2", [m.series_5m_id, t])).rows[0].n;
    assert.equal(n, 1, "the release reads the same bar through the resolved view");
  });
});

test("[OC3] 045 deletes nothing until the owner enables retention with backup evidence; the old 8-day window survives enablement", { skip }, async () => {
  await atLevel(v("045"), async db => {
    const m = await mirroredMarket(db);
    const oldBar = await insertBar(db, m.market_id, 20 * 86_400_000);
    const recent = await insertBar(db, m.market_id, 7 * 86_400_000);
    const count = async t => (await db.query("SELECT count(*)::int AS n FROM vie.market_candles WHERE series_id = $1 AND open_time = $2", [m.series_5m_id, t])).rows[0].n;
    const before = (await db.query("SELECT count(*)::int AS n FROM vie.market_candles")).rows[0].n;
    const r1 = (await db.query("SELECT vie.scan_prune() AS r")).rows[0].r;
    assert.equal(r1.mirrorCandles, 0);
    assert.equal(r1.mirrorRetention, false);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.market_candles")).rows[0].n, before, "applying 045 deleted nothing");
    await db.query("SELECT vie.set_retention_policy('scan_mirror_5m', true, 'rehearsal', 'rehearsal: enable after verified backup', 'rehearsal backup fixture')");
    const r2 = (await db.query("SELECT vie.scan_prune() AS r")).rows[0].r;
    assert.ok(r2.mirrorCandles >= 1);
    assert.equal(await count(oldBar), 0, "a 20-day-old mirror row is deleted once enabled (irreversible except from a backup)");
    assert.equal(await count(recent), 1, "rows inside the old engine's 8-day window are kept");
  });
});

test("[OC4] deploy-before-migration: the release's product rule refuses a 039 database (it can never serve the old schema)", { skip }, async () => {
  await atLevel(v("039"), async db => {
    const r = await validateSchema(db, NEW_FILES);
    assert.equal(r.status, "invalid");
    assert.ok(r.problems.includes("pending_migration:" + v("051")));
  });
});
