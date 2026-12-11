import assert from "node:assert/strict";
import test from "node:test";

import { replaySignalLifecycle } from "../../packages/domain/dist/index.js";
import {
  defaultS05Config,
  evaluateS05,
  reconcileSummary,
  reconcileTrade,
  runS05Replay,
  s05ConfigHash,
  summarizeByGroup,
  summarizeTrades,
  calendarYearPeriod,
  validateS05Config,
  S05ConfigError
} from "../../packages/research/dist/index.js";
import { COSTS, DAY, FILL, T0, candlesFromCloses, choppyDeclineCloses, series, trendCloses } from "../helpers/candles.mjs";

const candles = candlesFromCloses(trendCloses());
const window = { startMs: T0, endMs: T0 + candles.length * DAY, label: "all" };
const replay = (overrides = {}) => runS05Replay({
  runId: "run-test", candles, config: defaultS05Config("1d"), costs: COSTS, fill: FILL,
  funding: { status: "not_applicable" }, window, ...overrides
});

test("S05 components use only prior completed candles (no look-ahead)", () => {
  const config = defaultS05Config("1d");
  const full = evaluateS05(candles, config);
  for (const cut of [361, 385, 400, 430, 470]) {
    const truncated = evaluateS05(candles.slice(0, cut), config);
    assert.deepEqual(truncated.at(-1), full[cut - 1], "evaluation at index " + (cut - 1) + " is unchanged by future candles");
  }
  const i = 400;
  const c5 = full[i].components.find(component => component.lookback === 5);
  const priorCloses = candles.slice(i - 5, i).map(c => Number(c.close));
  assert.equal(Number(c5.channelHigh), Math.max(...priorCloses), "channel excludes the current candle");
  assert.equal(Number(c5.channelLow), Math.min(...priorCloses));
});

test("S05 is deterministic, exposes each component and versions its configuration", () => {
  const config = defaultS05Config("1d");
  assert.deepEqual(evaluateS05(candles, config), evaluateS05(candles, config));
  const evaluation = evaluateS05(candles, config)[420];
  assert.equal(evaluation.components.length, 9);
  assert.deepEqual(evaluation.components.map(c => c.lookback), [5, 10, 20, 30, 60, 90, 150, 250, 360]);
  assert.equal(evaluation.longCount, evaluation.components.filter(c => c.state === "long").length);
  assert.equal(evaluation.score, (evaluation.longCount / 9).toFixed(12).replace(/0+$/u, "").replace(/\.$/u, ""));
  const hash = s05ConfigHash(config);
  assert.match(hash, /^[0-9a-f]{64}$/u);
  assert.equal(s05ConfigHash({ ...config }), hash);
  assert.notEqual(s05ConfigHash({ ...config, entryScoreThreshold: "0.6" }), hash);
  assert.equal(evaluateS05(candles, config)[100].status, "not_ready", "360-candle component needs warm-up");
  assert.throws(() => validateS05Config({ ...config, timeframe: "1h" }), S05ConfigError);
  assert.throws(() => validateS05Config({ ...config, exitScoreThreshold: "0.5" }), S05ConfigError);
});

test("replay: identical inputs give identical results; manifest pins data and configuration", () => {
  const a = replay();
  const b = replay();
  assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
  assert.equal(a.manifest.configHash, s05ConfigHash(defaultS05Config("1d")));
  assert.equal(a.manifest.dataSnapshot.candleCount, candles.length);
  assert.ok(a.trades.length >= 1, "the fixture trend produces at least one signal");
});

test("forward replay issues an eligible signal on the latest completed candle before the next candle is available", () => {
  const full = replay();
  const expected = full.signals[0];
  const sourceIndex = candles.findIndex(c => c.openTimeMs === expected.view.issuance.sourceCandleOpenTimeMs);
  assert.ok(sourceIndex > 0);
  const source = candles[sourceIndex];
  const prefix = candles.slice(0, sourceIndex + 1);
  const pending = runS05Replay({
    runId: "run-test", candles: prefix, config: defaultS05Config("1d"), costs: COSTS, fill: FILL,
    funding: { status: "not_applicable" },
    window: { startMs: window.startMs, endMs: source.closeTimeMs + 1, label: "forward_shadow" },
    allowPendingFinalSignal: true
  });
  const signal = pending.signals.find(s => s.view.issuance.sourceCandleOpenTimeMs === source.openTimeMs);
  assert.ok(signal, "latest completed candle decision is issued without waiting for the next candle to close");
  assert.deepEqual(signal.view.issuance, expected.view.issuance, "issuance identity remains deterministic");
  assert.equal(signal.events.length, 0, "entry remains pending until the next candle open is available");
  const trade = pending.trades.find(t => t.signalId === signal.view.issuance.signalId);
  assert.equal(trade.status, "not_filled", "pending entry is not falsely marked as filled");
  const completed = runS05Replay({
    runId: "run-test", candles: candles.slice(0, sourceIndex + 2), config: defaultS05Config("1d"), costs: COSTS, fill: FILL,
    funding: { status: "not_applicable" },
    window: { startMs: window.startMs, endMs: candles[sourceIndex + 1].closeTimeMs + 1, label: "forward_shadow" },
    allowPendingFinalSignal: true
  });
  const filled = completed.signals.find(s => s.view.issuance.sourceCandleOpenTimeMs === source.openTimeMs);
  assert.deepEqual(filled.view.issuance, signal.view.issuance);
  assert.equal(filled.events[0].type, "entry_filled");
  assert.equal(filled.events[0].referencePrice, candles[sourceIndex + 1].open);
});

test("replay never fills on the signal candle and uses no future observations", () => {
  const result = replay();
  const first = result.signals[0];
  const entry = first.events.find(e => e.type === "entry_filled");
  const source = candles.find(c => c.openTimeMs === first.view.issuance.sourceCandleOpenTimeMs);
  const next = candles.find(c => c.openTimeMs === source.closeTimeMs);
  assert.equal(entry.referencePrice, next.open, "entry reference is the NEXT candle's open");
  assert.ok(entry.occurredAtMs > source.closeTimeMs, "entry occurs after the decision became observable");
  // Truncating data after the entry must not change the issuance or entry.
  const cutIndex = candles.indexOf(next) + 1;
  const truncated = runS05Replay({ runId: "run-test", candles: candles.slice(0, cutIndex + 1), config: defaultS05Config("1d"), costs: COSTS, fill: FILL, funding: { status: "not_applicable" }, window });
  assert.deepEqual(truncated.signals[0].view.issuance, first.view.issuance);
  assert.deepEqual(truncated.signals[0].events[0], first.events[0]);
});

test("ledger reconciles with the replayed lifecycle; costs are accounted for", () => {
  const result = replay();
  for (const [index, trade] of result.trades.entries()) {
    reconcileTrade(trade);
    const rebuilt = replaySignalLifecycle(result.signals[index].view.issuance, result.signals[index].events);
    assert.equal(rebuilt.state, trade.lifecycleState);
    assert.equal(rebuilt.closedQuantity, trade.closedQuantity);
  }
  const closed = result.trades.find(t => t.status === "closed");
  assert.ok(closed, "fixture contains a completed trade");
  assert.ok(Number(closed.fees) > 0 && Number(closed.spreadCost) > 0 && Number(closed.slippageCost) > 0);
  assert.ok(Number(closed.realizedNetPnl) < Number(closed.realizedGrossPnl), "net is below gross after costs");
  assert.ok(Number(closed.entryFillPrice) > Number(closed.entryReferencePrice), "buy fill pays spread and slippage");
  assert.ok(closed.flags.includes("costs_are_assumptions"));
});

test("without a cost model net results are unavailable, never zero-cost", () => {
  const result = replay({ costs: null });
  const closed = result.trades.find(t => t.status === "closed");
  assert.equal(closed.realizedNetPnl, null);
  assert.equal(closed.netReturn, null);
  assert.ok(closed.flags.includes("costs_not_modelled_net_unavailable"));
  assert.equal(summarizeTrades(result.trades, window.startMs, window.endMs).basis, "gross_only");
});

test("spot has no funding; perpetual funding is never fabricated", () => {
  const spot = replay();
  assert.ok(spot.trades.every(t => t.fundingStatus === "not_applicable" && t.fundingCost === null && t.leverage === null));
  assert.throws(() => replay({ funding: { status: "available", coverageStartMs: 0, coverageEndMs: Infinity, rates: [] } }), /Spot/);
  const perpCandles = candlesFromCloses(trendCloses(), { seriesKey: series({ productType: "linear_perpetual" }) });
  const perp = runS05Replay({ runId: "perp", candles: perpCandles, config: defaultS05Config("1d"), costs: COSTS, fill: FILL, funding: { status: "not_applicable" }, window });
  const trade = perp.trades.find(t => t.status === "closed");
  assert.equal(trade.fundingStatus, "unavailable");
  assert.equal(trade.fundingCost, null);
  assert.ok(trade.flags.includes("funding_unavailable_not_applied"));
  assert.equal(trade.leverage.declaredLeverage, "10");
  assert.equal(trade.leverage.liquidationCheck, "not_evaluated_venue_margin_tiers_unavailable");
  // With funding available, cost is applied from the series' own rates.
  const rates = perpCandles.map(c => ({ fundingTimeMs: c.openTimeMs + 8 * 3_600_000, rate: "0.0001" }));
  const funded = runS05Replay({ runId: "perp", candles: perpCandles, config: defaultS05Config("1d"), costs: COSTS, fill: FILL, window,
    funding: { status: "available", coverageStartMs: T0, coverageEndMs: T0 + perpCandles.length * DAY, rates,
      evidence: { seriesId: "candle-fallback-fixture", entitlementId: "fixture-entitlement", metadataEntitlementId: "fixture-metadata",
        intervalMinutes: 480, metadataSnapshotId: "fixture-metadata", metadataFetchedAtMs: T0,
        metadataSourceEndpoint: "https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=BTCUSDT",
        metadataPayloadSha256: "c".repeat(64), rateCount: rates.length, markPriceCount: 0,
        rateSha256: "d".repeat(64), pageSha256s: ["e".repeat(64)], sourceRefs: ["fixture:funding"] } } });
  const fundedTrade = funded.trades.find(t => t.status === "closed");
  assert.ok(Number(fundedTrade.fundingCost) > 0);
  reconcileTrade(fundedTrade);

  // An exchange settlement mark price must replace the approximate candle price.
  const markedRates = rates.map(rate => ({ ...rate, markPrice: "1" }));
  const marked = runS05Replay({ runId: "perp-marked", candles: perpCandles, config: defaultS05Config("1d"), costs: COSTS, fill: FILL, window,
    funding: { status: "available", coverageStartMs: T0, coverageEndMs: T0 + perpCandles.length * DAY, rates: markedRates,
      evidence: { seriesId: "mark-price-fixture", entitlementId: "mark-price-entitlement", metadataEntitlementId: null,
        intervalMinutes: 480, metadataSnapshotId: null, metadataFetchedAtMs: null, metadataSourceEndpoint: null,
        metadataPayloadSha256: null, rateCount: markedRates.length, markPriceCount: markedRates.length,
        rateSha256: "a".repeat(64), pageSha256s: ["b".repeat(64)], sourceRefs: ["fixture:mark-price"] } } });
  const markedTrade = marked.trades.find(t => t.status === "closed");
  assert.ok(Math.abs(Number(markedTrade.fundingCost)) < Math.abs(Number(fundedTrade.fundingCost)),
    "exchange settlement mark price must override the candle-price approximation");
  // Missing funding is never zero: no net result without funding (defect fixed in vie-shadow-sim-v2).
  assert.equal(trade.netCompleteness, "funding_missing");
  assert.equal(trade.realizedNetPnl, null);
  assert.equal(trade.netReturn, null);
  assert.ok(trade.flags.includes("net_unavailable_funding_missing"));
  assert.equal(summarizeTrades(perp.trades, window.startMs, window.endMs).basis, "gross_only");
  assert.equal(summarizeTrades(perp.trades, window.startMs, window.endMs).expectancy, null, "no net expectancy without funding");
  // The fills-and-fees-only diagnostic matches across both runs; funding is then the only difference.
  assert.equal(fundedTrade.netCompleteness, "complete");
  assert.equal(fundedTrade.realizedNetExcludingFundingPnl, trade.realizedNetExcludingFundingPnl);
  assert.ok(Number(fundedTrade.realizedNetPnl) < Number(fundedTrade.realizedNetExcludingFundingPnl));
});

test("realized and unrealized results stay separate; open trades are not counted as completed", () => {
  const cut = { startMs: T0, endMs: T0 + 420 * DAY, label: "cut" };
  const result = replay({ window: cut });
  const open = result.trades.filter(t => t.status === "open");
  assert.equal(open.length, 1, "the trend is still in progress at the cutoff");
  assert.equal(open[0].grossReturn, null);
  assert.ok(open[0].unrealizedGrossPnl !== null && open[0].markPrice !== null);
  assert.equal(open[0].realizedGrossPnl, "0");
  const summary = summarizeTrades(result.trades, cut.startMs, cut.endMs);
  assert.equal(summary.open, 1);
  assert.equal(summary.completed + summary.open + summary.notFilled, summary.signals);
  assert.ok(Number(summary.openUnrealizedGrossPnlSum) !== 0);
});

test("a missing entry candle expires the signal instead of filling at a later price", () => {
  const result = replay();
  const sourceOpen = result.signals[0].view.issuance.sourceCandleOpenTimeMs;
  const holed = candles.filter(c => c.openTimeMs !== sourceOpen + DAY);
  const gap = runS05Replay({ runId: "gap", candles: holed, config: defaultS05Config("1d"), costs: COSTS, fill: FILL, funding: { status: "not_applicable" }, window });
  const signal = gap.signals.find(s => s.view.issuance.sourceCandleOpenTimeMs === sourceOpen);
  assert.equal(signal.view.state, "expired");
  assert.equal(signal.view.terminalReason, "entry_candle_unavailable_data_gap");
  const trade = gap.trades.find(t => t.signalId === signal.view.issuance.signalId);
  assert.equal(trade.status, "not_filled");
  assert.ok(gap.diagnostics.gapsInWindow >= 1);
});

test("partial exits and trailing stops flow through the lifecycle and reconcile", () => {
  const config = { ...defaultS05Config("1d"), entryScoreThreshold: "0.6", exitScoreThreshold: "0.1", stop: { source: "low", lookback: 60, trailing: true }, partialExits: [{ scoreAtOrBelow: "0.45", fractionOfOriginal: "0.5" }] };
  const choppy = candlesFromCloses(choppyDeclineCloses());
  const result = runS05Replay({ runId: "partial", candles: choppy, config, costs: COSTS, fill: FILL, funding: { status: "not_applicable" }, window: { startMs: T0, endMs: T0 + choppy.length * DAY, label: "all" } });
  const withPartial = result.signals.find(s => s.events.some(e => e.type === "partial_exit"));
  assert.ok(withPartial, "fixture produces a partial exit");
  assert.ok(withPartial.events.some(e => e.type === "stop_adjusted"), "trailing stop was tightened");
  const trade = result.trades.find(t => t.signalId === withPartial.view.issuance.signalId);
  reconcileTrade(trade);
  assert.deepEqual(trade.legs.map(l => l.kind), ["entry", "partial_exit", "final_exit"]);
  assert.equal(trade.closedQuantity, "1");
  const stops = withPartial.events.filter(e => e.type === "stop_adjusted").map(e => Number(e.newStop));
  assert.deepEqual(stops, [...stops].sort((a, b) => a - b), "stops only tighten");
});

test("aggregate metrics reconcile with the underlying trades and never pool series", () => {
  const a = replay();
  const bybit = runS05Replay({ runId: "bybit", candles: candlesFromCloses(trendCloses(), { seriesKey: series({ venue: "bybit" }) }), config: defaultS05Config("1d"), costs: COSTS, fill: FILL, funding: { status: "not_applicable" }, window });
  const all = [...a.trades, ...bybit.trades];
  const groups = summarizeByGroup(all, calendarYearPeriod);
  assert.ok(groups.length >= 2);
  assert.ok(groups.every(g => g.key.venue === "binance" || g.key.venue === "bybit"));
  for (const group of groups) {
    const members = all.filter(t => t.venue === group.key.venue && calendarYearPeriod(t).label === group.key.period);
    reconcileSummary(group.summary, members);
    assert.equal(group.summary.sampleAdequacy, "statistically_insufficient");
  }
});

test("S05 refuses mixed series input (no cross-exchange or cross-product blending)", () => {
  const mixed = candles.map((c, i) => (i === 200 ? { ...c, series: series({ venue: "bybit" }) } : c));
  assert.throws(() => evaluateS05(mixed, defaultS05Config("1d")), /exactly one series/);
  const product = candles.map((c, i) => (i === 200 ? { ...c, series: series({ productType: "linear_perpetual" }) } : c));
  assert.throws(() => evaluateS05(product, defaultS05Config("1d")), /exactly one series/);
});
