/**
 * TEST-ONLY benchmark policy, execution profile and margin tiers. Labelled
 * test fixtures: none of these values is an owner decision, and the policy
 * has purpose "test_only" / status "test_fixture", so it can never run in
 * official mode or be published.
 */
import { CANONICAL_BENCHMARK_POLICY_DRAFT } from "../../packages/performance/dist/index.js";

export const TEST_EXECUTION = {
  schemaVersion: "vie-execution-profile-v1",
  version: "test-exec-v1",
  source: "assumption",
  label: "TEST FIXTURE execution profile (not a venue fee schedule)",
  feeSchedule: [
    { venue: "binance", productType: "spot", makerBps: "8", takerBps: "10", reference: "test-fixture", effectiveFromMs: 0 },
    { venue: "binance", productType: "linear_perpetual", makerBps: "2", takerBps: "5", reference: "test-fixture", effectiveFromMs: 0 },
    { venue: "bybit", productType: "spot", makerBps: "8", takerBps: "10", reference: "test-fixture", effectiveFromMs: 0 }
  ],
  liquidityRole: "taker",
  halfSpreadBps: "1",
  slippageBpsPerSide: "2",
  marketImpact: { model: "not_modelled_no_depth_data" },
  latencyMs: 60_000,
  fillModel: "next-open-v1",
  partialFill: { model: "none_full_fill_assumed" },
  approximate: true
};

export function testPolicy(overrides = {}) {
  return {
    ...CANONICAL_BENCHMARK_POLICY_DRAFT,
    policyId: "test-benchmark",
    version: "t1",
    status: "test_fixture",
    purpose: "test_only",
    description: "TEST FIXTURE policy for automated tests only",
    currency: "USDT",
    startingCapital: "100000",
    sizing: { method: "fixed_fractional_risk", riskFraction: "0.01" },
    quantityScale: 6,
    maxConcurrentPositions: 3,
    maxGrossExposureFraction: "2",
    maxNetExposureFraction: "2",
    maxRiskFractionPerPosition: "0.02",
    exposureLimits: [],
    compounding: "non_compounding",
    execution: TEST_EXECUTION,
    effectiveFromMs: 0,
    ...overrides
  };
}

export function testMarginTable(overrides = {}) {
  return {
    version: "test-tiers-v1",
    venue: "binance",
    productType: "linear_perpetual",
    symbol: "BTCUSDT",
    settlementAsset: "USDT",
    sourceKind: "test_fixture",
    source: "TEST FIXTURE tiers (not exchange data)",
    effectiveFromMs: 0,
    fetchedAtMs: 0,
    liquidationModel: "isolated_linear_long_v1",
    priceBasis: "candle_close_as_mark_approximation",
    tiers: [
      { notionalFloor: "0", notionalCap: "50000000", maxLeverage: "20", maintenanceMarginRate: "0.004", maintenanceAmount: "0" },
      { notionalFloor: "50000000", notionalCap: null, maxLeverage: "5", maintenanceMarginRate: "0.05", maintenanceAmount: "199800" }
    ],
    ...overrides
  };
}

import { replaySignalLifecycle, seriesKeyString } from "../../packages/domain/dist/index.js";
import { buildSimulatedTrade } from "../../packages/research/dist/index.js";

export const D = 86_400_000;
export const BASE = Date.UTC(2026, 0, 5); // a Monday

/** Flat daily candles for one series: close/open from price(i), volume configurable. */
export function flatCandles(seriesKey, { days = 60, start = BASE, price = () => "100", volume = () => "1000" } = {}) {
  const out = [];
  for (let i = 0; i < days; i += 1) {
    const p = String(price(i));
    const prev = i === 0 ? p : String(price(i - 1));
    const hi = String(Math.max(Number(p), Number(prev)) + 1);
    const lo = String(Math.min(Number(p), Number(prev)) - 1);
    out.push({ series: seriesKey, openTimeMs: start + i * D, closeTimeMs: start + (i + 1) * D, open: prev, high: hi, low: lo, close: p,
      baseVolume: String(volume(i)), quoteVolume: "0", tradeCount: 1, isFinal: true, source: "fixture" });
  }
  return out;
}

/**
 * Hand-built signal lifecycle (gross per-signal view, costs null) for one
 * candidate. exits: [{ day, ref, qty, kind: "partial" | "rule" | "stop" }].
 */
export function makeSignal({ id, symbol = "BTCUSDT", productType = "spot", venue = "binance", entryDay = 1, entryRef = "100", stop = "90", exits = [], expire = false, issuedOffsetMs = 60_000 }) {
  const entryAt = BASE + entryDay * D + 60_000;
  const issuance = {
    signalId: id, strategyId: "VIE-S05", strategyVersion: "s05-v1", configHash: "a".repeat(64), venue, productType, symbol, timeframe: "1d",
    direction: "long", issuedAtMs: entryAt - issuedOffsetMs, sourceCandleOpenTimeMs: BASE + (entryDay - 1) * D, entryReferencePrice: entryRef,
    initialStopPrice: stop, quantity: "1", entryDeadlineMs: entryAt, dataSnapshotRef: "fixture"
  };
  const events = [];
  let seq = 1;
  if (expire) {
    events.push({ type: "expired", eventId: id + ":exp", sequence: seq++, occurredAtMs: entryAt, sourceCandleOpenTimeMs: null, reason: "entry_candle_unavailable_data_gap" });
    return { issuance, events };
  }
  events.push({ type: "entry_filled", eventId: id + ":entry", sequence: seq++, occurredAtMs: entryAt, sourceCandleOpenTimeMs: BASE + entryDay * D, referencePrice: entryRef, fillPrice: entryRef });
  let remaining = 1;
  for (const exit of exits) {
    const at = BASE + exit.day * D + 60_000;
    if (exit.kind === "partial") {
      remaining -= Number(exit.qty);
      events.push({ type: "partial_exit", eventId: id + ":p" + exit.day, sequence: seq++, occurredAtMs: at, sourceCandleOpenTimeMs: BASE + (exit.day - 1) * D, quantity: exit.qty, remainingQuantity: String(remaining), referencePrice: exit.ref, fillPrice: exit.ref, reason: "fixture_partial" });
    } else if (exit.kind === "rule") {
      events.push({ type: "rule_exit", eventId: id + ":r", sequence: seq++, occurredAtMs: at, sourceCandleOpenTimeMs: BASE + (exit.day - 1) * D, reason: "ensemble_exit", referencePrice: exit.ref, fillPrice: exit.ref, quantity: String(remaining) });
    } else {
      // A stop fill below the stop is a gap: record the gapped open as the execution reference.
      const gap = Number(exit.ref) < Number(stop) ? { referencePrice: exit.ref } : {};
      events.push({ type: "stop_hit", eventId: id + ":s", sequence: seq++, occurredAtMs: at, sourceCandleOpenTimeMs: BASE + exit.day * D, stopKind: "initial", stopPrice: stop, fillPrice: exit.ref, quantity: String(remaining), ...gap });
    }
  }
  return { issuance, events };
}

export function seriesFor(symbol = "BTCUSDT", productType = "spot", venue = "binance") {
  return { venue, productType, symbol, timeframe: "1d" };
}

export function candidateFrom(signal, { cutoffMs, candles, dataClass = "synthetic", recordClass = "forward_shadow", funding = null }) {
  const s = seriesFor(signal.issuance.symbol, signal.issuance.productType, signal.issuance.venue);
  const view = replaySignalLifecycle(signal.issuance, signal.events.filter(e => e.occurredAtMs <= cutoffMs));
  const fundingSource = funding ?? (signal.issuance.productType === "spot" ? { status: "not_applicable" } : { status: "unavailable", reason: "fixture" });
  const trade = buildSimulatedTrade({ runId: "fixture", view, costs: null, funding: fundingSource, fillModelVersion: "next-open-v1", candles, cutoffMs });
  return { signalId: signal.issuance.signalId, seriesKey: seriesKeyString(s), recordClass, dataClass, trade };
}

/** Portfolio input from hand-built signals sharing flat candles per series. */
export function portfolioInput(signals, { policy = testPolicy(), mode = "test", cutoffMs = BASE + 40 * D, price = () => "100", volume = () => "1000", marginTables = [], funding = new Map(), runKey = "t" } = {}) {
  const candlesBySeries = new Map();
  for (const sig of signals) {
    const key = seriesKeyString(seriesFor(sig.issuance.symbol, sig.issuance.productType, sig.issuance.venue));
    if (!candlesBySeries.has(key)) candlesBySeries.set(key, flatCandles(seriesFor(sig.issuance.symbol, sig.issuance.productType, sig.issuance.venue), { price, volume }));
  }
  const candidates = signals.map(sig => {
    const key = seriesKeyString(seriesFor(sig.issuance.symbol, sig.issuance.productType, sig.issuance.venue));
    return candidateFrom(sig, { cutoffMs, candles: candlesBySeries.get(key), funding: funding.get(key) ?? null });
  });
  return { runKey, policy, mode, candidates, candlesBySeries, marginTables, fundingBySeries: funding, cutoffMs };
}
