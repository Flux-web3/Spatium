// Build 15 regression: after migration 046 the scanner's 5m bars are stored once (vie.scan_bars)
// and the VIE-001 v2 5m research series stays fully readable through the candle repository.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { approvedEntitlement } from "./rights-fixtures.mjs";
import { CandleRepository, Database, applyMigrations, loadMigrationFiles, candleReadRelation, resetCandleReadRelation } from "../../packages/persistence/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });

const STEP = 300_000;
async function fresh() {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
  resetCandleReadRelation(db);
}
// A scanner market with a 5m research series attached as migration 031 attaches one, with an
// approved forward-research klines entitlement (fixture) unless `entitled` is false.
async function scannerMarket(entitled = true) {
  const entitlement = entitled ? await approvedEntitlement(db) : null;
  const market_id = (await db.query("INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', 'STORETESTUSDT', 'STORETEST') RETURNING market_id")).rows[0].market_id;
  const series_id = (await db.query(`INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, purpose, collection_enabled, forward_evaluation_enabled)
    VALUES ('binance', 'spot', 'STORETESTUSDT', '5m', 'exchange_rest', 'binance', 'https://api.binance.com/api/v3/klines', 'private_forward_research', false, false) RETURNING series_id::text`)).rows[0].series_id;
  if (entitled) await db.query("UPDATE vie.candle_series SET entitlement_id = $2, collection_enabled = true WHERE series_id = $1", [series_id, entitlement]);
  await db.query("UPDATE vie.scan_markets SET series_5m_id = $2 WHERE market_id = $1", [market_id, series_id]);
  return { market_id, series_id };
}
async function insertBars(marketId, n, endMs) {
  for (let i = n; i >= 1; i--) {
    const open = endMs - i * STEP;
    const p = 100 + (i % 7);
    await db.query(`INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
      VALUES ($1, to_timestamp($2::double precision / 1000), $3::numeric, $3::numeric + 1, $3::numeric - 1, $3::numeric, 10, $3::numeric * 10, 5, now())`, [marketId, open, p]);
  }
}

test("046: scanner 5m bars are stored once and read through the repository", async () => {
  await fresh();
  assert.equal(await candleReadRelation(db), "vie.market_candles_resolved");
  const { market_id, series_id } = await scannerMarket();
  const repo = new CandleRepository(db);
  const series = await repo.getSeries(series_id);
  const end = Math.floor((Date.now() - 3_600_000) / STEP) * STEP;
  await insertBars(market_id, 288, end); // one day of closed 5m bars

  const stored = Number((await db.query("SELECT count(*) FROM vie.market_candles WHERE series_id = $1", [series_id])).rows[0].count);
  assert.equal(stored, 0, "no copy written to vie.market_candles");

  const candles = await repo.loadCandles(series);
  assert.equal(candles.length, 288);
  assert.equal(candles.at(-1).openTimeMs, end - STEP);
  assert.equal(candles[0].closeTimeMs - candles[0].openTimeMs, STEP);
  for (let i = 1; i < candles.length; i++) assert.equal(candles[i].openTimeMs - candles[i - 1].openTimeMs, STEP, "ordered and gap-free");
  assert.ok(candles.every(c => c.quoteVolume !== null), "quote turnover present for the baseline");
  assert.equal(await repo.latestOpenTime(series_id), end - STEP);
  const window = await repo.loadCandles(series, end - 12 * STEP, end);
  assert.equal(window.length, 12, "range reads are bounded");
  const status = await repo.seriesStatus(series);
  assert.equal(status.candleCount, 288);
  assert.equal(status.missingCandles, 0);
  assert.ok((await repo.scannerDerivedSeriesIds()).has(series_id), "collector will skip the derived series");
});

test("046: a stored candle for the same open time wins and is never read twice", async () => {
  await fresh();
  const { market_id, series_id } = await scannerMarket();
  const repo = new CandleRepository(db);
  const series = await repo.getSeries(series_id);
  const end = Math.floor((Date.now() - 3_600_000) / STEP) * STEP;
  await insertBars(market_id, 3, end);
  const open = end - 2 * STEP;
  await db.query(`INSERT INTO vie.market_candles (series_id, open_time, close_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, source_endpoint, fetched_at)
    SELECT $1, to_timestamp($2::double precision / 1000), to_timestamp(($2::double precision + 300000) / 1000), 200, 201, 199, 200, 1, 200, 1, cs.source_endpoint, now()
      FROM vie.candle_series cs WHERE cs.series_id = $1`, [series_id, open]);
  const candles = await repo.loadCandles(series);
  assert.equal(candles.length, 3);
  assert.equal(candles.find(c => c.openTimeMs === open).close.toString(), "200");
});

test("046: non-scanner series are unaffected and the diagnostics report the duplication", async () => {
  await fresh();
  const diag = (await db.query("SELECT vie.storage_diagnostics() AS d")).rows[0].d;
  assert.equal(diag.mirrorTriggerPresent, false);
  assert.equal(diag.storedMirrorRowsDuplicatingScanBars, 0);
  assert.equal(diag.freePlanQuotaBytes, 500 * 1024 * 1024);
  const bad = await db.query("UPDATE vie.scan_settings SET bar_retention_days = 8").then(() => null, e => e);
  assert.ok(bad && /scan_settings_bar_retention_covers_baseline_ck/.test(bad.message), "retention below the baseline window is refused");
});

test("before 046 the repository reads the stored table (rollout order independence)", async () => {
  await fresh();
  await db.query(await (await import("node:fs/promises")).readFile(path.join(MIGRATIONS, "046_derive_baseline_5m_from_scan_bars.down.sql"), "utf8"));
  resetCandleReadRelation(db);
  assert.equal(await candleReadRelation(db), "vie.market_candles");
  const { market_id, series_id } = await scannerMarket();
  const repo = new CandleRepository(db);
  const end = Math.floor((Date.now() - 3_600_000) / STEP) * STEP;
  await insertBars(market_id, 4, end);
  assert.equal((await repo.loadCandles(await repo.getSeries(series_id))).length, 4, "the 031 mirror still serves reads");
  assert.equal((await repo.scannerDerivedSeriesIds()).size, 0, "collector behaviour unchanged before 046");
});

test("046: rights are not widened: a series without collection rights derives nothing", async () => {
  await fresh();
  const { market_id, series_id } = await scannerMarket(false);
  const repo = new CandleRepository(db);
  const end = Math.floor((Date.now() - 3_600_000) / STEP) * STEP;
  await insertBars(market_id, 6, end);
  assert.equal((await repo.loadCandles(await repo.getSeries(series_id))).length, 0);
  await db.query("UPDATE vie.scan_markets SET series_5m_id = NULL WHERE market_id = $1", [market_id]);
  assert.equal((await repo.scannerDerivedSeriesIds()).has(series_id), false);
});
