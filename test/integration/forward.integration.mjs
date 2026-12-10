import { approvedEntitlement } from "./rights-fixtures.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { HealthRegistry } from "../../packages/ingestion/dist/index.js";
import { CandleRepository, Database, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import { defaultS05Config } from "../../packages/research/dist/index.js";
import { ForwardS05Runner } from "../../apps/worker/dist/research-service.js";
import { COSTS, DAY, FILL, T0, candlesFromCloses, series, trendCloses } from "../helpers/candles.mjs";
import { silent } from "../helpers/fakes.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });

const all = candlesFromCloses(trendCloses());

async function setup(count) {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
  const repo = new CandleRepository(db);
  const record = await repo.ensureSeries(series(), "exchange_rest", "binance", "https://api.binance.com/api/v3/klines", "private_forward_research");
  const entitlement = await approvedEntitlement(db, { purpose: "private_forward_research", terms: "t1" });
  const enabled = await repo.setCollection(record.seriesId, true, entitlement, true);
  await repo.insertCandles(enabled, all.slice(0, count), "test", all[count - 1].closeTimeMs);
  return { repo, record: enabled };
}

function runner(nowMs, health = new HealthRegistry(nowMs)) {
  return new ForwardS05Runner(db, {
    config: defaultS05Config("1d"), costs: COSTS, fill: FILL, forwardStartMs: T0 + 380 * DAY,
    freshnessGraceMs: 0, now: () => nowMs, health, logger: silent
  });
}

const counts = async () => (await db.query(`SELECT
  (SELECT count(*)::int FROM vie.signals) AS signals,
  (SELECT count(*)::int FROM vie.signal_events WHERE sequence_no IS NOT NULL) AS events,
  (SELECT count(*)::int FROM vie.strategy_evaluations) AS evaluations,
  (SELECT count(*)::int FROM vie.signal_simulation_runs) AS simulations`)).rows[0];

test("forward shadow evaluation is idempotent across restarts and extends with new candles only", async () => {
  const { repo, record } = await setup(430);
  const now = all[429].closeTimeMs + 60_000;
  const first = await runner(now).runOnce(record);
  assert.equal(first.status, "evaluated");
  assert.ok(first.signals >= 1);
  const after1 = await counts();
  assert.ok(after1.signals >= 1 && after1.events >= 1 && after1.evaluations >= 49);

  // Worker restart: a fresh runner instance re-processes the same history.
  const second = await runner(now).runOnce(record);
  assert.equal(second.status, "evaluated");
  assert.equal(second.newEvents, 0);
  assert.equal(second.newEvaluations, 0);
  assert.deepEqual(await counts(), after1, "no duplicate signals, events, evaluations or simulation revisions");

  await repo.insertCandles(record, all.slice(430, 440), "test", all[439].closeTimeMs);
  const third = await runner(all[439].closeTimeMs + 60_000).runOnce(record);
  assert.equal(third.status, "evaluated");
  assert.equal(third.newEvaluations, 10);
  const signal = (await db.query("SELECT record_class, research_run_id, signal_state FROM vie.signals ORDER BY issued_at LIMIT 1")).rows[0];
  assert.equal(signal.record_class, "forward_shadow");
  assert.equal(signal.research_run_id, null);
});

test("a forward start inside the latest daily candle waits instead of reporting a completed evaluation", async () => {
  const { record } = await setup(400);
  const now = all[399].closeTimeMs + 60_000;
  const forwardStartMs = all[399].openTimeMs + 12 * 60 * 60_000;
  const health = new HealthRegistry(now);
  const outcome = await new ForwardS05Runner(db, {
    config: defaultS05Config("1d"), costs: COSTS, fill: FILL, forwardStartMs,
    freshnessGraceMs: 0, now: () => now, health, logger: silent
  }).runOnce(record);
  assert.equal(outcome.status, "waiting");
  assert.equal(outcome.reason, "forward_window_not_started");
  assert.equal(outcome.forwardStartAt, new Date(forwardStartMs).toISOString());
  assert.ok(outcome.outsideWindowCandles > 0);
  assert.equal((await counts()).evaluations, 0, "pre-start candles are not persisted as forward decisions");
  assert.equal((await counts()).signals, 0, "pre-start candles cannot issue shadow signals");
  const component = health.snapshot(now).components.find(c => c.name.startsWith("strategy:"));
  assert.equal(component.status, "not_ready");
  assert.equal(component.detail.reason, "forward_window_not_started");
});

test("a stale feed blocks evaluation and is recorded as blocked, never as 'no signal'", async () => {
  const { record } = await setup(430);
  const health = new HealthRegistry(0);
  const staleNow = all[429].closeTimeMs + 3 * DAY;
  const outcome = await runner(staleNow, health).runOnce(record);
  assert.equal(outcome.status, "blocked");
  assert.equal(outcome.reason, "data_stale");
  const rows = (await db.query("SELECT evaluation_status, decision FROM vie.strategy_evaluations")).rows;
  assert.deepEqual(rows, [{ evaluation_status: "data_stale", decision: "data_stale" }]);
  assert.equal((await counts()).signals, 0, "no signal is issued from stale data");
  await runner(staleNow, health).runOnce(record);
  assert.equal((await counts()).evaluations, 1, "the blocked evaluation is not duplicated");
  const component = health.snapshot(staleNow).components.find(c => c.name.startsWith("strategy:"));
  assert.equal(component.status, "stale");
  await assert.rejects(() => db.query(
    `INSERT INTO vie.strategy_evaluations (run_key, series_id, strategy_id, strategy_version, config_hash, source_candle_open_time, evaluation_status, decision)
     VALUES ('x', $1, 'VIE-S05', 's05-v1', $2, now(), 'data_stale', 'no_signal')`, [record.seriesId, "a".repeat(64)]), /check constraint/,
    "the database refuses to record a skipped evaluation as a no-signal decision");
});

test("an incomplete candle is never stored and therefore can never produce a signal", async () => {
  const { repo, record } = await setup(400);
  assert.equal((await runner(all[399].closeTimeMs + 60_000).runOnce(record)).status, "evaluated");
  const before = await counts();
  const open = all[400];
  const result = await repo.insertCandles(record, [open], "test", open.closeTimeMs - 1);
  assert.deepEqual(result.rejected.map(r => r.reason), ["not_closed_at_fetch"]);
  assert.equal(await repo.latestOpenTime(record.seriesId), all[399].openTimeMs);
  const outcome = await runner(open.closeTimeMs - 1).runOnce(record);
  assert.notEqual(outcome.status, "failed");
  const evaluatedSources = (await db.query("SELECT max(source_candle_open_time) AS latest FROM vie.strategy_evaluations")).rows[0].latest;
  assert.ok(evaluatedSources === null || evaluatedSources.getTime() <= all[399].openTimeMs, "nothing evaluated on the open candle");
  assert.deepEqual(await counts(), before, "no new signal, event or evaluation from an incomplete candle");
});
