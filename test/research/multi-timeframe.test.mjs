import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MULTI_TIMEFRAME_TRADE_PLAN,
  validateMultiTimeframeDecisionInput,
  validateMultiTimeframeTradePlan
} from "../../packages/research/dist/index.js";
import { resampleFiveMinuteCandles, CANDLE_RESAMPLER_VERSION } from "../../packages/domain/dist/index.js";

const FIVE = 300_000;
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
function five(openTimeMs, index) {
  const price = String(100 + index);
  return {
    series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "5m" },
    openTimeMs, closeTimeMs: openTimeMs + FIVE,
    open: price, high: String(101 + index), low: String(99 + index), close: price,
    baseVolume: "100", quoteVolume: "10000", tradeCount: 10,
    isFinal: true, source: "exchange:binance:spot"
  };
}
function hourly(openTimeMs) {
  return {
    series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" },
    openTimeMs, closeTimeMs: openTimeMs + 60 * 60 * 1000,
    open: "100", high: "110", low: "90", close: "105",
    baseVolume: "1000", quoteVolume: "100000", tradeCount: 100,
    isFinal: true, source: "derived:" + CANDLE_RESAMPLER_VERSION
  };
}

test("default trade plan uses 15m decisions and 5m execution bars", () => {
  assert.deepEqual(DEFAULT_MULTI_TIMEFRAME_TRADE_PLAN, {
    primaryDecisionTimeframe: "15m",
    contextTimeframes: [],
    executionTimeframe: "5m"
  });
});

test("plan requires explicit declaration of primary and context timeframes", () => {
  assert.throws(() => validateMultiTimeframeTradePlan({
    primaryDecisionTimeframe: "15m", contextTimeframes: ["1h"], executionTimeframe: "5m"
  }, ["15m"]), /context timeframe must be declared/u);
  assert.throws(() => validateMultiTimeframeTradePlan({
    primaryDecisionTimeframe: "1m", contextTimeframes: [], executionTimeframe: "5m"
  }, ["1m"]), /Trade timeframe must be one of/u);
  assert.throws(() => validateMultiTimeframeTradePlan({
    primaryDecisionTimeframe: "15m", contextTimeframes: [], executionTimeframe: "1m"
  }, ["15m"]), /fixed at 5m/u);
});

test("15m decision bars and declared 1h context validate without look-ahead", () => {
  const base = Array.from({ length: 3 }, (_, i) => five(T0 + i * FIVE, i));
  const decision = resampleFiveMinuteCandles(base, "15m").candles[0];
  const plan = { primaryDecisionTimeframe: "15m", contextTimeframes: ["1h"], executionTimeframe: "5m" };
  const validated = validateMultiTimeframeDecisionInput({
    plan,
    declaredTradeTimeframes: ["5m", "15m", "1h"],
    decisionCandle: decision,
    contextCandles: { "1h": [hourly(T0 - 60 * 60 * 1000)] }
  });
  assert.equal(validated.decisionTimeMs, T0 + 15 * 60_000);
  assert.equal(validated.contextCandles["1h"].length, 1);
});

test("multi-timeframe validator blocks future, stale, gapped, mixed-series and wrong-lineage context", () => {
  const base = Array.from({ length: 3 }, (_, i) => five(T0 + i * FIVE, i));
  const decision = resampleFiveMinuteCandles(base, "15m").candles[0];
  const plan = { primaryDecisionTimeframe: "15m", contextTimeframes: ["1h"], executionTimeframe: "5m" };
  const old = hourly(T0 - 2 * 60 * 60 * 1000);
  const future = hourly(T0);
  assert.throws(() => validateMultiTimeframeDecisionInput({
    plan, declaredTradeTimeframes: ["15m", "1h"], decisionCandle: decision, contextCandles: { "1h": [old] }
  }), /stale at the decision/u);
  assert.throws(() => validateMultiTimeframeDecisionInput({
    plan, declaredTradeTimeframes: ["15m", "1h"], decisionCandle: decision, contextCandles: { "1h": [future] }
  }), /Future context candle/u);
  assert.throws(() => validateMultiTimeframeDecisionInput({
    plan, declaredTradeTimeframes: ["15m", "1h"], decisionCandle: decision, contextCandles: {
      "1h": [{ ...hourly(T0 - 60 * 60 * 1000), source: "exchange:native" }]
    }
  }), /exact five-minute resampler lineage/u);
  assert.throws(() => validateMultiTimeframeDecisionInput({
    plan, declaredTradeTimeframes: ["15m", "1h"], decisionCandle: decision, contextCandles: {
      "1h": [{ ...hourly(T0 - 60 * 60 * 1000), series: { venue: "bybit", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" } }]
    }
  }), /match the decision venue/u);
});


test("replay runtime binds context evaluation to the registered strategy plan", async () => {
  const {
    defineResearchStrategy,
    defineReplayStrategyRuntime
  } = await import("../../packages/research/dist/index.js");
  const { s05ResearchStrategy } = await import("../../packages/research/dist/index.js");
  const { TRADE_TIMEFRAMES } = await import("../../packages/domain/dist/index.js");
  const baseDefinition = defineResearchStrategy({
    ...s05ResearchStrategy,
    strategyId: "VIE-MTF-RUNTIME",
    strategyVersion: "intraday-v1",
    supportedTimeframes: [...TRADE_TIMEFRAMES],
    tradeTimeframes: [...TRADE_TIMEFRAMES],
    multiTimeframePlan: {
      primaryDecisionTimeframe: "15m",
      contextTimeframes: ["1h"],
      executionTimeframe: "5m"
    },
    validateConfig: candidate => candidate,
    configHash: () => "e".repeat(64),
    timeframe: config => config.timeframe,
    evaluateWithContext: input => ({
      sourceCandleOpenTimeMs: input.decisionCandle.openTimeMs,
      contextHourOpenTimeMs: input.contextCandles["1h"].at(-1).openTimeMs
    }),
    registration: () => ({
      strategyId: "VIE-MTF-RUNTIME",
      strategyVersion: "intraday-v1",
      description: "Runtime context contract test",
      ruleSpecification: {},
      parameterSpecification: {}
    })
  });
  const runtime = defineReplayStrategyRuntime(baseDefinition, () => ({ action: "no_entry", reason: "context contract" }));
  const decisionCandle = resampleFiveMinuteCandles(
    Array.from({ length: 3 }, (_, i) => five(T0 + i * FIVE, i)), "15m"
  ).candles[0];
  const result = runtime.evaluateWithContext({
    decisionCandle,
    contextCandles: { "1h": [hourly(T0 - 60 * 60 * 1000)] }
  }, { strategyId: "VIE-MTF-RUNTIME", version: "intraday-v1", timeframe: "15m" });
  assert.equal(result.sourceCandleOpenTimeMs, decisionCandle.openTimeMs);
  assert.equal(result.contextHourOpenTimeMs, T0 - 60 * 60 * 1000);
  assert.throws(() => runtime.evaluate([], {
    strategyId: "VIE-MTF-RUNTIME", version: "intraday-v1", timeframe: "15m"
  }), /must use evaluateWithContext/u);
  assert.throws(() => runtime.evaluateWithContext({
    decisionCandle,
    contextCandles: { "1h": [hourly(T0)] }
  }, { strategyId: "VIE-MTF-RUNTIME", version: "intraday-v1", timeframe: "15m" }), /Future context candle/u);
});

test("a context-enabled strategy cannot omit its context evaluator", async () => {
  const { defineResearchStrategy } = await import("../../packages/research/dist/index.js");
  const { s05ResearchStrategy } = await import("../../packages/research/dist/index.js");
  const { TRADE_TIMEFRAMES } = await import("../../packages/domain/dist/index.js");
  assert.throws(() => defineResearchStrategy({
    ...s05ResearchStrategy,
    strategyId: "VIE-MTF-NO-EVALUATOR",
    strategyVersion: "intraday-v1",
    supportedTimeframes: [...TRADE_TIMEFRAMES],
    tradeTimeframes: [...TRADE_TIMEFRAMES],
    multiTimeframePlan: {
      primaryDecisionTimeframe: "15m",
      contextTimeframes: ["1h"],
      executionTimeframe: "5m"
    }
  }), /must implement evaluateWithContext/u);
});
