import { approvedEntitlement, ensureOperatingProfile } from "./rights-fixtures.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { replaySignalLifecycle } from "../../packages/domain/dist/index.js";
import { defaultS05Config, runS05Replay, summarizeTrades } from "../../packages/research/dist/index.js";
import {
  CandleRepository,
  Database,
  ResearchRepository,
  ResearchRunConflictError,
  SignalConflictError,
  SignalLifecycleRepository,
  applyMigrations,
  ensureS05StrategyVersion,
  loadMigrationFiles,
  validateSchema
} from "../../packages/persistence/dist/index.js";
import { COSTS, DAY, FILL, T0, candlesFromCloses, choppyDeclineCloses, series } from "../helpers/candles.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });

async function fresh() {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
}

const NOW = T0 + 2000 * DAY;
const candles = candlesFromCloses(choppyDeclineCloses());
const window = { startMs: T0, endMs: T0 + candles.length * DAY, label: "all" };

async function seriesWithCandles(key = series(), sourceKind = "fixture") {
  const repo = new CandleRepository(db);
  const record = await repo.ensureSeries(key, sourceKind, "fixture", "test://fixture");
  await repo.insertCandles(record, candles.map(c => ({ ...c, series: key })), "test://fixture", NOW);
  return record;
}

async function issueOne(signals, record, overrides = {}) {
  const config = defaultS05Config("1d");
  await ensureS05StrategyVersion(signals, config);
  const issuance = {
    signalId: "sig-int-1", strategyId: "VIE-S05", strategyVersion: "s05-v1", configHash: "c".repeat(64),
    venue: record.key.venue, productType: record.key.productType, symbol: record.key.symbol, timeframe: "1d", direction: "long",
    issuedAtMs: T0 + DAY + 60_000, sourceCandleOpenTimeMs: T0, entryReferencePrice: "100", initialStopPrice: "90",
    quantity: "1", entryDeadlineMs: T0 + 2 * DAY, dataSnapshotRef: "candles:abc", ...overrides
  };
  const issued = await signals.issue({ issuance, candleSeriesId: record.seriesId, recordClass: "forward_shadow", researchRunId: null, evidence: { test: true }, sourceReferences: ["candles:abc"] });
  return { issuance, issued };
}

const entry = { type: "entry_filled", eventId: "e1", sequence: 1, occurredAtMs: T0 + DAY + 60_000, sourceCandleOpenTimeMs: T0 + DAY, referencePrice: "101", fillPrice: "101" };
const adjust = (seq, prev, next, day) => ({ type: "stop_adjusted", eventId: "a" + seq, sequence: seq, occurredAtMs: T0 + (day + 1) * DAY + 60_000, sourceCandleOpenTimeMs: T0 + day * DAY, previousStop: prev, newStop: next, reason: "trail", rule: "s05-v1:stop", referencePrice: "120" });

test("migrations 001-046 apply through the runner and validate", async () => {
  await fresh();
  const status = await validateSchema(db, await loadMigrationFiles(MIGRATIONS));
  assert.equal(status.status, "ok");
  assert.deepEqual(status.versions, ["001_initial", "002_rpi_reporting", "003_ingestion_runtime", "004_research_engine", "005_portfolio_reporting", "006_market_data_qualification", "007_operational_durability", "008_signal_lifecycle_integrity", "009_baseline_policy_framework", "010_s05_research_experiments", "011_trade_flow_breakdown", "012_vie_feature_store", "013_spatium_product", "014_spatium_free_tier", "015_spatium_admin_web", "016_spatium_live_market_scan", "017_owner_risk_acceptance_public_access", "018_multi_timeframe_volume_profiles", "019_crypto_only_market_universe", "020_product_market_catalogue", "021_user_volume_alert_controls", "022_user_volume_alert_budget", "023_cross_exchange_alert_grouping", "024_extended_volume_baselines_and_severity", "025_volume_surge_thread_history", "026_liquidity_qualification_engine", "027_liquidity_qualification_activation_boundary", "028_orderbook_response_time_and_retry", "029_bounded_orderbook_clock_skew", "030_orderbook_retry_budget", "031_live_5m_baseline_series", "032_baseline_engine_table_grants", "033_bybit_rate_limit_adaptation", "034_dynamic_liquidity_reassessment", "035_liquidity_refresh_payload_clock_age", "036_forward_shadow_daily_priority_and_surge_profiles", "037_intraday_same_slot_sample_completeness", "038_forward_shadow_daily_backfill_throughput", "039_provider_scoped_local_import_series", "040_bybit_trade_archive_rights", "041_funding_history_store", "042_bybit_funding_metadata_rights", "043_funding_instrument_metadata_snapshots", "044_funding_mark_price", "045_restore_documented_surge_profile_ranges", "046_provider_scoped_scanner_series_upsert"]);
});

test("issuance (including the initial stop) is immutable in the database; signals are never deleted", async () => {
  await fresh();
  const signals = new SignalLifecycleRepository(db);
  const record = await seriesWithCandles();
  const { issued } = await issueOne(signals, record);
  await assert.rejects(() => db.query("UPDATE vie.signals SET stop_price = 95 WHERE signal_id = $1", [issued.signalUuid]), /immutable/);
  await assert.rejects(() => db.query("UPDATE vie.signals SET entry_price = 1 WHERE signal_id = $1", [issued.signalUuid]), /immutable/);
  await assert.rejects(() => db.query("DELETE FROM vie.signals WHERE signal_id = $1", [issued.signalUuid]), /never deleted/);
  await assert.rejects(() => db.query("UPDATE vie.signals SET current_stop_price = 95 WHERE signal_id = $1", [issued.signalUuid]), /exactly one appended event/, "projection cannot change without an event");
  const again = await issueOne(signals, record);
  assert.equal(again.issued.created, false, "re-issuing (worker recovery) does not duplicate the signal");
  assert.equal(again.issued.signalUuid, issued.signalUuid);
  await assert.rejects(() => issueOne(signals, record, { initialStopPrice: "89" }), SignalConflictError);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.signals")).rows[0].n, 1);
});

test("typed events: projection, effective stop, idempotency and DB-level rejection of invalid events", async () => {
  await fresh();
  const signals = new SignalLifecycleRepository(db);
  const record = await seriesWithCandles();
  const { issued, issuance } = await issueOne(signals, record);
  assert.equal(await signals.appendEvent(issuance.signalId, entry), "applied");
  assert.equal(await signals.appendEvent(issuance.signalId, adjust(2, "90", "95", 2)), "applied");
  assert.equal(await signals.appendEvent(issuance.signalId, adjust(2, "90", "95", 2)), "duplicate");
  await assert.rejects(() => signals.appendEvent(issuance.signalId, { ...adjust(2, "90", "96", 2) }), SignalConflictError);
  await assert.rejects(() => signals.appendEvent(issuance.signalId, adjust(3, "95", "94", 3)), /loosening_stop/);

  const projection = (await db.query("SELECT signal_state, stop_price::text, current_stop_price::text, last_event_sequence FROM vie.signals WHERE signal_id = $1", [issued.signalUuid])).rows[0];
  assert.deepEqual(projection, { signal_state: "active", stop_price: "90", current_stop_price: "95", last_event_sequence: 2 });
  const view = (await db.query("SELECT initial_stop_price::text, effective_stop_price::text, adjustment_count::int FROM vie.signal_effective_stop WHERE signal_id = $1", [issued.signalUuid])).rows[0];
  assert.deepEqual(view, { initial_stop_price: "90", effective_stop_price: "95", adjustment_count: 1 });

  // Bypassing the repository: the database itself rejects invalid typed events.
  const raw = (seq, type, toState, payload) => db.query(
    `INSERT INTO vie.signal_events (signal_id, event_type, from_state, to_state, event_time, event_payload, sequence_no, event_key, source_candle_open_time)
     VALUES ($1, $2, 'active', $3, now(), $4::jsonb, $5, $6, now())`, [issued.signalUuid, type, toState, JSON.stringify(payload), seq, "raw" + seq]);
  await assert.rejects(() => raw(3, "stop_adjusted", "active", { previous_stop: "95", new_stop: "93", reason: "x", rule: "r", reference_price: "120" }), /stop_not_tightened/, "the 008 lifecycle gate rejects a loosening stop before the payload CHECK");
  await assert.rejects(() => raw(7, "rule_exit", "exited", { reason: "x", reference_price: "1", fill_price: "1", quantity: "1" }), /does not follow/);
  await assert.rejects(() => raw(3, "rule_exit", "stopped", { reason: "x", reference_price: "1", fill_price: "1", quantity: "1" }), /signal_events_typed_payload/, "rule exit can never be recorded as a stop");
  await assert.rejects(() => db.query("UPDATE vie.signal_events SET event_payload = '{}'::jsonb WHERE signal_id = $1", [issued.signalUuid]), /append-only/);

  // Partial then final rule exit; terminal state blocks further events.
  await signals.appendEvent(issuance.signalId, { type: "partial_exit", eventId: "p", sequence: 3, occurredAtMs: T0 + 5 * DAY, sourceCandleOpenTimeMs: T0 + 4 * DAY, quantity: "0.4", remainingQuantity: "0.6", referencePrice: "110", fillPrice: "110", reason: "score_decline" });
  await signals.appendEvent(issuance.signalId, { type: "rule_exit", eventId: "x", sequence: 4, occurredAtMs: T0 + 6 * DAY, sourceCandleOpenTimeMs: T0 + 5 * DAY, reason: "ensemble_score_below_exit_threshold", referencePrice: "111", fillPrice: "111", quantity: "0.6" });
  const final = (await db.query("SELECT signal_state, closed_quantity::text, remaining_quantity::text, terminal_reason FROM vie.signals WHERE signal_id = $1", [issued.signalUuid])).rows[0];
  assert.deepEqual(final, { signal_state: "exited", closed_quantity: "1", remaining_quantity: "0", terminal_reason: "ensemble_score_below_exit_threshold" });
  await assert.rejects(() => raw(5, "cancelled", "cancelled", { reason: "late" }), /terminal/);

  const loaded = await signals.load(issuance.signalId);
  assert.equal(loaded.events.length, 4);
  assert.deepEqual(JSON.stringify(replaySignalLifecycle(loaded.issuance, loaded.events).exits), JSON.stringify(loaded.view.exits), "DB replay is deterministic");
});

test("candles: idempotent ingestion, conflicts kept as evidence, invalid and incomplete rows rejected, series separated", async () => {
  await fresh();
  const repo = new CandleRepository(db);
  const binance = await repo.ensureSeries(series(), "fixture", "fixture", null);
  const bybit = await repo.ensureSeries(series({ venue: "bybit" }), "fixture", "fixture", null);
  assert.notEqual(binance.seriesId, bybit.seriesId);
  const first = await repo.insertCandles(binance, candles.slice(0, 10), "test", NOW);
  assert.equal(first.inserted, 10);
  const again = await repo.insertCandles(binance, candles.slice(0, 10), "test", NOW);
  assert.deepEqual([again.inserted, again.identicalDuplicates, again.conflicts], [0, 10, 0]);
  const revised = await repo.insertCandles(binance, [{ ...candles[3], close: String(Number(candles[3].close) + 0.5), high: String(Number(candles[3].high) + 1) }], "test", NOW);
  assert.equal(revised.conflicts, 1);
  assert.equal((await repo.loadCandles(binance))[3].close, candles[3].close, "stored candle not overwritten");
  const invalid = await repo.insertCandles(binance, [{ ...candles[20], high: "1" }, { ...candles[21], series: series({ venue: "bybit" }) }], "test", NOW);
  assert.equal(invalid.inserted, 0);
  assert.deepEqual(invalid.rejected.map(r => r.reason.split(":")[0]), ["invalid", "series_mismatch"]);
  const open = await repo.insertCandles(binance, [candles[30]], "test", candles[30].closeTimeMs - 1);
  assert.deepEqual(open.rejected.map(r => r.reason), ["not_closed_at_fetch"]);
  await assert.rejects(() => db.query(
    `INSERT INTO vie.market_candles VALUES ($1, $2, $3, 100, 99, 98, 100, 1, 1, 1, 'x', $4)`,
    [binance.seriesId, new Date(candles[40].openTimeMs), new Date(candles[40].closeTimeMs), new Date(NOW)]), /check constraint/);
  await assert.rejects(() => db.query(
    `INSERT INTO vie.market_candles VALUES ($1, $2, $3, 100, 101, 99, 100, 1, 1, 1, 'x', $4)`,
    [binance.seriesId, new Date(candles[41].openTimeMs + 1), new Date(candles[41].closeTimeMs + 1), new Date(NOW)]), /aligned/);
  await assert.rejects(() => db.query(`DELETE FROM vie.market_candles WHERE series_id = $1`, [binance.seriesId]), /append-only/);
  await repo.insertCandles(binance, [candles[15]], "test", NOW);
  const status = await repo.seriesStatus(binance);
  assert.equal(status.missingCandles, 5, "candles 0..9 and 15 stored: 10..14 are missing");
  assert.deepEqual(status.gaps, [{ afterOpenTimeMs: candles[9].openTimeMs, nextOpenTimeMs: candles[15].openTimeMs, missing: 5 }]);
  assert.equal(status.conflicts, 1);
});

test("live collection cannot be enabled without an approved klines entitlement for the series' purpose", async () => {
  await fresh();
  const repo = new CandleRepository(db);
  const exchange = await repo.ensureSeries(series(), "exchange_rest", "binance", "https://api.binance.com/api/v3/klines", "private_historical_research");
  await assert.rejects(() => repo.setCollection(exchange.seriesId, true, null), /no_entitlement/);
  await ensureOperatingProfile(db);
  const pending = (await db.query(
    `INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version, rights_status)
     VALUES ('binance', 'binance', 'spot', 'klines', 'public_rest', 'private_historical_research', 'ZZ', 'pending-1', 'pending') RETURNING entitlement_id`)).rows[0].entitlement_id;
  const tradesOnly = await approvedEntitlement(db, { dataset: "trades", purpose: "private_historical_research", terms: "trades-1" });
  const forwardOnly = await approvedEntitlement(db, { dataset: "klines", purpose: "private_forward_research", terms: "forward-1" });
  await assert.rejects(() => repo.setCollection(exchange.seriesId, true, pending), /entitlement_pending/);
  await assert.rejects(() => repo.setCollection(exchange.seriesId, true, tradesOnly), /dataset_mismatch/);
  await assert.rejects(() => repo.setCollection(exchange.seriesId, true, forwardOnly), /purpose_mismatch/, "a forward approval does not cover a historical series");
  const enabled = await repo.setCollection(exchange.seriesId, true, await approvedEntitlement(db, { purpose: "private_historical_research", terms: "hist-1" }), false);
  assert.equal(enabled.collectionEnabled, true);
  await assert.rejects(() => repo.setCollection(exchange.seriesId, true, enabled.entitlementId, true), /forward_evaluation_purpose/, "no forward shadow on a historical series");
  const fixture = await repo.ensureSeries(series(), "fixture", "fixture", null);
  await assert.rejects(() => repo.setCollection(fixture.seriesId, true, enabled.entitlementId), /check constraint|klines entitlement/, "fixture series can never be live-collected");
});

test("replay persistence: run, signals, typed events, evaluations and ledger reconcile; reruns are idempotent", async () => {
  await fresh();
  const record = await seriesWithCandles();
  const repo = new CandleRepository(db);
  const stored = await repo.loadCandles(record);
  const config = { ...defaultS05Config("1d"), entryScoreThreshold: "0.6", exitScoreThreshold: "0.1", stop: { source: "low", lookback: 60, trailing: true }, partialExits: [{ scoreAtOrBelow: "0.45", fractionOfOriginal: "0.5" }] };
  const result = runS05Replay({ runId: "it-run-1", candles: stored, config, costs: COSTS, fill: FILL, funding: { status: "not_applicable" }, window });
  const summary = summarizeTrades(result.trades, window.startMs, window.endMs);
  const research = new ResearchRepository(db);
  const persisted = await research.persistReplay({ result, series: record, runKind: "backtest", codeVersion: "test", summary });
  assert.equal(persisted.status, "created");
  assert.equal((await research.persistReplay({ result, series: record, runKind: "backtest", codeVersion: "test", summary })).status, "already_persisted");
  const different = runS05Replay({ runId: "it-run-1", candles: stored, config: defaultS05Config("1d"), costs: COSTS, fill: FILL, funding: { status: "not_applicable" }, window });
  await assert.rejects(() => research.persistReplay({ result: different, series: record, runKind: "backtest", codeVersion: "test", summary }), ResearchRunConflictError);

  const totals = await research.ledgerTotals("it-run-1");
  assert.equal(totals.signals, summary.signals);
  assert.equal(totals.closed, summary.completed);
  assert.equal(totals.open, summary.open);
  assert.equal(Number(totals.grossReturnSum), Number(summary.grossReturnSum));
  assert.equal((await db.query("SELECT ($1::numeric = $2::numeric) AS same", [totals.netReturnSum, summary.netReturnSum])).rows[0].same, true, "exact net reconciliation");

  const evaluations = (await db.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE decision = 'enter')::int AS entries, count(*) FILTER (WHERE decision = 'enter' AND signal_id IS NULL)::int AS orphan FROM vie.strategy_evaluations WHERE run_key = 'it-run-1'")).rows[0];
  assert.equal(evaluations.n, result.evaluations.length);
  assert.equal(evaluations.entries, result.signals.length);
  assert.equal(evaluations.orphan, 0);
  const legs = (await db.query(`SELECT count(*)::int AS n FROM vie.signal_simulation_legs`)).rows[0].n;
  assert.equal(legs, result.trades.reduce((n, t) => n + t.legs.length, 0));
  const partials = (await db.query(`SELECT count(*)::int AS n FROM vie.signal_events WHERE event_type = 'partial_exit'`)).rows[0].n;
  assert.ok(partials >= 1);
  // Shadow ledger is append-only and spot rows can never carry funding.
  await assert.rejects(() => db.query("UPDATE vie.signal_simulation_runs SET realized_gross_pnl = 0"), /append-only/);
  const anySignal = (await db.query("SELECT signal_id FROM vie.signals LIMIT 1")).rows[0].signal_id;
  await assert.rejects(() => db.query(
    `INSERT INTO vie.signal_simulation_runs (signal_id, simulation_version, lifecycle_sequence, cutoff_at, status, lifecycle_state, product_type, quantity, closed_quantity, remaining_quantity, realized_gross_pnl, funding_status, funding_cost, fill_model_version)
     VALUES ($1, 'x', 99, now(), 'open', 'active', 'spot', 1, 0, 1, 0, 'available', 1, 'next-open-v1')`, [anySignal]), /check constraint/);
});
