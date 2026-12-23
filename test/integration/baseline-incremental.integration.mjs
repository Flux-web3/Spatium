// The scheduled VIE-001 baseline pass is incremental: it reads only the candles the policy needs, only for series
// with a new closed candle, and stores the same hashed observations as the full-history computation.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Database, applyMigrations, loadMigrationFiles, CandleRepository, resetCandleReadRelation } from "../../packages/persistence/dist/index.js";
import { proposedBaselinePolicy } from "../../packages/research/dist/index.js";
import { runBaselinePass } from "../../apps/worker/dist/baseline-pass.js";
import { computeAndStoreBaseline } from "../../apps/worker/dist/research-service.js";
import { countingProxy } from "./idle-traffic.mjs";
import { approvedEntitlement } from "./rights-fixtures.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (!url) throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const MIGRATIONS = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."), "db/migrations");
const admin = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await admin.close(); });

const BAR = 300_000, DAY = 86_400_000;
const LATEST = Math.floor(Date.now() / BAR) * BAR - 2 * BAR; // open time of the newest closed bar
const SYMBOLS = ["AAAUSDT", "BBBUSDT", "CCCUSDT", "DDDUSDT"];

/** Eight days of 5m bars for four markets; BBB misses two slots, CCC is new, DDD has a zero-volume slot. */
async function fixture() {
  await admin.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(admin, await loadMigrationFiles(MIGRATIONS));
  resetCandleReadRelation(admin);
  const entitlement = await approvedEntitlement(admin);
  const ids = {};
  for (const [i, symbol] of SYMBOLS.entries()) {
    const market = (await admin.query("INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', $1, $2) RETURNING market_id", [symbol, symbol.slice(0, 3)])).rows[0].market_id;
    const series = (await admin.query(`INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, purpose, entitlement_id, collection_enabled, forward_evaluation_enabled)
      VALUES ('binance', 'spot', $1, '5m', 'exchange_rest', 'binance', 'https://api.binance.com/api/v3/klines', 'private_forward_research', $2, true, false) RETURNING series_id::text`, [symbol, entitlement])).rows[0].series_id;
    await admin.query("UPDATE vie.scan_markets SET series_5m_id = $2 WHERE market_id = $1", [market, series]);
    ids[symbol] = { market, series };
    await bars(market, LATEST - (symbol === "CCCUSDT" ? 2 : 8) * DAY, LATEST, i);
  }
  await admin.query("DELETE FROM vie.scan_bars WHERE market_id = $1 AND open_time = ANY($2)", [ids.BBBUSDT.market, [new Date(LATEST - DAY), new Date(LATEST - 3 * DAY)]]);
  return ids;
}
const bars = (market, from, to, i) => admin.query(`INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
  SELECT $1, t, 100, 101, 99, 100.5, v, v * 100.5, 3, now() FROM (SELECT t, CASE WHEN $4 = 3 AND t = $3::timestamptz - interval '2 days' THEN 0 ELSE 10 + $4 + (extract(epoch FROM t)::bigint / 300) % 17 END AS v
    FROM generate_series($2::timestamptz, $3::timestamptz, interval '5 minutes') t) x`, [market, new Date(from), new Date(to), i]);
const stored = async () => (await admin.query(`SELECT series_id::text, observation_open_time, status, raw_volume::text, baseline_mean::text, relative_volume::text, sample_count, candidate_count,
  excluded_slots, outlier_open_times, robust_median::text, policy_hash, input_hash, observation_hash FROM vie.volume_baseline_observations ORDER BY 1, 2`)).rows;

/** Run fn with a database client whose traffic is counted. */
async function counted(fn) {
  const u = new URL(url), proxy = await countingProxy(Number(u.port));
  u.port = String(proxy.port);
  const db = new Database({ connectionString: u.href, sslMode: "disable", maxConnections: 2 });
  try { const result = await fn(db); return { result, ...proxy.snapshot() }; } finally { await db.close(); await proxy.close(); }
}

test("[BI01] the incremental pass stores exactly what the full-history computation stores, from a fraction of the data", async () => {
  const ids = await fixture();
  const at = LATEST + BAR + 60_000;
  const full = await counted(async db => {
    const repo = new CandleRepository(db);
    for (const s of SYMBOLS) await computeAndStoreBaseline(db, await repo.getSeries(ids[s].series), LATEST, proposedBaselinePolicy(), true, "it", at);
  });
  const expected = await stored();
  assert.equal(expected.length, 4);
  assert.equal(new Set(expected.map(r => r.status)).size >= 2, true, "ready and not ready are both covered: " + expected.map(r => r.status));
  await fixture().then(f => Object.assign(ids, f));
  const inc = await counted(db => runBaselinePass(db, at));
  assert.deepEqual([inc.result.series, inc.result.evaluated, inc.result.alreadyEvaluated, inc.result.skipped, inc.result.failures], [4, 4, 0, 0, []]);
  const drop = r => { const { series_id: _, ...rest } = r; return JSON.stringify(rest); };
  assert.deepEqual((await stored()).map(drop).sort(), expected.map(drop).sort(), "identical values, exclusions and hashes");
  console.log(`baseline pass, 4 series: full history ${full.in} bytes received, ${full.out} sent; incremental ${inc.in} received, ${inc.out} sent`);
  assert.ok(inc.in < full.in / 20, `received ${inc.in} of ${full.in} bytes`);
});

test("[BI02] a second pass downloads no candle and stores nothing; a new bar costs one row set per advanced series", async () => {
  const ids = await fixture();
  const at = LATEST + BAR + 60_000;
  await runBaselinePass(admin, at);
  const before = await stored();
  const idle = await counted(db => runBaselinePass(db, at + 240_000));
  assert.deepEqual([idle.result.evaluated, idle.result.alreadyEvaluated], [0, 4]);
  assert.deepEqual(await stored(), before);
  assert.ok(idle.in < 6000 && idle.out < 6000, `an idle pass: ${idle.in} bytes received, ${idle.out} sent, connection included`);
  await bars(ids.AAAUSDT.market, LATEST + BAR, LATEST + BAR, 0);
  const next = await runBaselinePass(admin, at + BAR);
  assert.deepEqual([next.evaluated, next.alreadyEvaluated], [1, 3], "only the series that advanced");
  assert.equal((await stored()).length, 5);
});

test("[BI03] a bar that has not closed, or a series without current rights, is skipped; concurrent passes store one observation each", async () => {
  await fixture();
  assert.deepEqual((({ evaluated, skipped }) => ({ evaluated, skipped }))(await runBaselinePass(admin, LATEST + BAR - 1)), { evaluated: 0, skipped: 4 });
  const at = LATEST + BAR + 60_000;
  const results = await Promise.all([runBaselinePass(admin, at), runBaselinePass(admin, at)]);
  assert.deepEqual(results.map(r => r.failures), [[], []]);
  assert.equal((await stored()).length, 4);
  await admin.query("INSERT INTO vie.operating_profiles (territory_code, location_label, location_kind, purpose, recorded_by) VALUES ('YY', 'elsewhere', 'test', 'private_research', 'test')");
  await admin.query("ALTER TABLE vie.volume_baseline_observations DISABLE TRIGGER USER; DELETE FROM vie.volume_baseline_observations; ALTER TABLE vie.volume_baseline_observations ENABLE TRIGGER USER");
  assert.deepEqual((({ evaluated, skipped }) => ({ evaluated, skipped }))(await runBaselinePass(admin, at)), { evaluated: 0, skipped: 4 });
});
