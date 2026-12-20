import assert from "node:assert/strict";
import test from "node:test";
import {
  assertIntradayOnlyPlan, resolveBarrierExit, nextEligibleExecutionOpen, riskMetrics, foldStability, holmAdjust, deflatedSharpeRatio,
  bucketReturns, pearson, evaluatePortfolio, buildResearchManifest, authorizeHoldoutEvaluation, RESEARCH_REGISTRY, validateResearchRegistry,
  applyRiskOverlay, S05_SUCCESSOR_VERSION_PATTERN
} from "../../packages/research/dist/index.js";
import { TRADE_TIMEFRAME_POLICIES } from "../../packages/domain/dist/index.js";

// All returns below are SYNTHETIC unit-test fixtures, not market evidence.
const H = 3_600_000;

test("timeframe guard: 4h/1d refused in every role; 1m refused under the active policy, allowed only by the pending candidate", () => {
  assertIntradayOnlyPlan({ primaryDecisionTimeframe: "15m", contextTimeframes: ["1h"], executionTimeframe: "5m" });
  for (const bad of [
    { primaryDecisionTimeframe: "4h", contextTimeframes: [], executionTimeframe: "5m" },
    { primaryDecisionTimeframe: "15m", contextTimeframes: ["1d"], executionTimeframe: "5m" },
    { primaryDecisionTimeframe: "15m", contextTimeframes: [], executionTimeframe: "5m", auxiliaryInputTimeframes: ["4h"] },
    { primaryDecisionTimeframe: "1m", contextTimeframes: [], executionTimeframe: "5m" },
    { primaryDecisionTimeframe: "15m", contextTimeframes: [], executionTimeframe: "15m" },
  ]) assert.throws(() => assertIntradayOnlyPlan(bad), RangeError, JSON.stringify(bad));
  const candidate = TRADE_TIMEFRAME_POLICIES.find(p => p.status === "pending_owner_decision");
  assertIntradayOnlyPlan({ primaryDecisionTimeframe: "1m", contextTimeframes: [], executionTimeframe: "5m" }, candidate);
  assert.throws(() => assertIntradayOnlyPlan({ primaryDecisionTimeframe: "1m", contextTimeframes: ["4h"], executionTimeframe: "5m" }, candidate));
});

test("SL/TP precedence: gaps fill at the open, same-bar double touch is adverse-first and flagged", () => {
  const bar = (o, h, l, c) => ({ openTimeMs: 0, open: o, high: h, low: l, close: c });
  assert.deepEqual(resolveBarrierExit("long", 95, 110, bar(100, 111, 94, 100)), { exit: "stop", price: 95, gapped: false, ambiguous: true });
  assert.deepEqual(resolveBarrierExit("long", 95, 110, bar(90, 92, 89, 91)), { exit: "stop", price: 90, gapped: true, ambiguous: false });
  assert.deepEqual(resolveBarrierExit("long", 95, 110, bar(112, 113, 111, 112)), { exit: "target", price: 112, gapped: true, ambiguous: false });
  assert.equal(resolveBarrierExit("long", 95, 110, bar(100, 111, 99, 105)).exit, "target");
  assert.equal(resolveBarrierExit("short", 105, 90, bar(100, 106, 89, 100)).exit, "stop");
  assert.equal(resolveBarrierExit("short", 105, 90, bar(100, 101, 99, 100)).exit, "none");
  assert.throws(() => resolveBarrierExit("long", 110, 95, bar(100, 101, 99, 100)));
});

test("next eligible execution bar follows the decision close plus latency, never the decision close itself", () => {
  const open = Date.UTC(2026, 11, 1, 10, 0);
  assert.equal(nextEligibleExecutionOpen(open, "15m", 0), open + 15 * 60_000);
  assert.equal(nextEligibleExecutionOpen(open, "15m", 60_000), open + 20 * 60_000);
  assert.equal(nextEligibleExecutionOpen(open, "1h", 1), open + 65 * 60_000);
});

test("risk metrics: expectancy, PF, payoff, Sharpe/Sortino, drawdown, tails, exposure, turnover", () => {
  const rets = [0.02, -0.01, 0.03, -0.02, 0.01];
  const trades = rets.map((r, k) => ({ netReturn: r, entryMs: k * 2 * H, exitMs: k * 2 * H + H }));
  const m = riskMetrics(trades, 0, 10 * H);
  assert.equal(m.tradeCount, 5);
  assert.ok(Math.abs(m.expectancy - 0.006) < 1e-12);
  assert.ok(Math.abs(m.profitFactor - 0.06 / 0.03) < 1e-12);
  assert.ok(Math.abs(m.payoffRatio - (0.02 / 0.015)) < 1e-12);
  assert.ok(m.perTradeSharpe > 0 && m.perTradeSortino > m.perTradeSharpe);
  assert.ok(Math.abs(m.maxDrawdown - (1 - (1.02 * 0.99 * 1.03 * 0.98) / (1.02 * 0.99 * 1.03))) < 1e-12);
  assert.equal(m.worstTrade, -0.02);
  assert.equal(m.expectedShortfall5, null, "tail estimate withheld below 20 trades");
  assert.ok(Math.abs(m.exposure - 0.5) < 1e-12);
  assert.ok(Math.abs(m.turnoverPerDay - 10 / (10 / 24)) < 1e-9);
  assert.equal(m.sampleAdequacy, "statistically_insufficient");
  const many = Array.from({ length: 40 }, (_, k) => ({ netReturn: k === 0 ? -0.1 : k === 1 ? -0.05 : 0.001, entryMs: k * H, exitMs: k * H + 1 }));
  assert.ok(Math.abs(riskMetrics(many, 0, 40 * H).expectedShortfall5 - (-0.075)) < 1e-12);
  assert.throws(() => riskMetrics([{ netReturn: NaN, entryMs: 0, exitMs: 1 }], 0, 1));
});

test("fold stability and multiple-testing controls", () => {
  const s = foldStability([0.01, 0.02, -0.005, null]);
  assert.equal(s.folds, 3);
  assert.ok(Math.abs(s.positiveFraction - 2 / 3) < 1e-12);
  assert.equal(s.worstFold, -0.005);
  assert.deepEqual(holmAdjust([0.01, 0.04, 0.03]), [0.03, 0.06, 0.06]);
  assert.throws(() => holmAdjust([1.2]));
  // Reused DSR: more trials raise the bar.
  const sel = Array.from({ length: 60 }, (_, k) => (k % 3 === 0 ? -0.01 : 0.012));
  const few = deflatedSharpeRatio(sel, [0.1, 0.05]);
  const lots = deflatedSharpeRatio(sel, Array.from({ length: 200 }, (_, k) => (k % 7) * 0.05));
  assert.equal(few.status, "computed");
  assert.ok(Number(lots.value.expectedMaxSharpe) > Number(few.value.expectedMaxSharpe));
});

test("correlation and portfolio evaluation flag redundant strategies", () => {
  const a = bucketReturns([{ netReturn: 0.01, entryMs: 0, exitMs: 10 }, { netReturn: -0.02, entryMs: 0, exitMs: H + 5 }, { netReturn: 0.03, entryMs: 0, exitMs: 2 * H + 5 }, { netReturn: 0.01, entryMs: 0, exitMs: 3 * H + 5 }], 0, 4 * H, H);
  assert.deepEqual(a, [0.01, -0.02, 0.03, 0.01]);
  const b = a.map(x => x * 2);
  const c = [-0.01, 0.02, -0.03, 0.0];
  assert.ok(Math.abs(pearson(a, b) - 1) < 1e-12);
  const p = evaluatePortfolio({ s05v2: a, s08: b, r: c });
  assert.deepEqual(p.highlyCorrelatedPairs.map(x => x.a + "/" + x.b), ["s05v2/s08"]);
  assert.ok(p.equalWeightMaxDrawdown <= Math.max(...Object.values(p.standaloneMaxDrawdowns)));
  assert.throws(() => evaluatePortfolio({ a: [1, 2], b: [1] }));
});

const manifestInput = (o = {}) => ({
  strategyId: "s05", strategyVersion: "s05-v2-intraday-donchian", configHash: "c".repeat(64),
  timeframePlan: { primaryDecisionTimeframe: "1h", contextTimeframes: [], executionTimeframe: "5m" },
  universe: [{ venue: "bybit", productType: "spot", symbol: "ETHUSDT" }, { venue: "binance", productType: "spot", symbol: "BTCUSDT" }],
  dataSnapshots: [{ seriesKey: "b", hash: "1" }, { seriesKey: "a", hash: "2" }],
  costModelVersion: "c1", fillModelVersion: "next-open-v1", fundingSource: "none",
  developmentWindow: { startMs: 0, endMs: 100 * H }, holdoutWindow: { startMs: 100 * H, endMs: 150 * H },
  walkForward: { trainMs: 30 * H, testMs: 10 * H }, trialsExamined: 12, dataClass: "REAL_MARKET", ...o });

test("manifests are deterministic and order-independent; windows must be chronological", () => {
  const m1 = buildResearchManifest(manifestInput());
  const m2 = buildResearchManifest(manifestInput({ universe: [...manifestInput().universe].reverse(), dataSnapshots: [...manifestInput().dataSnapshots].reverse() }));
  assert.equal(m1.manifestHash, m2.manifestHash);
  assert.notEqual(m1.manifestHash, buildResearchManifest(manifestInput({ trialsExamined: 13 })).manifestHash);
  assert.throws(() => buildResearchManifest(manifestInput({ holdoutWindow: { startMs: 90 * H, endMs: 150 * H } })), /holdout must start after/u);
  assert.throws(() => buildResearchManifest(manifestInput({ timeframePlan: { primaryDecisionTimeframe: "4h", contextTimeframes: [], executionTimeframe: "5m" } })));
});

test("untouched OOS: approval bound to the manifest, real data only, single use per family window", () => {
  const m = buildResearchManifest(manifestInput());
  assert.throws(() => authorizeHoldoutEvaluation(m, null, []), /owner approval/u);
  assert.throws(() => authorizeHoldoutEvaluation(m, { manifestHash: "x", approvedBy: "owner" }, []), /owner approval/u);
  assert.throws(() => authorizeHoldoutEvaluation(buildResearchManifest(manifestInput({ dataClass: "SYNTHETIC" })), { manifestHash: "x", approvedBy: "o" }, []), /Synthetic/u);
  const used = authorizeHoldoutEvaluation(m, { manifestHash: m.manifestHash, approvedBy: "owner" }, []);
  const other = buildResearchManifest(manifestInput({ strategyVersion: "s05-v3-volume-confirmed", configHash: "d".repeat(64) }));
  assert.throws(() => authorizeHoldoutEvaluation(other, { manifestHash: other.manifestHash, approvedBy: "owner" }, [used]), /no longer untouched/u);
});

test("registry: S05-v1 immutable, successors separate and intraday, S01/S08/SR01 audited, R01 overlay only, nothing production-eligible", () => {
  validateResearchRegistry();
  const by = Object.fromEntries(RESEARCH_REGISTRY.map(e => [e.id, e]));
  assert.equal(by["s05-v1"].status, "IMMUTABLE_BASELINE");
  for (const id of ["s05-v2-intraday-donchian", "s05-v3-volume-confirmed", "s05-v4-adaptive-regime"]) {
    assert.match(id, S05_SUCCESSOR_VERSION_PATTERN);
    assert.equal(by[id].status, "RESEARCH_IMPLEMENTED"); // Build 25: executable research code exists; still not eligible
    assert.ok(by[id].falsification.length > 0);
  }
  assert.ok(by.s01.auditFindings.some(f => /4H/u.test(f) && /1D/u.test(f)));
  assert.ok(by.s08.falsification.some(f => /correlation/u.test(f)));
  assert.equal(by.r01.role, "RISK_OVERLAY");
  for (const e of RESEARCH_REGISTRY) assert.equal(e.productionEligible, false);
  assert.throws(() => validateResearchRegistry([...RESEARCH_REGISTRY, { ...by.s01, id: "x", productionEligible: true }]));
  assert.throws(() => validateResearchRegistry([{ ...by.s01, id: "y", timeframePlan: { primaryDecisionTimeframe: "1d", contextTimeframes: [], executionTimeframe: "5m" } }]));
  assert.equal(applyRiskOverlay(1, 2), 1, "an overlay never increases exposure");
  assert.equal(applyRiskOverlay(0, 1), 0, "an overlay never creates a position");
  assert.equal(applyRiskOverlay(1, 0.5), 0.5);
});
