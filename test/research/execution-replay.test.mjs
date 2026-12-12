import assert from "node:assert/strict";
import test from "node:test";
import { simulateIntradayMarketOrder, DEFAULT_FILL_MODEL } from "../../packages/research/dist/index.js";
import { resampleFiveMinuteCandles, CANDLE_RESAMPLER_VERSION } from "../../packages/domain/dist/index.js";

const FIVE = 300_000;
const T0 = Date.UTC(2026, 0, 1);
function bar(openTimeMs, index, overrides = {}) {
  const price = String(100 + index);
  return {
    series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "5m" },
    openTimeMs, closeTimeMs: openTimeMs + FIVE,
    open: price, high: String(102 + index), low: String(99 + index), close: String(101 + index),
    baseVolume: "100", quoteVolume: "10000", tradeCount: 100,
    isFinal: true, source: "exchange:binance:spot", ...overrides
  };
}
const costs = {
  version: "cost-test-v1", source: "assumption", label: "explicit deterministic fixture",
  feeBpsPerSide: "10", halfSpreadBps: "2", slippageBpsPerSide: "3"
};
function order(overrides = {}) {
  return { orderId: "order-1", side: "buy", quantity: "8", maxParticipationRate: "0.05", maxExecutionCandles: 3, ...overrides };
}

test("execution uses only future 5m opens after decision close plus latency", () => {
  const decision = resampleFiveMinuteCandles([bar(T0, 0), bar(T0 + FIVE, 1), bar(T0 + 2 * FIVE, 2)], "15m").candles[0];
  const candles = [bar(T0 + 3 * FIVE, 3), bar(T0 + 4 * FIVE, 4)];
  const result = simulateIntradayMarketOrder({
    decisionCandle: decision,
    executionCandles: candles,
    order: order({ quantity: "4", maxParticipationRate: "0.1" }),
    latencyMs: 60_000,
    costs
  });
  assert.equal(result.firstEligibleExecutionOpenTimeMs, T0 + 4 * FIVE);
  assert.equal(result.fills.length, 1);
  assert.equal(result.fills[0].candleOpenTimeMs, T0 + 4 * FIVE);
  assert.equal(result.fills[0].referencePrice, "104");
  assert.equal(result.status, "filled");
  assert.equal(result.filledQuantity, "4");
  assert.equal(result.fillCostBreakdownAvailable, true);
  assert.equal(result.fees, "0.416208");
});

test("execution models bounded partial fills against declared 5m participation caps", () => {
  const decision = resampleFiveMinuteCandles([bar(T0, 0), bar(T0 + FIVE, 1), bar(T0 + 2 * FIVE, 2)], "15m").candles[0];
  const candles = [bar(T0 + 3 * FIVE, 3), bar(T0 + 4 * FIVE, 4)];
  const result = simulateIntradayMarketOrder({
    decisionCandle: decision, executionCandles: candles,
    order: order({ quantity: "15", maxParticipationRate: "0.05", maxExecutionCandles: 2 }),
    latencyMs: 0, costs
  });
  assert.equal(result.fills.length, 2);
  assert.equal(result.filledQuantity, "10");
  assert.equal(result.remainingQuantity, "5");
  assert.equal(result.status, "partial_fill_cancelled");
});

test("execution fails closed on missing 5m bars and never jumps across gaps", () => {
  const decision = resampleFiveMinuteCandles([bar(T0, 0), bar(T0 + FIVE, 1), bar(T0 + 2 * FIVE, 2)], "15m").candles[0];
  const result = simulateIntradayMarketOrder({
    decisionCandle: decision,
    executionCandles: [bar(T0 + 5 * FIVE, 5)],
    order: order(),
    latencyMs: 0,
    costs
  });
  assert.equal(result.status, "blocked_gap");
  assert.equal(result.fills.length, 0);
  assert.equal(result.remainingQuantity, "8");
});

test("zero-volume execution window produces no fill; missing costs remain explicitly unavailable", () => {
  const decision = resampleFiveMinuteCandles([bar(T0, 0), bar(T0 + FIVE, 1), bar(T0 + 2 * FIVE, 2)], "15m").candles[0];
  const result = simulateIntradayMarketOrder({
    decisionCandle: decision,
    executionCandles: [bar(T0 + 3 * FIVE, 3, { baseVolume: "0" })],
    order: order(),
    latencyMs: 0,
    costs: null
  });
  assert.equal(result.status, "no_fill");
  assert.equal(result.fills.length, 0);
  assert.equal(result.fillCostBreakdownAvailable, false);
  assert.equal(result.fees, null);
  assert.ok(result.flags.includes("fill-cost-breakdown-unavailable"));
});

test("execution refuses 1m decision data, derived 5m decision data and pre-aggregated execution candles", () => {
  const decision = resampleFiveMinuteCandles([bar(T0, 0), bar(T0 + FIVE, 1), bar(T0 + 2 * FIVE, 2)], "15m").candles[0];
  const wrongExecution = { ...bar(T0 + 3 * FIVE, 3), series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "15m" }, closeTimeMs: T0 + 6 * FIVE, source: "derived:" + CANDLE_RESAMPLER_VERSION };
  assert.throws(() => simulateIntradayMarketOrder({
    decisionCandle: { ...decision, series: { ...decision.series, timeframe: "1m" }, closeTimeMs: decision.openTimeMs + 60_000 },
    executionCandles: [bar(T0 + 3 * FIVE, 3)], order: order(), latencyMs: 0, costs
  }), /Trade timeframe/u);
  assert.throws(() => simulateIntradayMarketOrder({
    decisionCandle: { ...bar(T0 + 2 * FIVE, 2), source: "derived:" + CANDLE_RESAMPLER_VERSION },
    executionCandles: [bar(T0 + 3 * FIVE, 3)],
    order: order(), latencyMs: 0, costs
  }), /5m decision candles must retain raw canonical source lineage/u);
  assert.throws(() => simulateIntradayMarketOrder({
    decisionCandle: decision, executionCandles: [wrongExecution],
    order: order(), latencyMs: 0, costs
  }), /only 5m candles/u);
});
