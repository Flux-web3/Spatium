import assert from "node:assert/strict";
import test from "node:test";

import {
  s01IntradayMomentum, s08ShockReversal, r01VolatilityOverlay,
  S08_DEFAULTS, completedHigherCloses, highest, lowest, atr, replayIntradayStrategy, walkForwardExperiment, compareExperiments,
  meanReturnPValue, assertIntradayOnlyPlan, RESEARCH_REGISTRY, validateResearchRegistry, S05_V1_BASELINE,
} from "../../packages/research/dist/index.js";
import { createHash } from "node:crypto";

/**
 * Test-only 1h channel-breakout fixture used to exercise the replay engine's mechanics (fills, costs, barriers,
 * funding, walk-forward selection). It is not a registered strategy and not S05: S05 is discontinued (ADR 0018)
 * and its v2/v3/v4 implementations were removed before release.
 */
const FIXTURE_DEFAULTS = { channel: 20, atrPeriod: 14, stopAtr: 1.5, targetAtr: 3, maxHoldBars: 24, allowShort: true };
function fixtureBreakout(p = FIXTURE_DEFAULTS) {
  const params = Object.freeze({ ...p });
  return Object.freeze({
    id: "test-fixture-breakout", version: "fixture.1", decisionTimeframe: "1h",
    timeframePlan: { primaryDecisionTimeframe: "1h", contextTimeframes: [], executionTimeframe: "5m" },
    params, paramsHash: createHash("sha256").update(JSON.stringify(params)).digest("hex"),
    warmupBars: Math.max(p.channel, p.atrPeriod) + 1,
    decide(bars, i) {
      const a = atr(bars, i, p.atrPeriod);
      if (a === null || a <= 0 || i < p.channel) return null;
      const c = bars[i].close;
      if (c > highest(bars, i - p.channel, i - 1)) return { side: "long", stopDistance: p.stopAtr * a, targetDistance: p.targetAtr * a, maxHoldBars: p.maxHoldBars, reason: "breakout_up" };
      if (p.allowShort && c < lowest(bars, i - p.channel, i - 1)) return { side: "short", stopDistance: p.stopAtr * a, targetDistance: p.targetAtr * a, maxHoldBars: p.maxHoldBars, reason: "breakout_down" };
      return null;
    },
  });
}

const M5 = 300_000, M15 = 900_000, H1 = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

/** Seeded synthetic 5m random walk with volatility clusters, volume bursts and occasional shocks. */
function synthetic5m(n, seed = 7) {
  const r = rng(seed);
  const bars = [];
  let price = 100, vol = 0.002;
  for (let k = 0; k < n; k++) {
    if (k % 500 === 0) vol = 0.001 + r() * 0.004;
    const shock = r() < 0.002 ? (r() < 0.5 ? -1 : 1) * vol * 25 : 0;
    const ret = (r() - 0.5) * 2 * vol + shock + (Math.sin(k / 400) * vol * 0.15);
    const open = price, close = Math.max(1, price * (1 + ret));
    const high = Math.max(open, close) * (1 + r() * vol), low = Math.min(open, close) * (1 - r() * vol);
    const volume = (50 + r() * 100) * (shock !== 0 ? 8 : 1) * (1 + Math.abs(ret) * 200);
    bars.push({ openTimeMs: T0 + k * M5, open, high, low, close, volume });
    price = close;
  }
  return bars;
}
function aggregate(bars, stepMs) {
  const out = [];
  for (const b of bars) {
    const t = Math.floor(b.openTimeMs / stepMs) * stepMs;
    const last = out[out.length - 1];
    if (last === undefined || last.openTimeMs !== t) out.push({ ...b, openTimeMs: t });
    else { last.high = Math.max(last.high, b.high); last.low = Math.min(last.low, b.low); last.close = b.close; last.volume += b.volume; }
  }
  return out;
}

const exec = synthetic5m(12 * 24 * 60); // 60 days of 5m bars
const m15 = aggregate(exec, M15), h1 = aggregate(exec, H1);
const costs = { feeBpsPerSide: 5.5, halfSpreadBps: 1, slippageBpsPerSide: 2, label: "assumption: taker 5.5bp, spread 1bp, slippage 2bp" };
const zero = { feeBpsPerSide: 0, halfSpreadBps: 0, slippageBpsPerSide: 0, label: "zero (sensitivity only)" };
const window = { startMs: T0, endMs: T0 + 60 * 86_400_000 };
const all = [
  [s01IntradayMomentum(), m15], [s08ShockReversal(), h1],
];

test("every strategy is independent: own id, version, params hash and an intraday plan; S05-v1 is untouched", () => {
  const ids = new Set(all.map(([s]) => s.id)), hashes = new Set(all.map(([s]) => s.paramsHash));
  assert.equal(ids.size, all.length); assert.equal(hashes.size, all.length);
  for (const [s] of all) { assertIntradayOnlyPlan(s.timeframePlan); assert.ok(Object.isFrozen(s.params)); }
  assert.notEqual(s08ShockReversal({ ...S08_DEFAULTS, returnWindow: 49 }).paramsHash, s08ShockReversal().paramsHash);
  assert.ok(Object.isFrozen(S05_V1_BASELINE));
  validateResearchRegistry();
  const reg = Object.fromEntries(RESEARCH_REGISTRY.map(e => [e.id, e]));
  assert.equal(reg["s05-v1"].status, "IMMUTABLE_BASELINE");
  assert.equal(reg.s01.status, "AUDITED_REDESIGN_REQUIRED", "historical S01 stays as documented");
  assert.equal(reg["s01-intraday-v1"].status, "RESEARCH_IMPLEMENTED");
});

test("timeframe policy v2 is preserved: 1m and 4h plans are refused", () => {
  for (const tf of ["1m", "4h", "1d"]) {
    assert.throws(() => assertIntradayOnlyPlan({ primaryDecisionTimeframe: tf, contextTimeframes: [], executionTimeframe: "5m" }), RangeError, tf);
    assert.throws(() => assertIntradayOnlyPlan({ primaryDecisionTimeframe: "15m", contextTimeframes: [tf], executionTimeframe: "5m" }), RangeError, tf);
  }
});

test("no look-ahead: decisions at bar i are unchanged when every later bar is replaced", () => {
  const r = rng(99);
  for (const [s, bars] of all) {
    for (let trial = 0; trial < 40; trial++) {
      const i = s.warmupBars + Math.floor(r() * (bars.length - s.warmupBars - 10));
      const mutated = bars.map((b, k) => k <= i ? b : { ...b, open: b.open * 3, high: b.high * 5, low: b.low * 0.2, close: b.close * 0.3, volume: b.volume * 50 });
      assert.deepEqual(s.decide(mutated, i), s.decide(bars, i), `${s.id} at ${i}`);
      assert.deepEqual(s.decide(bars.slice(0, i + 1), i), s.decide(bars, i), `${s.id} truncated at ${i}`);
    }
  }
});

test("higher-timeframe context only contains fully closed hours", () => {
  for (let i = 10; i < 200; i++) {
    const closes = completedHigherCloses(m15, i, "15m", "1h");
    const decisionClose = m15[i].openTimeMs + M15;
    const closedHours = h1.filter(h => h.openTimeMs + H1 <= decisionClose);
    assert.deepEqual(closes, closedHours.map(h => h.close));
  }
});

test("execution: next eligible 5m open after decision close + latency, costs against the trader, one position at a time", () => {
  const latency = 60_000;
  const res = replayIntradayStrategy(fixtureBreakout(), { decisionBars: h1, executionBars: exec, window, costs, latencyMs: latency, funding: { status: "not_applicable" } });
  assert.ok(res.trades.length > 0, "the synthetic walk produces breakouts");
  const byOpen = new Map(exec.map(b => [b.openTimeMs, b]));
  const adverse = (costs.halfSpreadBps + costs.slippageBpsPerSide) / 10_000;
  let prevExit = -Infinity;
  for (const t of res.trades) {
    assert.ok(t.entryMs >= t.decisionOpenTimeMs + H1 + latency, "never fills at or before the decision close");
    assert.ok(t.entryMs - (t.decisionOpenTimeMs + H1 + latency) < M5, "fills on the first eligible bar");
    const ref = byOpen.get(t.entryMs).open;
    assert.ok(Math.abs(t.entryPrice - ref * (1 + (t.side === "long" ? 1 : -1) * adverse)) < 1e-9);
    assert.ok(t.entryMs >= prevExit, "no overlapping positions");
    prevExit = t.exitMs;
  }
  const free = replayIntradayStrategy(fixtureBreakout(), { decisionBars: h1, executionBars: exec, window, costs: zero, latencyMs: latency, funding: { status: "not_applicable" } });
  assert.equal(free.trades.length, res.trades.length);
  for (let k = 0; k < res.trades.length; k++) if (free.trades[k].exit === res.trades[k].exit) assert.ok(res.trades[k].netReturn < free.trades[k].netReturn, "costs always reduce the net return");
});

test("stop/target precedence is adverse-first and time exits are capped", () => {
  // A bar that touches both barriers resolves as a stop: build one directly after a forced breakout.
  const res = replayIntradayStrategy(fixtureBreakout({ channel: 5, atrPeriod: 5, stopAtr: 0.01, targetAtr: 0.01, maxHoldBars: 1, allowShort: true }),
    { decisionBars: h1, executionBars: exec, window, costs, latencyMs: 0, funding: { status: "not_applicable" } });
  assert.ok(res.trades.length > 0);
  for (const t of res.trades) {
    if (t.ambiguousBar) assert.equal(t.exit, "stop");
    assert.ok(t.exitMs - t.entryMs <= H1 + M5, "max holding of one decision bar");
  }
  assert.ok(res.trades.some(t => t.ambiguousBar), "tight barriers produce ambiguous bars, which are counted");
  assert.equal(res.diagnostics.ambiguousExits, res.trades.filter(t => t.ambiguousBar).length);
});

test("funding: longs pay positive rates, shorts receive; spot cannot take funding; perps must state it", () => {
  const rates = []; for (let t = T0; t < window.endMs; t += 8 * H1) rates.push({ timeMs: t, rate: 0.0001 });
  const run = (funding) => replayIntradayStrategy(fixtureBreakout(), { decisionBars: h1, executionBars: exec, window, costs, latencyMs: 0, funding });
  const withF = run({ status: "available", rates }), without = run({ status: "unavailable", reason: "no licensed funding history" });
  assert.equal(without.diagnostics.fundingApplied, false);
  for (let k = 0; k < withF.trades.length; k++) {
    const t = withF.trades[k], crossings = rates.filter(r => r.timeMs > t.entryMs && r.timeMs <= t.exitMs).length;
    assert.ok(Math.abs(t.fundingReturn - (t.side === "long" ? -1 : 1) * crossings * 0.0001) < 1e-12);
    assert.ok(Math.abs((t.netReturn - without.trades[k].netReturn) - t.fundingReturn) < 1e-12);
  }
  const ds = (productType, funding) => ({ dataClass: "SYNTHETIC", seriesKey: "x", productType, decisionBars: h1, executionBars: exec, snapshotHash: "h", funding });
  const spec = { startMs: T0, endMs: window.endMs, trainMs: 20 * 86_400_000, testMs: 10 * 86_400_000, minTrainTrades: 1 };
  assert.throws(() => walkForwardExperiment([fixtureBreakout()], ds("spot", { status: "available", rates }), spec, costs, 0), /spot/);
  assert.throws(() => walkForwardExperiment([fixtureBreakout()], ds("linear_perpetual", { status: "not_applicable" }), spec, costs, 0), /perpetual/);
});

test("missing real data is an explicit BLOCKED result; synthetic data is labelled mechanics-only", () => {
  const spec = { startMs: T0, endMs: window.endMs, trainMs: 20 * 86_400_000, testMs: 10 * 86_400_000, minTrainTrades: 3 };
  const blocked = walkForwardExperiment([fixtureBreakout()], null, spec, costs, 60_000);
  assert.equal(blocked.status, "BLOCKED"); assert.match(blocked.blockedReason, /real_market_data_unavailable/);
  assert.equal(blocked.metrics, null); assert.equal(blocked.testTrades.length, 0);
  const report = compareExperiments([blocked]);
  assert.ok(report.conclusions.some(c => /No performance claim/.test(c)));
  assert.equal(report.productionEligible, false);
  const syn = walkForwardExperiment([fixtureBreakout()], { dataClass: "SYNTHETIC", seriesKey: "syn", productType: "spot", decisionBars: h1, executionBars: exec, snapshotHash: "seed7", funding: { status: "not_applicable" } }, spec, costs, 60_000);
  assert.equal(syn.status, "SYNTHETIC_MECHANICS_ONLY");
  assert.equal(syn.profitabilityEvidence, false);
  assert.throws(() => walkForwardExperiment([fixtureBreakout(), s08ShockReversal()], null, spec, costs, 0), /one strategy/);
});

test("walk-forward selection never sees test data", () => {
  const grid = [10, 20, 30].map(channel => fixtureBreakout({ ...FIXTURE_DEFAULTS, channel }));
  const spec = { startMs: T0, endMs: window.endMs, trainMs: 20 * 86_400_000, testMs: 10 * 86_400_000, minTrainTrades: 2 };
  const ds = (h, e) => ({ dataClass: "SYNTHETIC", seriesKey: "syn", productType: "spot", decisionBars: h, executionBars: e, snapshotHash: "s", funding: { status: "not_applicable" } });
  const base = walkForwardExperiment(grid, ds(h1, exec), spec, costs, 60_000);
  assert.equal(base.trialsExamined, 3);
  // Corrupt the final test window only: earlier folds' selections must not change.
  const cut = spec.endMs - spec.testMs;
  const scramble = (bars) => bars.map(b => b.openTimeMs >= cut ? { ...b, close: b.open, high: b.open * 1.5, low: b.open * 0.6 } : b);
  const altered = walkForwardExperiment(grid, ds(scramble(h1), scramble(exec)), spec, costs, 60_000);
  for (let f = 0; f < base.folds.length - 1; f++) {
    assert.equal(altered.folds[f].selectedParamsHash, base.folds[f].selectedParamsHash);
    assert.equal(altered.folds[f].testExpectancy, base.folds[f].testExpectancy);
  }
});

test("R01 only shrinks or blocks exposure and scales outcomes exactly", () => {
  const o = r01VolatilityOverlay();
  for (let i = 0; i < h1.length; i += 7) { const s = o.scale(h1, i); assert.ok(s >= 0 && s <= 1); }
  assert.equal(o.scale(h1, 3), 0, "unknown volatility (warm-up) blocks");
  const plain = replayIntradayStrategy(fixtureBreakout(), { decisionBars: h1, executionBars: exec, window, costs, latencyMs: 0, funding: { status: "not_applicable" } });
  const overlaid = replayIntradayStrategy(fixtureBreakout(), { decisionBars: h1, executionBars: exec, window, costs, latencyMs: 0, funding: { status: "not_applicable" }, overlay: o });
  const byEntry = new Map(plain.trades.map(t => [t.entryMs, t]));
  for (const t of overlaid.trades) {
    const p = byEntry.get(t.entryMs);
    if (p !== undefined) assert.ok(Math.abs(t.netReturn - p.netReturn * t.overlayScale) < 1e-12);
    assert.ok(Math.abs(t.netReturn) <= Math.abs(p?.netReturn ?? t.netReturn) + 1e-12);
  }
  assert.ok(overlaid.trades.length + overlaid.diagnostics.overlayBlocked >= 1);
  const strict = r01VolatilityOverlay({ volWindow: 24, targetVolatility: 1e-6, blockVolatility: 2e-6 });
  assert.equal(replayIntradayStrategy(fixtureBreakout(), { decisionBars: h1, executionBars: exec, window, costs, latencyMs: 0, funding: { status: "not_applicable" }, overlay: strict }).trades.length, 0);
});

test("S08 trades confirmed reversals against the shock and rejects failed reversals", () => {
  const base = h1.slice(0, 80).map(b => ({ ...b }));
  const build = (reboundClose) => {
    const bars = base.map(b => ({ ...b }));
    const s = 78, prev = bars[s - 1];
    bars[s] = { ...bars[s], open: prev.close, high: prev.close * 1.001, low: prev.close * 0.9, close: prev.close * 0.905, volume: prev.volume * 30 };
    const sh = bars[s];
    bars[s + 1] = { ...bars[s + 1], open: sh.close, high: Math.max(sh.close, reboundClose) * 1.001, low: Math.min(sh.close, reboundClose) * 0.999, close: reboundClose, volume: sh.volume / 3 };
    return bars;
  };
  const s08 = s08ShockReversal(S08_DEFAULTS);
  const confirmed = s08.decide(build(base[77].close * 0.94), 79);
  assert.equal(confirmed?.side, "long");
  assert.ok(confirmed.stopDistance > 0 && confirmed.targetDistance > 0);
  assert.match(s08.decide(build(base[77].close * 0.85), 79)?.rejected ?? "", /failed_reversal/);
});

test("comparison report: Holm-adjusted p-values, correlation-based S08 complement check, deterministic hash", () => {
  const spec = { startMs: T0, endMs: window.endMs, trainMs: 20 * 86_400_000, testMs: 10 * 86_400_000, minTrainTrades: 1 };
  const ds = (h) => ({ dataClass: "SYNTHETIC", seriesKey: "syn", productType: "spot", decisionBars: h, executionBars: exec, snapshotHash: "s", funding: { status: "not_applicable" } });
  const results = [walkForwardExperiment([fixtureBreakout()], ds(h1), spec, costs, 60_000), walkForwardExperiment([s08ShockReversal()], ds(h1), spec, costs, 60_000),
    walkForwardExperiment([s01IntradayMomentum()], null, spec, costs, 60_000)];
  const a = compareExperiments(results), b = compareExperiments(results);
  assert.equal(a.reportHash, b.reportHash);
  for (const row of a.rows) if (row.rawPValue !== null && row.holmPValue !== null) assert.ok(row.holmPValue >= row.rawPValue);
  assert.equal("s08ComplementsS05" in a, false, "the S05-centric complement check was removed with S05");
  assert.equal(a.rows.find(r => r.strategyId === "s01-intraday-v1").status, "BLOCKED");
});

test("t-test p-value matches the Student t distribution", () => {
  // Returns with mean/se giving t = 2.0 at df = 10: two-sided p ≈ 0.0734 (standard table value).
  const n = 11, xs = Array.from({ length: n }, (_, k) => (k % 2 === 0 ? 1 : -1));
  const sd = Math.sqrt(xs.reduce((a, x) => a + (x - xs.reduce((s, y) => s + y, 0) / n) ** 2, 0) / (n - 1));
  const shift = 2 * sd / Math.sqrt(n) - xs.reduce((s, y) => s + y, 0) / n;
  const p = meanReturnPValue(xs.map(x => x + shift));
  assert.ok(Math.abs(p - 0.0734) < 0.001, `p = ${p}`);
  assert.equal(meanReturnPValue([1, 2]), null);
});
