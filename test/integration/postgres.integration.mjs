import { approvedEntitlement, ensureOperatingProfile } from "./rights-fixtures.mjs";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MappingTransitionError } from "../../packages/domain/dist/index.js";
import {
  DEFAULT_STREAM_ENDPOINTS,
  InstrumentMetadataError,
  parseBinanceRestAggregateTrades,
  parseBinanceSpotInstrument,
  parseBybitInstrument
} from "../../packages/exchange-adapters/dist/index.js";
import { HealthRegistry, IngestionRuntime, candidateFingerprint } from "../../packages/ingestion/dist/index.js";
import {
  AggregateConflictError,
  CheckpointRegressionError,
  Database,
  DatabaseUnavailableError,
  IngestionLease,
  PostgresAggregateSink,
  RegistryError,
  RegistryRepository,
  applyMigrations,
  loadMigrationFiles,
  validateSchema
} from "../../packages/persistence/dist/index.js";
import {
  FakeClock, FakeSocketFactory, MemorySink, binanceAggTrade, binanceCombined, binanceRestRow, flushMicrotasks, silent
} from "../helpers/fakes.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") {
  throw new Error("VIE_TEST_DATABASE_URL is required for PostgreSQL integration tests (see test/postgres/run-integration.sh).");
}

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, "../../db/migrations");
const W0 = 1_767_225_600_000;
const MIN = 60_000;

const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });

async function freshSchema() {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  return applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
}

function spotCandidate(symbol = "BTCUSDT", status = "TRADING") {
  return parseBinanceSpotInstrument({ symbols: [{
    symbol, status, baseAsset: symbol.replace(/USDT$/u, ""), quoteAsset: "USDT",
    filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }, { filterType: "LOT_SIZE", minQty: "0.00001", maxQty: "9000", stepSize: "0.00001" }]
  }] }, symbol);
}

function bybitLinearCandidate(status = "Trading") {
  return parseBybitInstrument({ retCode: 0, result: { category: "linear", list: [{
    symbol: "BTCUSDT", status, baseCoin: "BTC", quoteCoin: "USDT", settleCoin: "USDT", contractType: "LinearPerpetual",
    priceFilter: { tickSize: "0.10" },
    lotSizeFilter: { qtyStep: "0.001", minOrderQty: "0.001", maxOrderQty: "1190", maxMktOrderQty: "500", minNotionalValue: "5" }
  }] } }, "linear", "BTCUSDT");
}

async function activeSpotMapping(registry, { symbol = "BTCUSDT", now = Date.now() } = {}) {
  const discovered = await registry.discover({ candidate: spotCandidate(symbol), sourceEndpoint: "fixture", fetchedAtMs: now, mappingVersion: "binance-spot-" + symbol.toLowerCase() + "-v1", actor: "test" });
  await registry.verifyQuantityUnit(discovered.mappingId, {
    sourceQuantityUnit: "base_asset", contractSizeInBaseAsset: null, evidenceKind: "official_documentation",
    evidenceUri: "https://developers.binance.com/en/docs/products/spot/faqs/spot_glossary", reviewedAtMs: now, mappingVersion: discovered.mappingVersion
  }, "test");
  const entitlementId = await approvedEntitlement(db, { dataset: "trades", channel: "public_websocket_and_rest", purpose: "private_forward_research", terms: "fixture-terms-" + symbol });
  await registry.reviewRights(discovered.mappingId, entitlementId, "test", now);
  await registry.approve(discovered.mappingId, "test", now);
  return registry.activate(discovered.mappingId, "test", now, 86_400_000);
}

test("migration runner applies all migrations, is idempotent and detects edited migrations", async () => {
  const all = ["001_initial", "002_rpi_reporting", "003_ingestion_runtime", "004_research_engine", "005_portfolio_reporting", "006_market_data_qualification", "007_operational_durability", "008_signal_lifecycle_integrity", "009_baseline_policy_framework", "010_s05_research_experiments", "011_trade_flow_breakdown", "012_vie_feature_store", "013_spatium_product", "014_spatium_free_tier", "015_spatium_admin_web", "016_spatium_live_market_scan", "017_owner_risk_acceptance_public_access", "018_multi_timeframe_volume_profiles", "019_crypto_only_market_universe", "020_product_market_catalogue", "021_user_volume_alert_controls", "022_user_volume_alert_budget", "023_cross_exchange_alert_grouping", "024_extended_volume_baselines_and_severity", "025_volume_surge_thread_history", "026_liquidity_qualification_engine", "027_liquidity_qualification_activation_boundary", "028_orderbook_response_time_and_retry", "029_bounded_orderbook_clock_skew", "030_orderbook_retry_budget", "031_live_5m_baseline_series", "032_baseline_engine_table_grants", "033_bybit_rate_limit_adaptation", "034_dynamic_liquidity_reassessment", "035_liquidity_refresh_payload_clock_age", "036_forward_shadow_daily_priority_and_surge_profiles", "037_intraday_same_slot_sample_completeness", "038_forward_shadow_daily_backfill_throughput", "039_provider_scoped_local_import_series", "040_bybit_trade_archive_rights", "041_funding_history_store", "042_bybit_funding_metadata_rights", "043_funding_instrument_metadata_snapshots", "044_funding_mark_price", "045_restore_documented_surge_profile_ranges", "046_provider_scoped_scanner_series_upsert"];
  const report = await freshSchema();
  assert.deepEqual(report.applied, all);
  const again = await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
  assert.deepEqual(again.applied, []);
  assert.equal(again.alreadyApplied.length, all.length);
  assert.deepEqual(await validateSchema(db, await loadMigrationFiles(MIGRATIONS)), { status: "ok", versions: all });

  const tampered = mkdtempSync(path.join(tmpdir(), "vie-mig-"));
  cpSync(MIGRATIONS, tampered, { recursive: true });
  const file = path.join(tampered, "002_rpi_reporting.up.sql");
  writeFileSync(file, readFileSync(file, "utf8") + "\n-- edited\n");
  const tamperedFiles = await loadMigrationFiles(tampered);
  const validation = await validateSchema(db, tamperedFiles);
  assert.equal(validation.status, "invalid");
  assert.deepEqual(validation.problems, ["checksum_mismatch:002_rpi_reporting"]);
  await assert.rejects(() => applyMigrations(db, tamperedFiles), /Checksum mismatch/);

  await db.query("DROP SCHEMA vie_app CASCADE; DROP SCHEMA vie CASCADE");
  assert.deepEqual(await validateSchema(db, await loadMigrationFiles(MIGRATIONS)), { status: "invalid", problems: ["schema_not_initialised"] });
});

test("registry lifecycle cannot be bypassed and every gate is enforced in the database", async () => {
  await freshSchema();
  const registry = new RegistryRepository(db);
  const now = Date.now();
  const discovered = await registry.discover({ candidate: spotCandidate(), sourceEndpoint: "fixture", fetchedAtMs: now, mappingVersion: "binance-spot-btc-v1", actor: "test" });
  assert.equal(discovered.lifecycleState, "metadata_validated");
  assert.equal(discovered.sourceQuantityUnit, null, "unit is unknown until verified");
  assert.equal(discovered.priceTickSize, "0.01");

  await assert.rejects(() => registry.activate(discovered.mappingId, "test", now, 1), MappingTransitionError);
  await assert.rejects(() => registry.approve(discovered.mappingId, "test", now), MappingTransitionError);
  await assert.rejects(() => db.query("UPDATE vie.venue_instrument_mappings SET lifecycle_state = 'active', mapping_status = 'verified' WHERE mapping_id = $1", [discovered.mappingId]), /violates check constraint|requires an existing provider entitlement/);

  await assert.rejects(() => registry.verifyQuantityUnit(discovered.mappingId, {
    sourceQuantityUnit: "contracts", contractSizeInBaseAsset: "0.001", evidenceKind: "official_documentation",
    evidenceUri: "x", reviewedAtMs: now, mappingVersion: discovered.mappingVersion
  }, "test"), InstrumentMetadataError, "the existing approval gate rejects a conflicting unit");
  assert.equal((await registry.get(discovered.mappingId)).lifecycleState, "metadata_validated", "failed step rolled back");

  await registry.verifyQuantityUnit(discovered.mappingId, {
    sourceQuantityUnit: "base_asset", contractSizeInBaseAsset: null, evidenceKind: "official_documentation",
    evidenceUri: "https://developers.binance.com/en/docs/products/spot/faqs/spot_glossary", reviewedAtMs: now, mappingVersion: discovered.mappingVersion
  }, "test");

  const pending = await registry.recordEntitlement({
    provider: "binance", venue: "binance", productType: "spot", dataset: "trades", accessChannel: "public_websocket_and_rest",
    purpose: "private_forward_research", territoryCode: "ZZ", termsVersion: "t1", rightsStatus: "pending",
    evidenceUri: null, reviewedAtMs: null, expiresAtMs: null, reviewNotes: null, actor: "test"
  });
  await assert.rejects(() => registry.reviewRights(discovered.mappingId, pending, "test", now), /not approved and current/);
  const wrongProduct = await approvedEntitlement(db, { product: "linear_perpetual", dataset: "trades", channel: "public_websocket_and_rest", purpose: "private_forward_research", terms: "t2" });
  await assert.rejects(() => registry.reviewRights(discovered.mappingId, wrongProduct, "test", now), /not approved and current/);
  // A historical-research approval never authorises forward ingestion of the live trade stream.
  const historicalOnly = await approvedEntitlement(db, { dataset: "trades", channel: "public_websocket_and_rest", purpose: "private_historical_research", terms: "t2h" });
  await assert.rejects(() => registry.reviewRights(discovered.mappingId, historicalOnly, "test", now), /purpose_mismatch/);
  const approvedRights = await approvedEntitlement(db, { dataset: "trades", channel: "public_websocket_and_rest", purpose: "private_forward_research", terms: "t3" });
  await registry.reviewRights(discovered.mappingId, approvedRights, "test", now);
  const approved = await registry.approve(discovered.mappingId, "test", now);
  assert.equal(approved.mappingStatus, "verified");

  await assert.rejects(() => registry.activate(discovered.mappingId, "test", now + 2 * 86_400_000, 86_400_000), RegistryError, "stale metadata blocks activation");
  const active = await registry.activate(discovered.mappingId, "test", now, 86_400_000);
  assert.equal(active.lifecycleState, "active");

  const specs = await registry.loadActiveMappings();
  assert.equal(specs.length, 1);
  assert.equal(specs[0].identity.sourceQuantityUnit, "base_asset");
  assert.equal(specs[0].streamKind, "binance_spot");
  assert.equal(specs[0].checkpoint, null);

  // Metadata refresh: limit change is drift; loss of trading status suspends.
  const unchanged = await registry.applyMetadataRefresh(discovered.mappingId, { status: "ok", candidate: spotCandidate(), fetchedAtMs: now, fromCache: false, fingerprint: candidateFingerprint(spotCandidate()) }, "fixture");
  assert.equal(unchanged.change.kind, "unchanged");
  const halted = spotCandidate("BTCUSDT", "HALT");
  const result = await registry.applyMetadataRefresh(discovered.mappingId, { status: "ok", candidate: halted, fetchedAtMs: now, fromCache: false, fingerprint: candidateFingerprint(halted) }, "fixture");
  assert.equal(result.suspended, true);
  assert.equal(result.record.lifecycleState, "suspended");
  assert.equal(result.record.suspensionReason, "metadata_status_changed");
  assert.deepEqual(await registry.loadActiveMappings(), []);
  await assert.rejects(() => registry.activate(discovered.mappingId, "test", now, 86_400_000), MappingTransitionError);

  const audit = await db.query("SELECT event_type FROM vie.audit_events WHERE entity_id = $1 ORDER BY event_time, audit_event_id", [discovered.mappingId]);
  for (const expected of ["mapping_discovered", "mapping_verify_quantity_unit", "mapping_review_rights", "mapping_approve", "mapping_activate", "mapping_suspend"]) {
    assert.ok(audit.rows.some(row => row.event_type === expected), "audit contains " + expected);
  }
});

test("derivative quantity units require trade-to-kline reconciliation evidence", async () => {
  await freshSchema();
  const registry = new RegistryRepository(db);
  const now = Date.now();
  const mapping = await registry.discover({ candidate: bybitLinearCandidate(), sourceEndpoint: "fixture", fetchedAtMs: now, mappingVersion: "bybit-linear-btc-v1", actor: "test" });
  await assert.rejects(() => registry.verifyQuantityUnit(mapping.mappingId, {
    sourceQuantityUnit: "base_asset", contractSizeInBaseAsset: null, evidenceKind: "official_documentation",
    evidenceUri: "https://bybit-exchange.github.io/docs/v5/market/kline", reviewedAtMs: now, mappingVersion: mapping.mappingVersion
  }, "test"), /trade-to-kline reconciliation/);
  const notTrading = await registry.discover({ candidate: bybitLinearCandidate("PreLaunch"), sourceEndpoint: "fixture", fetchedAtMs: now, mappingVersion: "bybit-linear-btc-v0", actor: "test" });
  assert.equal(notTrading.lifecycleState, "discovered", "a non-trading instrument cannot be metadata-validated");
});

function commitFor(mappingId, overrides = {}, checkpointOverrides = {}) {
  const aggregate = {
    series: { mappingId, venue: "binance", productType: "spot", venueInstrumentId: "BTCUSDT", canonicalInstrumentId: "BTC/USDT", quoteAsset: "USDT", mappingVersion: "binance-spot-btcusdt-v1" },
    windowStartMs: W0, windowEndMs: W0 + MIN, coverageState: "complete", coveredDurationMs: MIN,
    openPrice: "100", highPrice: "101", lowPrice: "99", closePrice: "100.5",
    baseQuantity: "2", quoteTurnover: "123456789012345678901234567890.123456789012345678", tradeCount: 3,
    takerBuyQuoteTurnover: "123456789012345678901234567890.123456789012345678", takerSellQuoteTurnover: "0",
    rpiClassificationStatus: "not_reported", rpiQuoteTurnover: null, nonRpiQuoteTurnover: null, rpiUnclassifiedQuoteTurnover: null,
    blockTradeClassificationStatus: "not_reported", blockTradeQuoteTurnover: null, nonBlockTradeQuoteTurnover: null, blockTradeUnclassifiedQuoteTurnover: null,
    firstSourceEventTimeMs: W0 + 1, lastSourceEventTimeMs: W0 + 59_000, firstSourceEventId: "1", lastSourceEventId: "3",
    lastReceivedAtMs: W0 + 59_100, adapterVersions: ["binance-aggtrade-v2"], aggregationVersion: "vie-agg-1m-v1", qualityReasons: [],
    ...overrides
  };
  return {
    commitId: mappingId + ":" + aggregate.windowStartMs,
    mappingId,
    aggregate,
    checkpoint: {
      finalizedThroughMs: aggregate.windowEndMs, lastSourceEventId: aggregate.lastSourceEventId ?? "3", lastEventTimeMs: aggregate.lastSourceEventTimeMs,
      streamName: "binance_spot:BTCUSDT", endpointGroup: "binance_spot", recoveryState: "healthy", lastReceivedAtMs: aggregate.lastReceivedAtMs,
      ...checkpointOverrides
    },
    gaps: []
  };
}

async function checkpointRow(mappingId) {
  const result = await db.query("SELECT last_finalized_window_end, last_source_event_id, commit_count FROM vie.ingestion_checkpoints WHERE mapping_id = $1", [mappingId]);
  return result.rows[0];
}

test("aggregate sink: exact numerics, idempotent replay, conflict, upgrade, checkpoint safety and rollback", async () => {
  await freshSchema();
  const registry = new RegistryRepository(db);
  const mapping = await activeSpotMapping(registry);
  const sink = new PostgresAggregateSink(db);

  assert.equal(await sink.commitWindow(commitFor(mapping.mappingId)), "inserted");
  const stored = await db.query("SELECT quote_turnover::text AS q, coverage_state, quality_status, event_coverage_ratio::text AS r FROM vie.market_aggregates_1m WHERE mapping_id = $1", [mapping.mappingId]);
  assert.deepEqual(stored.rows[0], { q: "123456789012345678901234567890.123456789012345678", coverage_state: "complete", quality_status: "valid", r: "1" });
  assert.equal((await checkpointRow(mapping.mappingId)).commit_count, "1");

  assert.equal(await sink.commitWindow(commitFor(mapping.mappingId)), "identical_replay");
  assert.equal(await sink.commitWindow(commitFor(mapping.mappingId, { quoteTurnover: "123456789012345678901234567890.1234567890123456780" })), "identical_replay", "NUMERIC equality, not text");
  assert.equal((await checkpointRow(mapping.mappingId)).commit_count, "1", "replay does not move the checkpoint");

  await assert.rejects(() => sink.commitWindow(commitFor(mapping.mappingId, { tradeCount: 4 })), AggregateConflictError);

  // Rollback: an invalid gap record aborts the whole commit, including the aggregate and checkpoint.
  const bad = commitFor(mapping.mappingId, { windowStartMs: W0 + MIN, windowEndMs: W0 + 2 * MIN });
  bad.gaps = [{ mappingId: mapping.mappingId, gapStartMs: W0, gapEndMs: W0 + 1, cause: "  ", recoveryStatus: "recovered", detail: {} }];
  await assert.rejects(() => sink.commitWindow(bad), /check constraint/);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.market_aggregates_1m")).rows[0].n, 1);
  assert.equal((await checkpointRow(mapping.mappingId)).last_finalized_window_end.getTime(), W0 + MIN);

  // Incomplete row upgraded by a later complete reconstruction.
  const incomplete = commitFor(mapping.mappingId, { windowStartMs: W0 + MIN, windowEndMs: W0 + 2 * MIN, coverageState: "sequence_gap", coveredDurationMs: 30_000, tradeCount: 1, qualityReasons: ["continuity_gap"] });
  incomplete.gaps = [{ mappingId: mapping.mappingId, gapStartMs: W0 + MIN, gapEndMs: W0 + MIN + 30_000, cause: "aggregate_id_discontinuity", recoveryStatus: "unrecoverable", detail: { pages: 0 } }];
  assert.equal(await sink.commitWindow(incomplete), "inserted");
  assert.equal(await sink.commitWindow(incomplete), "identical_replay");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.ingestion_gaps")).rows[0].n, 1, "gap records are idempotent");
  assert.equal(await sink.commitWindow(commitFor(mapping.mappingId, { windowStartMs: W0 + MIN, windowEndMs: W0 + 2 * MIN })), "upgraded");

  // A new window behind the checkpoint is refused.
  await assert.rejects(() => sink.commitWindow(commitFor(mapping.mappingId, { windowStartMs: W0 - MIN, windowEndMs: W0 })), CheckpointRegressionError);

  // Unavailable rows hold NULL measurements; zero is rejected by the schema.
  const unavailable = commitFor(mapping.mappingId, {
    windowStartMs: W0 + 2 * MIN, windowEndMs: W0 + 3 * MIN, coverageState: "unavailable", coveredDurationMs: 0,
    openPrice: null, highPrice: null, lowPrice: null, closePrice: null, baseQuantity: null, quoteTurnover: null, tradeCount: null,
    takerBuyQuoteTurnover: null, takerSellQuoteTurnover: null, firstSourceEventTimeMs: null, lastSourceEventTimeMs: null,
    firstSourceEventId: null, lastSourceEventId: null, lastReceivedAtMs: null, adapterVersions: [], qualityReasons: ["feed_not_connected"]
  }, { lastSourceEventId: "3" });
  assert.equal(await sink.commitWindow(unavailable), "inserted");
  await assert.rejects(() => db.query(
    "UPDATE vie.market_aggregates_1m SET trade_count = 0, quote_turnover = 0 WHERE mapping_id = $1 AND window_start = $2",
    [mapping.mappingId, new Date(W0 + 2 * MIN)]
  ), /check constraint/, "an unavailable window can never become a zero-volume window");

  // Late event downgrades a complete row.
  await sink.markLateEvent({ mappingId: mapping.mappingId, windowStartMs: W0, sourceEventId: "late", observedAtMs: Date.now() });
  const late = await db.query("SELECT coverage_state, quality_status, late_event_count, quality_reasons FROM vie.market_aggregates_1m WHERE mapping_id = $1 AND window_start = $2", [mapping.mappingId, new Date(W0)]);
  assert.deepEqual(late.rows[0], { coverage_state: "incomplete", quality_status: "degraded", late_event_count: 1, quality_reasons: ["late_event_after_finalization"] });
  assert.equal((await checkpointRow(mapping.mappingId)).last_finalized_window_end.getTime(), W0 + 3 * MIN);
});

test("migration 011: aggressor breakdown persists exactly, replays idempotently, legacy rows are not conflicts, and the database enforces reconciliation", async () => {
  await freshSchema();
  const registry = new RegistryRepository(db);
  const mapping = await activeSpotMapping(registry);
  const sink = new PostgresAggregateSink(db);
  const partial = {
    quoteTurnover: "350.75", tradeCount: 3, takerBuyQuoteTurnover: null, takerSellQuoteTurnover: null, coverageState: "degraded", qualityReasons: ["aggressor_partially_unknown"],
    aggressorClassificationStatus: "partial", aggressorBuyQuoteTurnover: "200", aggressorSellQuoteTurnover: "101", aggressorUnknownQuoteTurnover: "49.75",
    aggressorBuyTradeCount: 1, aggressorSellTradeCount: 1, aggressorUnknownTradeCount: 1, duplicateEventCount: 2
  };
  assert.equal(await sink.commitWindow(commitFor(mapping.mappingId, partial)), "inserted");
  const row = (await db.query(`SELECT aggressor_classification_status s, aggressor_buy_quote_turnover::text b, aggressor_sell_quote_turnover::text se,
    aggressor_unknown_quote_turnover::text u, duplicate_event_count d, taker_buy_quote_turnover tb FROM vie.market_aggregates_1m`)).rows[0];
  assert.deepEqual(row, { s: "partial", b: "200", se: "101", u: "49.75", d: 2, tb: null });
  assert.equal(await sink.commitWindow(commitFor(mapping.mappingId, { ...partial, duplicateEventCount: 7 })), "identical_replay", "duplicate count is a capture statistic, not identity");
  await assert.rejects(() => sink.commitWindow(commitFor(mapping.mappingId, { ...partial, aggressorUnknownQuoteTurnover: "49.7", aggressorBuyQuoteTurnover: "200.05" })), AggregateConflictError);
  // Database reconciliation: buy + sell + unknown must equal quote turnover; known sides are never silently allocated.
  await assert.rejects(() => db.query("UPDATE vie.market_aggregates_1m SET aggressor_unknown_quote_turnover = 0"), /check constraint/);
  await assert.rejects(() => db.query("UPDATE vie.market_aggregates_1m SET aggressor_classification_status = 'complete'"), /check constraint/);
  // A row written before 011 (status NULL) replays without conflict.
  const legacy = commitFor(mapping.mappingId, { windowStartMs: W0 + MIN, windowEndMs: W0 + 2 * MIN });
  assert.equal(await sink.commitWindow(legacy), "inserted");
  assert.equal((await db.query("SELECT aggressor_classification_status s FROM vie.market_aggregates_1m WHERE window_start = $1", [new Date(W0 + MIN)])).rows[0].s, null);
  assert.equal(await sink.commitWindow(commitFor(mapping.mappingId, { windowStartMs: W0 + MIN, windowEndMs: W0 + 2 * MIN,
    aggressorClassificationStatus: "complete", aggressorBuyQuoteTurnover: legacy.aggregate.takerBuyQuoteTurnover, aggressorSellQuoteTurnover: "0", aggressorUnknownQuoteTurnover: "0",
    aggressorBuyTradeCount: 3, aggressorSellTradeCount: 0, aggressorUnknownTradeCount: 0, duplicateEventCount: 0 })), "identical_replay");
});

test("aggregates cannot be written for a mapping that never passed approval", async () => {
  await freshSchema();
  const registry = new RegistryRepository(db);
  const discovered = await registry.discover({ candidate: spotCandidate(), sourceEndpoint: "fixture", fetchedAtMs: Date.now(), mappingVersion: "binance-spot-btcusdt-v1", actor: "test" });
  await assert.rejects(() => new PostgresAggregateSink(db).commitWindow(commitFor(discovered.mappingId)), /requires an approved mapping/);
});

test("worker restart resumes from the durable checkpoint without double counting", async () => {
  await freshSchema();
  const registry = new RegistryRepository(db);
  const mapping = await activeSpotMapping(registry, { now: Date.now() });
  const trades = [];
  for (let a = 1; a <= 50; a += 1) trades.push({ a, T: W0 + a * 5_000, p: String(100 + (a % 5)) + ".25", q: "0.125", m: a % 2 === 0 });
  const restRows = fromId => parseBinanceRestAggregateTrades(trades.filter(t => BigInt(t.a) >= fromId).map(binanceRestRow), {
    identity: { ...mapping, venueInstrumentId: "BTCUSDT", sourceQuantityUnit: "base_asset", contractSizeInBaseAsset: null, settlementAsset: null,
      canonicalInstrumentId: "BTC/USDT", baseAsset: "BTC", quoteAsset: "USDT", venue: "binance", productType: "spot", mappingVersion: mapping.mappingVersion },
    receivedAtMs: W0, requestedSymbol: "BTCUSDT"
  });

  async function runWorker(clockStart, feed, extraAdvance) {
    const [spec] = await registry.loadActiveMappings();
    const clock = new FakeClock(clockStart);
    const sockets = new FakeSocketFactory();
    const runtime = new IngestionRuntime({
      mappings: [spec], endpoints: DEFAULT_STREAM_ENDPOINTS, socketFactory: sockets.factory,
      history: { getBinanceAggregateTradesFromId: async (_id, fromId) => restRows(fromId), getBybitRecentTrades: async () => [] },
      sink: new PostgresAggregateSink(db), clock, health: new HealthRegistry(clock.now()), logger: silent,
      pipelineConfig: { binanceRecoveryRetryDelayMs: 0 }, onFatal: () => {}, random: () => 0.5
    });
    runtime.start();
    await flushMicrotasks(20);
    await runtime.pipeline(spec.mappingId).settleRecovery();
    sockets.last.handlers.onOpen();
    for (const trade of feed) sockets.last.handlers.onMessage(binanceCombined(binanceAggTrade(trade)));
    await runtime.pipeline(spec.mappingId).settleRecovery();
    clock.advance(extraAdvance);
    await runtime.drainQueue();
    await runtime.stop();
    return spec;
  }

  // Run 1: trades up to a=26 (W0+130 s), then the worker "crashes".
  await runWorker(W0, trades.filter(t => t.a <= 26), 2 * MIN + 10_000);
  const firstCheckpoint = await checkpointRow(mapping.mappingId);
  assert.equal(firstCheckpoint.last_finalized_window_end.getTime(), W0 + 2 * MIN);

  // Run 2 restarts 30 s later: REST catch-up from the checkpoint + overlapping live feed.
  const spec2 = await runWorker(W0 + 2 * MIN + 40_000, trades.filter(t => t.a >= 30), 3 * MIN);
  assert.equal(spec2.checkpoint.finalizedThroughMs, W0 + 2 * MIN);

  // Reference: the same trades aggregated without interruption.
  const reference = new MemorySink();
  {
    const clock = new FakeClock(W0);
    const sockets = new FakeSocketFactory();
    const runtime = new IngestionRuntime({
      mappings: [{ ...spec2, checkpoint: null }], endpoints: DEFAULT_STREAM_ENDPOINTS, socketFactory: sockets.factory,
      history: { getBinanceAggregateTradesFromId: async () => [], getBybitRecentTrades: async () => [] },
      sink: reference, clock, health: new HealthRegistry(clock.now()), logger: silent, onFatal: () => {}, random: () => 0.5
    });
    runtime.start();
    sockets.last.handlers.onOpen();
    for (const trade of trades) sockets.last.handlers.onMessage(binanceCombined(binanceAggTrade(trade)));
    clock.advance(5 * MIN);
    await runtime.drainQueue();
    await runtime.stop();
  }

  const rows = await db.query(
    `SELECT window_start, coverage_state, trade_count, quote_turnover::text AS quote, base_quantity::text AS base,
            open_price::text AS open, close_price::text AS close, taker_buy_quote_turnover::text AS buy
     FROM vie.market_aggregates_1m WHERE mapping_id = $1 ORDER BY window_start`, [mapping.mappingId]);
  const starts = rows.rows.map(row => row.window_start.getTime());
  assert.equal(new Set(starts).size, starts.length, "exactly one row per window");
  for (const windowStart of [W0 + MIN, W0 + 2 * MIN, W0 + 3 * MIN]) {
    const row = rows.rows.find(r => r.window_start.getTime() === windowStart);
    const ref = reference.commits.find(c => c.aggregate.windowStartMs === windowStart).aggregate;
    assert.equal(row.coverage_state, "complete", "window " + windowStart);
    assert.equal(row.trade_count, String(ref.tradeCount));
    assert.equal(row.quote, ref.quoteTurnover);
    assert.equal(row.base, ref.baseQuantity);
    assert.equal(row.open, ref.openPrice);
    assert.equal(row.close, ref.closePrice);
    assert.equal(row.buy, ref.takerBuyQuoteTurnover);
  }
  const gaps = await db.query("SELECT cause, recovery_status FROM vie.ingestion_gaps WHERE mapping_id = $1", [mapping.mappingId]);
  assert.deepEqual(gaps.rows, [{ cause: "restart_catch_up", recovery_status: "recovered" }]);
});

test("database unavailability is surfaced and never reported as persisted", async () => {
  const broken = new Database({ connectionString: "postgres://vie:x@127.0.0.1:1/vie", sslMode: "disable", connectionTimeoutMs: 500 });
  await assert.rejects(() => broken.ping(), DatabaseUnavailableError);
  const sink = new PostgresAggregateSink(broken);
  await assert.rejects(() => sink.commitWindow(commitFor("00000000-0000-0000-0000-000000000000")), DatabaseUnavailableError);

  const clock = new FakeClock(W0);
  const health = new HealthRegistry(clock.now());
  health.databaseConfigured = true;
  const sockets = new FakeSocketFactory();
  const runtime = new IngestionRuntime({
    mappings: [{ mappingId: "00000000-0000-0000-0000-000000000000", identity: { venue: "binance", productType: "spot", venueInstrumentId: "BTCUSDT", canonicalInstrumentId: "BTC/USDT", baseAsset: "BTC", quoteAsset: "USDT", settlementAsset: null, sourceQuantityUnit: "base_asset", contractSizeInBaseAsset: null, mappingVersion: "binance-spot-btcusdt-v1" }, streamKind: "binance_spot", checkpoint: null }],
    endpoints: DEFAULT_STREAM_ENDPOINTS, socketFactory: sockets.factory,
    history: { getBinanceAggregateTradesFromId: async () => [], getBybitRecentTrades: async () => [] },
    sink, clock, health, logger: silent, pipelineConfig: { finalizeGraceMs: 1_000 }, onFatal: () => {}, random: () => 0.5
  });
  runtime.start();
  sockets.last.handlers.onOpen();
  clock.advance(2 * MIN);
  await runtime.drainQueue();
  const snapshot = health.snapshot(clock.now());
  assert.equal(snapshot.database.status, "unavailable");
  assert.equal(snapshot.status, "failing");
  assert.ok(snapshot.ingestion.persistenceFailures >= 1);
  assert.equal(snapshot.mappings[0].persistedThroughMs, null);
  assert.ok(snapshot.ingestion.persistenceBacklog >= 1);
  await runtime.stop(100);
  await broken.close();
});

test("only one worker can hold the ingestion lease; it is released on stop", {
  skip: process.env.VIE_TEST_DATABASE_KIND === "pglite" &&
    process.env.VIE_TEST_PGLITE_ADVISORY_LOCKS !== "supported"
    ? "PGlite does not isolate session advisory locks across independent pg clients; native PostgreSQL integration validates this lease contract."
    : false
}, async () => {
  const other = new Database({ connectionString: url, sslMode: "disable", maxConnections: 2 });
  const first = new IngestionLease(db);
  const second = new IngestionLease(other);
  const lost = [];
  assert.equal(await first.tryAcquire(reason => lost.push(reason)), true);
  assert.equal(await second.tryAcquire(() => {}), false, "a second process stays in standby");
  assert.equal(await first.verify(), true);
  await first.release();
  assert.equal(await second.tryAcquire(() => {}), true, "lease is available after release");
  await second.release();
  await other.close();
  assert.deepEqual(lost, []);
});
