// VIE-006 feature registry and single-series features: formulas, exact decimals, availability states, provenance, leakage and replay.
import assert from "node:assert/strict";
import test from "node:test";

import { decAdd, decCmp, decSub } from "../../packages/domain/dist/index.js";
import { computeBaselineV2, hashObject, proposedBaselinePolicy } from "../../packages/research/dist/index.js";
import {
  FEATURE_DEFINITIONS, FEATURE_TIMEFRAMES, TRADE_FEATURE_TIMEFRAMES, assertTradeFeatureTimeframe, isTradeFeatureTimeframe, SeriesFeatureEngine, barsFromAggregates, barsFromCandles, featureDefinitionHash, featureRegistryHash, getFeature, tradeDerivedBaselinePolicy,
  validateRegistry, visibleUpTo
} from "../../packages/features/dist/index.js";
import { DAY, EVAL, HOUR, MIN, T0, baselineFor, identity, minute, sparseSeries } from "./helpers.mjs";

const at = EVAL + 10 * HOUR;

test("feature timeframe catalogue includes every permitted trade interval and keeps 4h outside the trade subset", () => {
  assert.deepEqual(TRADE_FEATURE_TIMEFRAMES, ["5m", "10m", "15m", "30m", "45m", "1h"]);
  assert.equal(isTradeFeatureTimeframe("1m"), false);
  assert.throws(() => assertTradeFeatureTimeframe("1m"), /restricted to 5m/u);
  for (const timeframe of TRADE_FEATURE_TIMEFRAMES) assert.ok(FEATURE_TIMEFRAMES.includes(timeframe));
  assert.ok(FEATURE_TIMEFRAMES.includes("4h"), "4h remains available to non-trading VIE market-intelligence features");
  assert.ok(!TRADE_FEATURE_TIMEFRAMES.includes("4h"), "4h must never be used as a trade feature timeframe");
  for (const timeframe of TRADE_FEATURE_TIMEFRAMES) {
    assert.equal(isTradeFeatureTimeframe(timeframe), true);
    assert.equal(assertTradeFeatureTimeframe(timeframe), timeframe);
  }
  for (const timeframe of ["4h", "1d", "1w"]) {
    assert.equal(isTradeFeatureTimeframe(timeframe), false);
    assert.throws(() => assertTradeFeatureTimeframe(timeframe), /restricted to/u);
  }
});

test("registry: unique, provisional, versioned, hashed; key order does not change identity; a parameter change does", () => {
  validateRegistry();
  assert.equal(FEATURE_DEFINITIONS.length, 17);
  assert.ok(FEATURE_DEFINITIONS.every(d => d.parameterStatus === "provisional" && !d.timeframes.includes("1d")));
  const d = getFeature("vie.volume_delta");
  const reordered = Object.fromEntries(Object.entries(d).reverse());
  assert.equal(featureDefinitionHash(reordered), featureDefinitionHash(d));
  assert.notEqual(featureDefinitionHash({ ...d, parameters: { ...d.parameters, dominanceRatio: "0.25" } }), featureDefinitionHash(d));
  assert.notEqual(featureDefinitionHash({ ...d, version: "2" }), featureDefinitionHash(d));
  assert.match(featureRegistryHash(), /^[0-9a-f]{64}$/);
  for (const def of FEATURE_DEFINITIONS) {
    for (const k of ["formula", "window", "warmup", "missingData", "zeroDenominator", "provenance", "interpretation"]) assert.ok(def[k].length > 0, def.featureId + "." + k);
    assert.ok(def.tests.length > 0);
  }
});

test("roll-up: a 15m bar sums its minutes exactly; a missing minute makes the whole bar incomplete with no partial sum; stale/gap/unverified dominate", () => {
  const start = EVAL;
  const mins = Array.from({ length: 15 }, (_, k) => minute(start + k * MIN, { buy: "100.10", sell: "200.20", trades: 3, open: String(100 + k), close: String(101 + k) }));
  const s = barsFromAggregates(identity(), mins, "15m", { fromMs: start, toMs: start + 15 * MIN });
  const b = s.bars.get(start);
  assert.equal(b.state, "complete");
  assert.equal(b.quoteTurnover, "4504.5");
  assert.equal(b.flow.positive, "1501.5");
  assert.equal(b.tradeCount, 45);
  assert.deepEqual([b.open, b.close, b.high, b.low], ["100", "115", "115", "100"]);
  const missing = barsFromAggregates(identity(), mins.slice(1), "15m", { fromMs: start, toMs: start + 15 * MIN }).bars.get(start);
  assert.deepEqual([missing.state, missing.quoteTurnover, missing.tradeCount], ["incomplete", null, null]);
  assert.ok(missing.reasons.includes("missing_minutes:1"));
  for (const [state, expected] of [["stale", "stale"], ["sequence_gap", "sequence_gap"], ["unverified_mapping", "unverified_mapping"], ["unavailable", "incomplete"]]) {
    const m = [...mins];
    m[7] = minute(start + 7 * MIN, { state, reasons: ["x"] });
    assert.equal(barsFromAggregates(identity(), m, "15m", { fromMs: start, toMs: start + 15 * MIN }).bars.get(start).state, expected);
  }
  assert.throws(() => barsFromAggregates(identity(), [minute(start, {}, identity({ venue: "bybit" }))], "15m", { fromMs: start, toMs: start + 15 * MIN }), /never pooled/);
  assert.throws(() => barsFromAggregates(identity(), [minute(start, {}, identity({ productType: "linear_perpetual" }))], "15m", { fromMs: start, toMs: start + 15 * MIN }), /never pooled/);
});

test("roll-up: partial aggressor minutes keep volume complete and flow partial; pre-011 rows report flow as not_reported (never zero)", () => {
  const start = EVAL;
  const mins = Array.from({ length: 5 }, (_, k) => minute(start + k * MIN, k === 2 ? { unknown: "50" } : {}));
  const b = barsFromAggregates(identity(), mins, "5m", { fromMs: start, toMs: start + 5 * MIN }).bars.get(start);
  assert.equal(b.state, "complete", "aggressor-only degradation does not degrade volume");
  assert.deepEqual([b.flow.status, b.flow.positive, b.flow.negative, b.flow.unknown], ["partial", "2500", "2500", "50"]);
  const legacy = barsFromAggregates(identity(), mins.map((m, k) => (k === 1 ? minute(start + MIN, { legacy: true }) : m)), "5m", { fromMs: start, toMs: start + 5 * MIN }).bars.get(start);
  assert.deepEqual([legacy.flow.status, legacy.flow.positive], ["not_reported", null]);
});

test("[rvol] equals the VIE-001 engine exactly, carries policy/observation hashes, and never substitutes provenance or measure", () => {
  const mins = [...baselineFor(at, { buy: "400", sell: "600" }), minute(at, { buy: "1500", sell: "1500" })];
  const e = new SeriesFeatureEngine(sparseSeries(mins));
  const o = e.rvol(at);
  assert.equal(o.availability, "available");
  assert.equal(o.values.rvol, "3");
  assert.equal(o.values.activityState, "high");
  const policy = tradeDerivedBaselinePolicy();
  const direct = computeBaselineV2({ series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1m" },
    observations: new Map(mins.map(m => [m.windowStartMs, { series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1m" }, openTimeMs: m.windowStartMs, closeTimeMs: m.windowStartMs + MIN, measure: "quote_turnover", provenance: "trade_derived", value: m.quoteTurnover, final: true, flags: [] }])),
    historyStartMs: T0, observationOpenTimeMs: at, evaluatedAtMs: at + MIN, policy });
  assert.equal(o.baseline.observationHash, direct.observationHash, "the feature reuses the VIE-001 calculation, not a second baseline");
  assert.equal(o.baseline.policyVersion, proposedBaselinePolicy().version + "-trade-derived");
  assert.equal(o.baseline.provisional, true);
  assert.throws(() => new SeriesFeatureEngine(sparseSeries(mins), proposedBaselinePolicy()), /never substituted/);
});

test("[rvol] typed unavailability: insufficient history, zero baseline, missing/stale/incomplete current window, unreported quote turnover (base present)", () => {
  const few = new SeriesFeatureEngine(sparseSeries([...baselineFor(at).slice(0, 4), minute(at)]));
  assert.equal(few.rvol(at).availability, "insufficient_history");
  assert.equal(few.rvol(at).values.rvol, null);
  const zero = new SeriesFeatureEngine(sparseSeries([...baselineFor(at, { buy: "0", sell: "0", trades: 0 }), minute(at)]));
  assert.equal(zero.rvol(at).availability, "zero_denominator");
  assert.equal(new SeriesFeatureEngine(sparseSeries(baselineFor(at))).rvol(at).availability, "missing_input");
  assert.equal(new SeriesFeatureEngine(sparseSeries([...baselineFor(at), minute(at, { state: "stale", reasons: ["feed_stale"] })])).rvol(at).availability, "stale_input");
  const noQuote = minute(at, {});
  const unreported = new SeriesFeatureEngine(sparseSeries([...baselineFor(at), { ...noQuote, quoteTurnover: null, aggressorClassificationStatus: "not_reported", aggressorBuyQuoteTurnover: null, aggressorSellQuoteTurnover: null, aggressorUnknownQuoteTurnover: null, aggressorBuyTradeCount: null, aggressorSellTradeCount: null, aggressorUnknownTradeCount: null }]));
  assert.equal(unreported.rvol(at).availability, "not_reported", "base volume is never used instead of quote turnover");
});

test("[volume_dynamics] single-window spike vs sustained expansion; missing window truncates a run and is never 'quiet'; decay after surge", () => {
  const base = { buy: "500", sell: "500" };
  const t = [0, 1, 2, 3, 4, 5].map(k => at + k * MIN);
  const mk = mult => ({ buy: String(500 * mult), sell: String(500 * mult) });
  const mins = t.flatMap(x => baselineFor(x, base));
  const spikeSeries = new SeriesFeatureEngine(sparseSeries([...mins, minute(t[0], mk(4)), minute(t[1], mk(1)), minute(t[2], mk(3)), minute(t[3], mk(3)), minute(t[4], mk(3)), minute(t[5], mk(1))]));
  assert.equal(spikeSeries.volumeDynamics(t[0]).values.expansionKind, "single_window_spike");
  assert.equal(spikeSeries.volumeDynamics(t[3]).values.expansionKind, "developing");
  assert.equal(spikeSeries.volumeDynamics(t[4]).values.expansionKind, "sustained");
  assert.equal(spikeSeries.volumeDynamics(t[4]).values.consecutiveExpansion, 3);
  assert.equal(spikeSeries.volumeDynamics(t[5]).values.decayAfterSurge, true);
  assert.equal(spikeSeries.volumeDynamics(t[1]).values.previousExpansionRun, 1);
  assert.equal(spikeSeries.volumeDynamics(t[1]).values.abruptChange, "down");
  // t[1] missing: the run at t[2] starts fresh and is marked truncated, the gap is not counted as quiet.
  const gap = new SeriesFeatureEngine(sparseSeries([...mins, minute(t[0], mk(3)), minute(t[2], mk(3))]));
  const g = gap.volumeDynamics(t[2]);
  assert.deepEqual([g.values.consecutiveExpansion, g.values.runTruncated, g.values.turnoverChange], [1, true, null]);
  assert.ok(g.reasons.includes("previous_window_unavailable"));
});

test("[volume_persistence] isolated, recurring, sustained and repeated failed bursts; insufficient continuity is incomplete", () => {
  const p = getFeature("vie.volume_persistence").parameters;
  const w = Number(p.persistenceWindow);
  const end = at + (w - 1) * MIN;
  const times = Array.from({ length: w }, (_, k) => at + k * MIN);
  const series = pattern => new SeriesFeatureEngine(sparseSeries(times.flatMap((x, k) => [...baselineFor(x), ...(pattern[k] === null ? [] : [minute(x, { buy: String(500 * pattern[k]), sell: String(500 * pattern[k]) })])])));
  const one = Array(w).fill(1);
  assert.equal(series(one.map((v, k) => (k === 3 ? 3 : v))).volumePersistence(end).values.pattern, "isolated");
  assert.equal(series(one.map((v, k) => (k >= w - 3 ? 3 : v))).volumePersistence(end).values.pattern, "sustained");
  assert.equal(series(one.map((v, k) => (k === 2 || k === 5 ? 3 : v))).volumePersistence(end).values.pattern, "repeated_failed_bursts");
  assert.equal(series(one.map((v, k) => (k === 2 || k === 3 || k === 4 || k === 7 || k === 8 || k === 9 ? 3 : v))).volumePersistence(end).values.pattern, "recurring");
  const holes = series(one.map((v, k) => (k < 4 ? null : v)));
  assert.equal(holes.volumePersistence(end).availability, "incomplete_input", "missing windows are not quiet activity");
});

test("[trade_activity] turnover-led vs trade-count-led changes are distinguished", () => {
  const prev = at - MIN;
  const e = new SeriesFeatureEngine(sparseSeries([minute(prev, { trades: 20 }), minute(at, { buy: "1500", sell: "1500", trades: 20 })]));
  assert.equal(e.tradeActivity(at).values.driver, "turnover_led");
  assert.equal(e.tradeActivity(at).values.avgTradeNotional, "150");
  const f = new SeriesFeatureEngine(sparseSeries([minute(prev, { trades: 20 }), minute(at, { trades: 60 })]));
  assert.equal(f.tradeActivity(at).values.driver, "trade_count_led");
});

test("[aggressor_flow][volume_delta] exact buy/sell/unknown, coverage, delta and ratio; unknown never allocated; suppression states", () => {
  const e = new SeriesFeatureEngine(sparseSeries([minute(at, { buy: "700.5", sell: "299.5", unknown: "0", trades: 40 })]));
  const f = e.aggressorFlow(at);
  assert.deepEqual([f.values.buyTurnover, f.values.sellTurnover, f.values.unknownTurnover, f.values.coverage, f.values.unknownShare], ["700.5", "299.5", "0", "1", "0"]);
  const d = e.volumeDelta(at);
  assert.deepEqual([d.availability, d.values.delta, d.values.deltaRatio, d.values.dominance], ["available", "401", "0.401", "buy_dominant"]);
  const partial = new SeriesFeatureEngine(sparseSeries([minute(at, { buy: "600", sell: "300", unknown: "100", trades: 40 })]));
  assert.equal(partial.aggressorFlow(at).values.unknownTurnover, "100");
  assert.equal(partial.aggressorFlow(at).values.buyTurnover, "600", "unknown is not added to either side");
  assert.equal(partial.volumeDelta(at).availability, "classification_insufficient");
  assert.equal(partial.volumeDelta(at).values.dominance, null, "no directional conclusion when coverage is inadequate");
  const few = new SeriesFeatureEngine(sparseSeries([minute(at, { trades: 5 })]));
  assert.equal(few.volumeDelta(at).availability, "insufficient_trades");
  const zero = new SeriesFeatureEngine(sparseSeries([minute(at, { buy: "0", sell: "0", trades: 0 })]));
  assert.equal(zero.volumeDelta(at).availability, "zero_denominator");
  assert.equal(zero.aggressorFlow(at).values.coverage, null);
  const legacy = new SeriesFeatureEngine(sparseSeries([minute(at, { legacy: true })]));
  assert.equal(legacy.volumeDelta(at).availability, "not_reported");
  const candle = barsFromCandles({ ...identity({ seriesKind: "candle", seriesRef: "c1" }) }, [{ series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" }, openTimeMs: EVAL, closeTimeMs: EVAL + HOUR, open: "1", high: "1", low: "1", close: "1", baseVolume: "1", quoteVolume: "1", tradeCount: 1, isFinal: true, source: "fixture" }], { fromMs: EVAL, toMs: EVAL + HOUR });
  assert.equal(new SeriesFeatureEngine(candle).volumeDelta(EVAL).availability, "invalid_provenance", "order flow is never reconstructed from candles");
});

test("[cvd] session CVD sums exactly, resets at 00:00 UTC, and is never carried through an ineligible window", () => {
  const day = EVAL;
  const ws = [0, 1, 2].map(k => day + k * MIN);
  const e = new SeriesFeatureEngine(sparseSeries([minute(day - MIN, { buy: "999", sell: "1" }), minute(ws[0], { buy: "600", sell: "400" }), minute(ws[1], { buy: "300", sell: "700" }), minute(ws[2], { buy: "0", sell: "0", trades: 0 })]));
  const c = e.cvdSession(ws[1]);
  assert.deepEqual([c.availability, c.values.cvd, c.values.windowsInScope, c.values.scopeStart], ["available", "-200", 2, new Date(day).toISOString()], "the 23:59 window before the reset is excluded");
  assert.equal(e.cvdSession(ws[2]).values.cvd, "-200", "a measured zero-turnover window does not break the session");
  const broken = new SeriesFeatureEngine(sparseSeries([minute(ws[0]), minute(ws[2])]));
  const b = broken.cvdSession(ws[2]);
  assert.equal(b.availability, "missing_input");
  assert.ok(b.reasons.some(r => r.startsWith("scope_broken_at:" + new Date(ws[1]).toISOString())));
  const lowCov = new SeriesFeatureEngine(sparseSeries([minute(ws[0]), minute(ws[1], { unknown: "500" }), minute(ws[2])]));
  assert.equal(lowCov.cvdSession(ws[2]).availability, "classification_insufficient");
});

test("[price_activity][flow_price] observed conditions only, with exact returns", () => {
  const up = { open: "100", close: "101" };
  const e = new SeriesFeatureEngine(sparseSeries([...baselineFor(at), minute(at, { ...up, buy: "100", sell: "100" })]));
  const pa = e.priceActivity(at);
  assert.equal(pa.values.priceReturn, "0.01");
  assert.deepEqual(pa.values.flags, ["rise_low_activity"]);
  const f = new SeriesFeatureEngine(sparseSeries([minute(at, { ...up, buy: "200", sell: "800", trades: 40 })]));
  assert.deepEqual(f.flowPrice(at).values.flags, ["price_up_sell_flow"]);
  const flat = new SeriesFeatureEngine(sparseSeries([minute(at, { buy: "900", sell: "100", trades: 40 })]));
  assert.deepEqual(flat.flowPrice(at).values.flags, ["buy_flow_limited_progress"]);
});

test("[rpi][block] classification states preserved: not_reported stays unavailable, partial keeps the unclassified part, block count not recorded", () => {
  const none = new SeriesFeatureEngine(sparseSeries([minute(at)]));
  assert.equal(none.rpiComposition(at).availability, "not_reported");
  const e = new SeriesFeatureEngine(sparseSeries([minute(at - MIN, { rpi: { status: "complete", rpi: "100", non: "900", unk: "0" } }), minute(at, { rpi: { status: "partial", rpi: "300", non: "600", unk: "100" }, block: { status: "complete", block: "50", non: "950", unk: "0" } })]));
  const r = e.rpiComposition(at);
  assert.deepEqual([r.values.status, r.values.rpiShare, r.values.unclassifiedShare, r.values.shift, r.values.unusualShift], ["partial", "0.3", "0.1", "0.2", false], "unusual shift needs complete classification");
  assert.equal(e.blockActivity(at).values.blockTradeCount, "not_recorded");
  assert.equal(e.blockActivity(at).values.blockShare, "0.05");
});

test("[data_quality] integrity is reported, never as a market measurement", () => {
  const e = new SeriesFeatureEngine(sparseSeries([minute(at, { unknown: "300", buy: "350", sell: "350" }), minute(at + MIN, { state: "sequence_gap", reasons: ["gap"] })]));
  assert.equal(e.dataQuality(at).values.integrityWarning, true);
  assert.equal(e.dataQuality(at).values.unknownAggressorShare, "0.3");
  assert.equal(e.dataQuality(at + MIN).values.state, "sequence_gap");
  assert.equal(e.dataQuality(at + 2 * MIN).values.state, "missing");
});

test("no future data: features at t are identical with the history truncated after t (every feature, many windows)", () => {
  const mins = [];
  for (let k = 0; k < 60; k += 1) {
    const x = at + k * MIN;
    mins.push(...baselineFor(x, { buy: String(400 + k), sell: "500" }), minute(x, { buy: String(500 + 13 * k), sell: String(600 - 7 * k), trades: 25 + k, open: String(100 + k / 10), close: String(100 + (k + 1) / 10) }));
  }
  const full = sparseSeries(mins);
  const engine = new SeriesFeatureEngine(full);
  for (const k of [5, 20, 40, 59]) {
    const t = at + k * MIN;
    const truncated = new SeriesFeatureEngine(visibleUpTo(full, t + MIN));
    assert.deepEqual(engine.computeAll(t).map(o => o.observationHash), truncated.computeAll(t).map(o => o.observationHash), "window " + k);
  }
});

test("deterministic replay and changed-input identity: same inputs -> same hashes; a changed input changes the observation hash but not the calculation identity", () => {
  const mins = [...baselineFor(at), minute(at, { buy: "1200", sell: "800", trades: 40 })];
  const a = new SeriesFeatureEngine(sparseSeries(mins)).computeAll(at);
  const b = new SeriesFeatureEngine(sparseSeries(structuredClone(mins))).computeAll(at);
  assert.deepEqual(a.map(o => o.observationHash), b.map(o => o.observationHash));
  const changed = new SeriesFeatureEngine(sparseSeries([...baselineFor(at), minute(at, { buy: "1201", sell: "799", trades: 40 })])).computeAll(at);
  const da = a.find(o => o.featureId === "vie.volume_delta");
  const dc = changed.find(o => o.featureId === "vie.volume_delta");
  assert.equal(da.identityHash, dc.identityHash);
  assert.notEqual(da.observationHash, dc.observationHash);
  assert.ok(a.every(o => o.evidenceClass === "fixture_not_evidence"));
});

test("property: for seeded random splits, buy + sell + unknown = total and known shares sum to 1 (within the 12-digit rounding)", () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let i = 0; i < 200; i += 1) {
    const buy = (rnd() * 1e6).toFixed(Math.floor(rnd() * 8));
    const sell = (rnd() * 1e6).toFixed(Math.floor(rnd() * 8));
    const unknown = rnd() < 0.3 ? (rnd() * 1e5).toFixed(3) : "0";
    const one = () => new SeriesFeatureEngine(sparseSeries([minute(at, { buy, sell, unknown, trades: 50 })], identity(), at, at + MIN));
    const f = one().aggressorFlow(at).values;
    assert.equal(decCmp(decAdd(decAdd(f.buyTurnover, f.sellTurnover), f.unknownTurnover), decAdd(decAdd(buy, sell), unknown)), 0);
    if (f.buyShareOfKnown !== null) {
      const off = decSub(decAdd(f.buyShareOfKnown, f.sellShareOfKnown), "1");
      assert.ok(decCmp(off, "0.000000000001") <= 0 && decCmp(off, "-0.000000000001") >= 0, off);
    }
    assert.equal(hashObject(f), hashObject(one().aggressorFlow(at).values));
  }
});

test("unsupported timeframe and 1d refusal", () => {
  assert.throws(() => barsFromCandles(identity({ seriesKind: "candle", seriesRef: "c" }), [{ series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1d" }, openTimeMs: EVAL, closeTimeMs: EVAL + DAY, open: "1", high: "1", low: "1", close: "1", baseVolume: "1", quoteVolume: "1", tradeCount: 1, isFinal: true, source: "x" }], { fromMs: EVAL, toMs: EVAL + DAY }), /1d is not a VIE feature timeframe/);
});

test("[review 1] OHLC extrema use exact decimal comparison: distinct high-precision values that collapse to one JS Number are ordered correctly", () => {
  const start = EVAL;
  // All four prices equal 100 / 99 as JS Numbers; only exact comparison can tell them apart.
  assert.equal(Number("100.00000000000000002"), Number("100.00000000000000001"));
  const opts = [
    { open: "100", close: "100", high: "100.00000000000000001", low: "99.00000000000000002" },
    { open: "100", close: "100", high: "100.00000000000000002", low: "99.00000000000000003" },
    { open: "100", close: "100", high: "100.00000000000000001", low: "99.00000000000000001" },
    { open: "100", close: "100", high: "100", low: "99.00000000000000002" },
    { open: "100", close: "100", high: "100", low: "99.5" }
  ];
  for (const order of [[0, 1, 2, 3, 4], [4, 3, 2, 1, 0], [2, 0, 4, 1, 3]]) {
    const mins = order.map((k, i) => minute(start + i * MIN, opts[k]));
    const b = barsFromAggregates(identity(), mins, "5m", { fromMs: start, toMs: start + 5 * MIN }).bars.get(start);
    assert.equal(b.high, "100.00000000000000002", "high, order " + order.join(""));
    assert.equal(b.low, "99.00000000000000001", "low, order " + order.join(""));
  }
});

test("[review 3] barsFromCandles validates range, alignment, series/timeframe and duplicates (no silent last-wins)", () => {
  const id = identity({ seriesKind: "candle", seriesRef: "c" });
  const candle = (t, o = {}) => ({ series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h", ...o.series }, openTimeMs: t, closeTimeMs: t + HOUR,
    open: "1", high: "2", low: "1", close: o.close ?? "2", baseVolume: "1", quoteVolume: "1", tradeCount: 1, isFinal: o.isFinal ?? true, source: "fixture" });
  const range = { fromMs: EVAL, toMs: EVAL + 3 * HOUR };
  const ok = barsFromCandles(id, [candle(EVAL), candle(EVAL + 2 * HOUR)], range);
  assert.deepEqual([...ok.bars.values()].map(b => b.state), ["complete", "missing", "complete"]);
  assert.throws(() => barsFromCandles(id, [candle(EVAL)], { fromMs: EVAL, toMs: EVAL }), /Range must be aligned/, "toMs must be after fromMs");
  assert.throws(() => barsFromCandles(id, [candle(EVAL)], { fromMs: EVAL + HOUR, toMs: EVAL }), /Range must be aligned/, "reversed range");
  assert.throws(() => barsFromCandles(id, [candle(EVAL)], { fromMs: EVAL + MIN, toMs: EVAL + 3 * HOUR }), /Range must be aligned/, "unaligned start");
  assert.throws(() => barsFromCandles(id, [candle(EVAL)], { fromMs: EVAL, toMs: EVAL + 3 * HOUR + MIN }), /Range must be aligned/, "unaligned end");
  assert.throws(() => barsFromCandles(id, [candle(EVAL), candle(EVAL + HOUR + MIN)], range), /not aligned/, "candle open time off the grid");
  assert.throws(() => barsFromCandles(id, [candle(EVAL), candle(EVAL, { close: "3" })], range), /Duplicate candle/, "conflicting duplicate is an error");
  assert.throws(() => barsFromCandles(id, [candle(EVAL), candle(EVAL)], range), /Duplicate candle/, "even an identical duplicate is refused");
  assert.throws(() => barsFromCandles(id, [candle(EVAL), candle(EVAL + HOUR, { series: { timeframe: "15m" } })], range), /another series or timeframe/, "mixed timeframe");
  assert.throws(() => barsFromCandles(id, [candle(EVAL), candle(EVAL + HOUR, { series: { symbol: "ETHUSDT" } })], range), /another series or timeframe/, "other instrument");
  assert.throws(() => barsFromCandles(id, [candle(EVAL, { series: { venue: "bybit" } })], range), /another series or timeframe/, "other venue");
  assert.throws(() => barsFromCandles(id, [candle(EVAL), candle(EVAL + HOUR, { series: { productType: "linear_perpetual" } })], range), /another series or timeframe/, "other product");
  assert.throws(() => barsFromCandles(id, [candle(EVAL), candle(EVAL + HOUR, { isFinal: false })], range), /Only completed candles/, "non-final candle");
  assert.throws(() => barsFromCandles(identity(), [candle(EVAL)], range), /candle series identity/);
  assert.throws(() => barsFromCandles(id, [], range), /No candles/);
});
