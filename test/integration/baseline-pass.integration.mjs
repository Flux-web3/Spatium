// Scheduled VIE-001 V2 baseline pass: a series whose latest closed candle has not advanced since the last pass
// must be skipped, not recomputed. Production (Dec 2026): stalled series' latest observations were recomputed every
// 5 minutes while their oldest candles were deleted (a one-off manual cleanup on 18 Dec 2026, not routine retention:
// market_candles had none), so history start and the same-slot samples changed; the
// different result was refused (history is never rewritten) and the pass exited 1 (111 of 299 series).
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { approvedEntitlement } from "./rights-fixtures.mjs";
import { CandleRepository, Database, applyMigrations, loadMigrationFiles, resetCandleReadRelation } from "../../packages/persistence/dist/index.js";
import { runBaselinePass } from "../../apps/worker/dist/baseline-pass.js";
import { computeAndStoreBaseline } from "../../apps/worker/dist/research-service.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });
const STEP = 300_000;

async function bar(marketId, open) {
  const p = 100 + ((open / STEP) % 7);
  await db.query(`INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
    VALUES ($1, to_timestamp($2::double precision / 1000), $3::numeric, $3::numeric + 1, $3::numeric - 1, $3::numeric, 10, $3::numeric * 10, 5, now())`, [marketId, open, p]);
}

test("[BP01] a stalled series is evaluated once and then skipped (no observation_conflict); a new candle is evaluated", async () => {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
  resetCandleReadRelation(db);
  const entitlement = await approvedEntitlement(db);
  const marketId = (await db.query("INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', 'PASSTESTUSDT', 'PASSTEST') RETURNING market_id")).rows[0].market_id;
  const seriesId = (await db.query(`INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, purpose, collection_enabled, forward_evaluation_enabled)
    VALUES ('binance', 'spot', 'PASSTESTUSDT', '5m', 'exchange_rest', 'binance', 'https://api.binance.com/api/v3/klines', 'private_forward_research', false, false) RETURNING series_id::text`)).rows[0].series_id;
  await db.query("UPDATE vie.candle_series SET entitlement_id = $2, collection_enabled = true WHERE series_id = $1", [seriesId, entitlement]);
  await db.query("UPDATE vie.scan_markets SET series_5m_id = $2 WHERE market_id = $1", [marketId, seriesId]);
  const end = Math.floor((Date.now() - 3_600_000) / STEP) * STEP;
  for (let i = 288; i >= 1; i--) await bar(marketId, end - i * STEP);
  const count = async () => Number((await db.query("SELECT count(*) FROM vie.volume_baseline_observations WHERE series_id = $1", [seriesId])).rows[0].count);

  const first = await runBaselinePass(db, Date.now());
  assert.deepEqual([first.series, first.evaluated, first.alreadyEvaluated, first.failures.length], [1, 1, 0, 0], JSON.stringify(first));
  assert.equal(await count(), 1);

  // The root cause, reproduced: retention prunes the oldest hour of a stalled series, so recomputing the same open
  // time from the remaining history differs and is refused.
  await db.query("SET session_replication_role = replica"); // bypass append-only guards as an authorised retention run would
  await db.query("DELETE FROM vie.scan_bars WHERE market_id = $1 AND open_time < to_timestamp($2::double precision / 1000)", [marketId, end - 276 * STEP]);
  await db.query("SET session_replication_role = origin");
  const series = await new CandleRepository(db).getSeries(seriesId);
  await assert.rejects(() => computeAndStoreBaseline(db, series, end - STEP, undefined, true, "test"), /history is never rewritten/);

  // No new candle: the next pass skips the series and succeeds.
  const second = await runBaselinePass(db, Date.now() + 600_000);
  assert.deepEqual([second.evaluated, second.alreadyEvaluated, second.failures.length], [0, 1, 0], JSON.stringify(second));
  assert.equal(await count(), 1, "history unchanged");

  // A new closed candle is evaluated as before.
  await bar(marketId, end);
  const third = await runBaselinePass(db, end + 2 * STEP);
  assert.deepEqual([third.evaluated, third.alreadyEvaluated, third.failures.length], [1, 0, 0], JSON.stringify(third));
  assert.equal(await count(), 2);
});
