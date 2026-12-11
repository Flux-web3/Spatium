import assert from "node:assert/strict";
import test from "node:test";

import { seriesKeyString } from "../../packages/domain/dist/index.js";
import { defaultS05Config, runS05Replay, summarizeTrades } from "../../packages/research/dist/index.js";
import {
  CANONICAL_BENCHMARK_POLICY_DRAFT,
  REJECTION_REASONS,
  assignLeverage,
  costModelFor,
  initialMarginFor,
  policyReadiness,
  runBenchmarkPortfolio,
  validateBenchmarkPolicy,
  validateExecutionProfile
} from "../../packages/performance/dist/index.js";
import { COSTS, DAY, FILL, T0, candlesFromCloses, series, trendCloses } from "../helpers/candles.mjs";
import { BASE, D, TEST_EXECUTION, makeSignal, portfolioInput, seriesFor, testMarginTable, testPolicy } from "../helpers/performance.mjs";

const decisionOf = (result, id) => result.candidates.find(c => c.signalId === id).outcome;
const perpKey = seriesKeyString(seriesFor("BTCUSDT", "linear_perpetual"));
const fundingAvailable = (rate = "0.0001") => new Map([[perpKey, {
  status: "available", coverageStartMs: BASE, coverageEndMs: BASE + 60 * D,
  rates: Array.from({ length: 60 }, (_, i) => ({ fundingTimeMs: BASE + i * D + 8 * 3_600_000, rate })),
  evidence: { seriesId: "fixture-funding-series", entitlementId: "fixture-entitlement", metadataEntitlementId: "fixture-metadata-entitlement", intervalMinutes: 480,
    metadataSnapshotId: "fixture-metadata", metadataFetchedAtMs: BASE, metadataSourceEndpoint: "https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=BTCUSDT", metadataPayloadSha256: "c".repeat(64), rateCount: 60, markPriceCount: 0, markPriceCount: 0,
    rateSha256: "a".repeat(64), pageSha256s: ["b".repeat(64)], sourceRefs: ["fixture:funding"] }
}]]);

/** Exact accounting identity at every ledger row: start + realizedNet = cash + reserved + spot cost basis + open fees + open funding. */
function assertLedgerReconciles(result) {
  let realized = 0n, cash = 0n, reserved = 0n, basis = 0n, fees = 0n, funding = 0n;
  const scale = 10n ** 60n;
  const big = v => { const [i, f = ""] = v.replace("-", "").split("."); const n = BigInt(i + f.padEnd(60, "0")); return v.startsWith("-") ? -n : n; };
  const start = big(result.summary.startingCapital);
  cash = start;
  for (const row of result.ledger) {
    cash += big(row.cashDelta); reserved += big(row.reservedMarginDelta); basis += big(row.spotCostBasisDelta);
    fees += big(row.openEntryFeesDelta); funding += big(row.openFundingDelta); realized += big(row.realizedNetDelta);
    assert.equal(cash, big(row.cashAfter), "cash running balance");
    assert.equal(reserved, big(row.reservedMarginAfter), "reserved running balance");
    assert.equal(start + realized, cash + reserved + basis + fees + funding, "accounting identity at ledger row " + row.entryNo);
  }
  assert.equal(realized, big(result.summary.realizedNetPnl), "realized net reconciles to the ledger");
  void scale;
}

// 1
test("benchmark policy validation: malformed or forbidden configuration is refused", () => {
  assert.doesNotThrow(() => validateBenchmarkPolicy(CANONICAL_BENCHMARK_POLICY_DRAFT));
  assert.doesNotThrow(() => validateBenchmarkPolicy(testPolicy()));
  for (const [overrides, pattern] of [
    [{ startingCapital: "-5" }, /startingCapital/],
    [{ sizing: { method: "fixed_fractional_risk", riskFraction: "1.5" } }, /riskFraction/],
    [{ maxConcurrentPositions: 0 }, /maxConcurrentPositions/],
    [{ leverage: { linearPerpetual: "11", highProbability25x: "disabled" } }, /between 1/],
    [{ quantityScale: 30 }, /quantityScale/],
    [{ admissionOrdering: "random" }, /ordering/],
    [{ funding: "assume_zero" }, /cannot be relaxed/],
    [{ execution: { ...TEST_EXECUTION, halfSpreadBps: "-1" } }, /negative/]
  ]) assert.throws(() => validateBenchmarkPolicy(testPolicy(overrides)), pattern);
  assert.throws(() => validateBenchmarkPolicy({ ...CANONICAL_BENCHMARK_POLICY_DRAFT, status: "approved" }), /approved/);
});

// 2
test("an unapproved or incomplete official profile produces no monetary portfolio (not_configured)", () => {
  const input = portfolioInput([makeSignal({ id: "a", exits: [{ day: 5, ref: "110", kind: "rule" }] })],
    { policy: CANONICAL_BENCHMARK_POLICY_DRAFT, mode: "official" });
  const result = runBenchmarkPortfolio(input);
  assert.equal(result.status, "not_configured");
  assert.equal(result.summary, null);
  assert.equal(result.ledger.length, 0);
  assert.equal(result.positions.length, 0);
  assert.deepEqual(decisionOf(result, "a").reason, "policy_not_approved");
  assert.ok(result.statusDetail.includes("missing:startingCapital"));
  // A fully specified official policy still needs explicit owner approval.
  const complete = { ...testPolicy(), purpose: "official", status: "awaiting_owner_approval", policyId: "vie-benchmark", version: "candidate-1" };
  assert.deepEqual(policyReadiness(complete, "official"), { runnable: false, status: "not_approved", missing: [] });
  assert.equal(runBenchmarkPortfolio({ ...input, policy: complete }).status, "not_configured");
});

// 3
test("a test-only profile can never become approved or run in official mode", () => {
  assert.throws(() => validateBenchmarkPolicy(testPolicy({ status: "approved", approval: { approvedBy: "x", approvedAtMs: 1 } })), /test-only/);
  assert.equal(policyReadiness(testPolicy(), "official").status, "test_policy_refused");
  const result = runBenchmarkPortfolio(portfolioInput([makeSignal({ id: "a" })], { mode: "official" }));
  assert.equal(result.status, "not_configured");
  assert.equal(policyReadiness(CANONICAL_BENCHMARK_POLICY_DRAFT, "test").status, "official_policy_refused_in_test_mode");
});

// 4
test("candidates are processed chronologically regardless of input order", () => {
  const signals = [
    makeSignal({ id: "late", entryDay: 9, exits: [{ day: 12, ref: "105", kind: "rule" }] }),
    makeSignal({ id: "early", entryDay: 2, exits: [{ day: 4, ref: "95", kind: "rule" }] }),
    makeSignal({ id: "mid", entryDay: 5, exits: [{ day: 7, ref: "101", kind: "rule" }] })
  ];
  const result = runBenchmarkPortfolio(portfolioInput(signals));
  assert.deepEqual(result.candidates.map(c => c.signalId), ["early", "mid", "late"]);
  assert.deepEqual(result.positions.map(p => p.signalId), ["early", "mid", "late"]);
  const times = result.events.map(e => e.atMs);
  assert.deepEqual(times, [...times].sort((a, b) => a - b), "events are in time order");
  assert.deepEqual(result.events.map(e => e.sequence), result.events.map((_, i) => i + 1));
});

// 5
test("same-timestamp candidates are admitted by (issue time, signal id); input order never matters", () => {
  const policy = testPolicy({ maxConcurrentPositions: 1 });
  const a = makeSignal({ id: "sig-b", entryDay: 3, issuedOffsetMs: 120_000 }); // issued earlier
  const b = makeSignal({ id: "sig-a", entryDay: 3 });
  const c = makeSignal({ id: "sig-c", entryDay: 3 });
  const r1 = runBenchmarkPortfolio(portfolioInput([a, b, c], { policy }));
  const r2 = runBenchmarkPortfolio(portfolioInput([c, b, a], { policy }));
  assert.equal(r1.resultHash, r2.resultHash);
  assert.equal(decisionOf(r1, "sig-b").decision, "admitted", "earliest issue time wins");
  assert.equal(decisionOf(r1, "sig-a").reason, "same_timestamp_capacity_conflict");
  assert.equal(decisionOf(r1, "sig-a").detail.limit, "concurrency_limit");
  assert.equal(decisionOf(r1, "sig-c").reason, "same_timestamp_capacity_conflict");
  // Tie on issue time: lexicographic signal id.
  const tie = runBenchmarkPortfolio(portfolioInput([makeSignal({ id: "z", entryDay: 3 }), makeSignal({ id: "m", entryDay: 3 })], { policy }));
  assert.equal(decisionOf(tie, "m").decision, "admitted");
});

// 6
test("concurrent-position limit rejects with concurrency_limit", () => {
  const policy = testPolicy({ maxConcurrentPositions: 2 });
  const result = runBenchmarkPortfolio(portfolioInput([
    makeSignal({ id: "a", entryDay: 1 }), makeSignal({ id: "b", entryDay: 2 }), makeSignal({ id: "c", entryDay: 3 })
  ], { policy }));
  assert.equal(decisionOf(result, "c").reason, "concurrency_limit");
  assert.equal(result.summary.openPositions, 2);
});

// 7
test("insufficient capital is rejected; capital frees up after an exit", () => {
  const policy = testPolicy({ sizing: { method: "fixed_notional_fraction", notionalFraction: "0.6" }, maxGrossExposureFraction: "5", maxNetExposureFraction: "5", maxRiskFractionPerPosition: "0.1" });
  const result = runBenchmarkPortfolio(portfolioInput([
    makeSignal({ id: "a", entryDay: 1, exits: [{ day: 6, ref: "100", kind: "rule" }] }),
    makeSignal({ id: "b", entryDay: 2 }),
    makeSignal({ id: "c", entryDay: 8 })
  ], { policy }));
  assert.equal(decisionOf(result, "b").reason, "insufficient_capital");
  assert.equal(decisionOf(result, "c").decision, "admitted", "cash released by the exit is reusable");
  assertLedgerReconciles(result);
});

// 8
test("gross-exposure limit", () => {
  const policy = testPolicy({ sizing: { method: "fixed_notional_fraction", notionalFraction: "0.5" }, maxGrossExposureFraction: "0.8", maxNetExposureFraction: "5", maxRiskFractionPerPosition: "0.1" });
  const result = runBenchmarkPortfolio(portfolioInput([makeSignal({ id: "a", entryDay: 1 }), makeSignal({ id: "b", entryDay: 2 })], { policy }));
  assert.equal(decisionOf(result, "b").reason, "gross_exposure_limit");
});

// 9
test("net-exposure limit (long-only: net equals gross)", () => {
  const policy = testPolicy({ sizing: { method: "fixed_notional_fraction", notionalFraction: "0.5" }, maxGrossExposureFraction: "5", maxNetExposureFraction: "0.6", maxRiskFractionPerPosition: "0.1" });
  const result = runBenchmarkPortfolio(portfolioInput([makeSignal({ id: "a", entryDay: 1 }), makeSignal({ id: "b", entryDay: 2 })], { policy }));
  assert.equal(decisionOf(result, "b").reason, "net_exposure_limit");
  // Scope limits are separate and typed.
  const scoped = runBenchmarkPortfolio(portfolioInput([makeSignal({ id: "a", entryDay: 1 }), makeSignal({ id: "b", entryDay: 2 })],
    { policy: testPolicy({ exposureLimits: [{ scope: "symbol", key: "BTCUSDT", maxFraction: "0.15" }] }) }));
  assert.equal(decisionOf(scoped, "b").reason, "scope_exposure_limit");
});

// 10
test("duplicate signal delivery is idempotent", () => {
  const sig = makeSignal({ id: "a", exits: [{ day: 5, ref: "110", kind: "rule" }] });
  const once = runBenchmarkPortfolio(portfolioInput([sig]));
  const twice = portfolioInput([sig, sig]);
  const result = runBenchmarkPortfolio(twice);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.positions.length, 1);
  assert.equal(result.summary.realizedNetPnl, once.summary.realizedNetPnl);
});

// 11
test("rejected and unfilled candidates stay in the funnel with typed reasons", () => {
  const policy = testPolicy({ maxConcurrentPositions: 1 });
  const result = runBenchmarkPortfolio(portfolioInput([
    makeSignal({ id: "a", entryDay: 1 }), makeSignal({ id: "b", entryDay: 2 }), makeSignal({ id: "x", entryDay: 3, expire: true })
  ], { policy }));
  assert.equal(result.candidates.length, 3);
  assert.equal(decisionOf(result, "b").decision, "rejected");
  assert.ok(REJECTION_REASONS.includes(decisionOf(result, "b").reason));
  assert.deepEqual(decisionOf(result, "x"), { decision: "not_filled", lifecycleState: "expired", reason: "entry_candle_unavailable_data_gap" });
  assert.equal(result.summary.rejected, 1);
  assert.equal(result.summary.notFilled, 1);
  assert.ok(result.events.some(e => e.type === "candidate_rejected" && e.signalId === "b"));
  assert.ok(result.events.some(e => e.type === "candidate_not_filled" && e.signalId === "x"));
});

// 12
test("partial fills are bounded by the declared candle-volume participation", () => {
  const policy = testPolicy({ execution: { ...TEST_EXECUTION, partialFill: { model: "candle_volume_participation_v1", maxParticipation: "0.01" } } });
  const result = runBenchmarkPortfolio(portfolioInput([makeSignal({ id: "a", exits: [{ day: 5, ref: "110", kind: "rule" }] })], { policy, volume: () => "1000" }));
  const position = result.positions[0];
  assert.equal(position.quantityFilled, "10", "1% of 1000 base volume");
  assert.ok(Number(position.quantityRequested) > 10);
  assert.ok(result.events.some(e => e.type === "entry_partially_filled" && e.payload.unfilledHandling === "cancelled_no_later_fill"));
  assert.equal(decisionOf(result, "a").partialFill, true);
  assert.ok(Number(result.summary.fillRate) < 1);
  // No volume at all: no fill, recorded as a rejection.
  const none = runBenchmarkPortfolio(portfolioInput([makeSignal({ id: "a" })], { policy, volume: () => "0" }));
  assert.equal(decisionOf(none, "a").reason, "no_fill_liquidity");
});

// 13, 14
test("partial exits scale with the position and quantities are conserved", () => {
  const result = runBenchmarkPortfolio(portfolioInput([
    makeSignal({ id: "a", exits: [{ day: 4, ref: "105", qty: "0.5", kind: "partial" }, { day: 8, ref: "112", kind: "rule" }] })
  ]));
  const p = result.positions[0];
  const types = result.events.filter(e => e.positionId === p.positionId).map(e => e.type);
  assert.ok(types.indexOf("position_partially_exited") < types.indexOf("position_exited_rule"));
  assert.equal(p.status, "closed");
  const exits = result.events.filter(e => ["position_partially_exited", "position_exited_rule"].includes(e.type)).map(e => e.payload.quantity);
  assert.equal(exits.reduce((a, b) => a + Number(b), 0).toFixed(6), Number(p.quantityFilled).toFixed(6));
  assert.equal(p.quantityRemaining, "0");
  assert.equal((Number(p.quantityClosed) + Number(p.quantityRemaining)).toFixed(6), Number(p.quantityFilled).toFixed(6));
  assertLedgerReconciles(result);
});

// 15, 16, 21
test("perpetual margin is reserved at 10x and fully released on exit; ledger reconciles", () => {
  // 5% stop: inside the 10x liquidation distance of the test tiers (a 10% stop would be refused as liquidation_before_stop).
  const sig = makeSignal({ id: "p", productType: "linear_perpetual", stop: "95", exits: [{ day: 4, ref: "104", qty: "0.25", kind: "partial" }, { day: 9, ref: "108", kind: "rule" }] });
  const result = runBenchmarkPortfolio(portfolioInput([sig], { marginTables: [testMarginTable()], funding: fundingAvailable() }));
  const p = result.positions[0];
  assert.equal(p.leverage, "10");
  assert.equal(p.initialMargin, initialMarginFor(p.entryNotional, "10"));
  const reserved = result.events.find(e => e.type === "margin_reserved");
  assert.equal(reserved.payload.initialMargin, p.initialMargin);
  const released = result.events.filter(e => e.type === "margin_released").map(e => e.payload.released);
  assert.equal(released.length, 2);
  const totalReleased = result.ledger.filter(l => l.kind === "margin_release").reduce((acc, l) => acc + BigInt(l.reservedMarginDelta.replace(".", "").replace("-", "")) , 0n);
  assert.ok(totalReleased > 0n);
  assert.equal(result.ledger.at(-1).reservedMarginAfter, "0", "all margin released after close");
  assert.ok(result.events.some(e => e.type === "funding_payment"));
  assertLedgerReconciles(result);
});

// 17
test("open positions are marked at the cutoff with unrealized P&L kept separate", () => {
  const result = runBenchmarkPortfolio(portfolioInput([makeSignal({ id: "a", entryDay: 2 })], { price: i => (i < 10 ? "100" : "120"), cutoffMs: BASE + 20 * D }));
  const p = result.positions[0];
  assert.equal(p.status, "open");
  assert.equal(p.markPrice, "120");
  const mark = result.events.find(e => e.type === "mark_to_market");
  assert.equal(mark.payload.markPrice, "120");
  assert.equal(Number(p.unrealizedGrossPnl).toFixed(6), (20 * Number(p.quantityFilled)).toFixed(6));
  assert.equal(result.summary.realizedNetPnl, "0", "nothing realized while open");
  assert.equal(result.summary.outcomes.completed, 0, "an open position is never a completed win");
  const last = result.valuations.at(-1);
  assert.equal(Number(last.equity).toFixed(6), (100000 + Number(last.unrealizedNetPnl)).toFixed(6));
});

// 18
test("replay of the same inputs and policy is byte-for-byte identical", () => {
  const signals = [
    makeSignal({ id: "a", entryDay: 1, exits: [{ day: 4, ref: "103", qty: "0.5", kind: "partial" }, { day: 6, ref: "88", kind: "stop" }] }),
    makeSignal({ id: "b", entryDay: 2, exits: [{ day: 10, ref: "120", kind: "rule" }] }),
    makeSignal({ id: "c", entryDay: 3, expire: true })
  ];
  const r1 = runBenchmarkPortfolio(portfolioInput(signals));
  const r2 = runBenchmarkPortfolio(portfolioInput([...signals].reverse()));
  assert.deepEqual(r1, r2);
  assert.equal(r1.resultHash, r2.resultHash);
});

// 19, 20
test("Spot positions get no leverage, no margin and never any funding", () => {
  assert.equal(assignLeverage("spot", testPolicy()), null);
  const spotKey = seriesKeyString(seriesFor("BTCUSDT", "spot"));
  const bogusFunding = new Map([[spotKey, { status: "available", coverageStartMs: BASE, coverageEndMs: BASE + 60 * D, rates: [{ fundingTimeMs: BASE + 3 * D, rate: "0.01" }] }]]);
  const result = runBenchmarkPortfolio(portfolioInput([makeSignal({ id: "s", exits: [{ day: 6, ref: "110", kind: "rule" }] })], { funding: bogusFunding }));
  const p = result.positions[0];
  assert.equal(p.leverage, null);
  assert.equal(p.initialMargin, null);
  assert.equal(p.fundingCost, null);
  assert.ok(!result.events.some(e => e.type === "funding_payment" || e.type === "margin_reserved"));
});

// 22
test("25x can never be assigned without an approved calibrated policy", () => {
  assert.throws(() => validateBenchmarkPolicy(testPolicy({ leverage: { linearPerpetual: "25", highProbability25x: "disabled" } })), /25x/);
  assert.throws(() => validateBenchmarkPolicy(testPolicy({ leverage: { linearPerpetual: "10", highProbability25x: "enabled" } })), /25x/);
  assert.throws(() => assignLeverage("linear_perpetual", { ...testPolicy(), leverage: { linearPerpetual: "25", highProbability25x: "disabled" } }), /25x/);
  assert.equal(assignLeverage("linear_perpetual", testPolicy()), "10");
});

// 23
test("leverage changes margin, never fixed-notional P&L", () => {
  const sig = makeSignal({ id: "p", productType: "linear_perpetual", stop: "95", exits: [{ day: 9, ref: "108", kind: "rule" }] });
  const opts = { marginTables: [testMarginTable()], funding: fundingAvailable("0") };
  const at10 = runBenchmarkPortfolio(portfolioInput([sig], opts)).positions[0];
  const at5 = runBenchmarkPortfolio(portfolioInput([sig], { ...opts, policy: testPolicy({ leverage: { linearPerpetual: "5", highProbability25x: "disabled" } }) })).positions[0];
  assert.equal(at10.quantityFilled, at5.quantityFilled);
  assert.equal(at10.realizedGrossPnl, at5.realizedGrossPnl);
  assert.equal(at10.realizedNetPnl, at5.realizedNetPnl);
  assert.equal(Number(at5.initialMargin).toFixed(8), (2 * Number(at10.initialMargin)).toFixed(8));
});

// 24, 25
test("perpetuals without venue margin tiers or funding history are ineligible (fail closed)", () => {
  const sig = makeSignal({ id: "p", productType: "linear_perpetual", exits: [{ day: 9, ref: "108", kind: "rule" }] });
  const noTiers = runBenchmarkPortfolio(portfolioInput([sig], { funding: fundingAvailable() }));
  assert.equal(decisionOf(noTiers, "p").reason, "liquidation_check_unavailable");
  const noFunding = runBenchmarkPortfolio(portfolioInput([sig], { marginTables: [testMarginTable()] }));
  assert.equal(decisionOf(noFunding, "p").reason, "funding_unavailable");
  // Liquidation before the stop is refused rather than silently accepted.
  const wideStop = makeSignal({ id: "w", productType: "linear_perpetual", stop: "50", exits: [{ day: 9, ref: "108", kind: "rule" }] });
  const liq = runBenchmarkPortfolio(portfolioInput([wideStop], { marginTables: [testMarginTable()], funding: fundingAvailable(),
    policy: testPolicy({ sizing: { method: "fixed_notional_fraction", notionalFraction: "0.1" }, maxRiskFractionPerPosition: "0.5" }) }));
  assert.equal(decisionOf(liq, "w").reason, "liquidation_before_stop");
  // Per-signal view: missing funding is not zero.
  assert.equal(noFunding.candidates.length, 1);
  const perSignal = portfolioInput([sig]).candidates[0].trade;
  assert.equal(perSignal.netCompleteness, "costs_missing");
});

// 26, 27
test("missing fee, spread or slippage prevents net results; gross-only is labelled", () => {
  const incomplete = { ...TEST_EXECUTION, slippageBpsPerSide: null };
  assert.equal(costModelFor(incomplete, "binance", "spot"), null);
  assert.equal(costModelFor({ ...TEST_EXECUTION, feeSchedule: [] }, "binance", "spot"), null);
  const result = runBenchmarkPortfolio(portfolioInput([makeSignal({ id: "a" })], { policy: testPolicy({ execution: incomplete }) }));
  assert.equal(decisionOf(result, "a").reason, "costs_unavailable");
  // Per-signal: no cost model → gross only; expectancy and profit factor unavailable.
  const candles = candlesFromCloses(trendCloses());
  const replay = runS05Replay({ runId: "g", candles, config: defaultS05Config("1d"), costs: null, fill: FILL, funding: { status: "not_applicable" },
    window: { startMs: T0, endMs: T0 + candles.length * DAY, label: "all" } });
  const summary = summarizeTrades(replay.trades, T0, T0 + candles.length * DAY);
  assert.equal(summary.basis, "gross_only");
  assert.equal(summary.expectancy, null);
  assert.equal(summary.profitFactor, null);
  assert.notEqual(summary.grossExpectancy, null, "gross figures stay available, labelled gross");
  assert.ok(replay.trades.every(t => t.flags.includes("costs_not_modelled_net_unavailable")));
});

// 28
test("candle-only fills are always labelled approximate", () => {
  assert.throws(() => validateExecutionProfile({ ...TEST_EXECUTION, approximate: false }), /approximate/);
  const result = runBenchmarkPortfolio(portfolioInput([makeSignal({ id: "a" })]));
  assert.equal(result.approximate, true);
  assert.ok(result.positions[0].flags.includes("candle_fill_model_approximate"));
});

// 29
test("a gap through the stop fills at the worse open; same-bar ambiguity assumes the stop", () => {
  const rising = candlesFromCloses(trendCloses(380, 60, 0));
  const base = runS05Replay({ runId: "gap", candles: rising, config: defaultS05Config("1d"), costs: COSTS, fill: FILL, funding: { status: "not_applicable" },
    window: { startMs: T0, endMs: T0 + (rising.length + 1) * DAY, label: "all" } });
  const active = base.signals.find(s => s.view.state === "active");
  assert.ok(active, "fixture leaves an open position");
  const stop = Number(active.view.currentStop);
  const last = rising.at(-1);
  const gapOpen = String(stop - 5);
  const gapCandle = { ...last, openTimeMs: last.closeTimeMs, closeTimeMs: last.closeTimeMs + DAY, open: gapOpen, high: String(stop - 4), low: String(stop - 8), close: String(stop - 6) };
  const gapped = runS05Replay({ runId: "gap", candles: [...rising, gapCandle], config: defaultS05Config("1d"), costs: COSTS, fill: FILL, funding: { status: "not_applicable" },
    window: { startMs: T0, endMs: T0 + (rising.length + 1) * DAY, label: "all" } });
  const trade = gapped.trades.find(t => t.signalId === active.view.issuance.signalId);
  assert.equal(trade.status, "closed");
  assert.ok(trade.flags.includes("stop_gap_fill_at_open"));
  assert.equal(trade.legs.at(-1).referencePrice, gapOpen, "reference is the gapped open, below the stop");
  assert.ok(Number(trade.legs.at(-1).fillPrice) < Number(gapOpen), "costs make the fill worse still");
  // Same candle touches the stop and would also trigger a rule exit: the stop is taken (conservative).
  assert.equal(trade.lifecycleState, "stopped");
});
