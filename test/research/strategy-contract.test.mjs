import assert from "node:assert/strict";
import test from "node:test";

import {
  createResearchStrategyRegistry,
  defaultS05Config,
  defineResearchStrategy,
  evaluateS05,
  s05ConfigHash,
  s05ResearchStrategy,
  validateResearchStrategyConfig,
  validateResearchStrategyTradingConfig
} from "../../packages/research/dist/index.js";
import { DAY, T0, candlesFromCloses, series, trendCloses } from "../helpers/candles.mjs";

test("S05 adapter preserves legacy config hashes and deterministic evaluations", () => {
  const config = defaultS05Config("1d");
  const validated = validateResearchStrategyConfig(s05ResearchStrategy, config);
  const candles = candlesFromCloses(trendCloses(), { seriesKey: series({ timeframe: "1d" }) });

  assert.deepEqual(validated, config);
  assert.equal(s05ResearchStrategy.strategyId, config.strategyId);
  assert.equal(s05ResearchStrategy.strategyVersion, config.version);
  assert.equal(s05ResearchStrategy.timeframe(config), "1d");
  assert.equal(s05ResearchStrategy.configHash(config), s05ConfigHash(config));
  assert.deepEqual(s05ResearchStrategy.evaluate(candles, config), evaluateS05(candles, config));
  assert.deepEqual(s05ResearchStrategy.evaluate(candles, config), s05ResearchStrategy.evaluate(candles, config));
});

test("S05 registration preserves its historical rule and parameter specifications", () => {
  const config = defaultS05Config("1d");
  const registration = s05ResearchStrategy.registration(config);

  assert.equal(registration.strategyId, "VIE-S05");
  assert.equal(registration.strategyVersion, "s05-v1");
  assert.match(registration.description, /research only/u);
  assert.equal(registration.ruleSpecification.score, "fraction of components long (agreement, not probability)");
  assert.equal(registration.ruleSpecification.components, "per-lookback channel over prior completed candles; breakout entry; trailing midline/lower-channel exit");
  assert.deepEqual(registration.parameterSpecification.researchLookbackFamily, [5, 10, 20, 30, 60, 90, 150, 250, 360]);
  assert.equal(registration.parameterSpecification.identifiedBy, "config_hash");
});

test("strategy contract refuses config identity mismatches before evaluation", () => {
  const base = defaultS05Config("1d");

  assert.throws(
    () => validateResearchStrategyConfig(s05ResearchStrategy, { ...base, version: "test-v2" }),
    /does not match definition/u
  );
  assert.throws(
    () => validateResearchStrategyConfig(s05ResearchStrategy, { ...base, strategyId: "VIE-S01" }),
    /strategyId must be VIE-S05/u
  );
  assert.throws(
    () => validateResearchStrategyConfig(s05ResearchStrategy, { ...base, timeframe: "1h" }),
    /S05 research timeframes/u
  );
});

test("registry resolves exact strategy versions and lists entries deterministically", () => {
  const registry = createResearchStrategyRegistry([s05ResearchStrategy]);
  const found = registry.get("VIE-S05", "s05-v1");

  assert.equal(found, s05ResearchStrategy);
  assert.equal(registry.get("VIE-S05", "test-v2"), undefined);
  assert.deepEqual(registry.list(), [{
    strategyId: "VIE-S05",
    strategyVersion: "s05-v1",
    description: s05ResearchStrategy.description,
    supportedTimeframes: ["1d", "4h"]
  }]);
  assert.throws(() => registry.register(s05ResearchStrategy), /already registered/u);
});

test("registry can hold distinct versions without silently overwriting an existing version", () => {
  // Generic registry mechanics with a test-only version; S05 itself is discontinued (ADR 0018).
  const nextVersion = defineResearchStrategy({
    ...s05ResearchStrategy,
    strategyVersion: "test-v2"
  });
  const registry = createResearchStrategyRegistry([s05ResearchStrategy, nextVersion]);

  assert.equal(registry.list().length, 2);
  assert.equal(registry.get("VIE-S05", "s05-v1"), s05ResearchStrategy);
  assert.equal(registry.get("VIE-S05", "test-v2"), nextVersion);
});

test("strategy definitions reject malformed identity and ambiguous timeframes", () => {
  assert.throws(
    () => defineResearchStrategy({ ...s05ResearchStrategy, strategyId: "vie s05" }),
    /uppercase identifier/u
  );
  assert.throws(
    () => defineResearchStrategy({ ...s05ResearchStrategy, supportedTimeframes: ["1d", "1d"] }),
    /must be unique/u
  );
  assert.throws(
    () => defineResearchStrategy({ ...s05ResearchStrategy, supportedTimeframes: [] }),
    /at least one/u
  );
});

test("S05 evaluation through the contract remains single-series and point-in-time", () => {
  const config = validateResearchStrategyConfig(s05ResearchStrategy, defaultS05Config("1d"));
  const candles = candlesFromCloses(trendCloses(), { seriesKey: series({ timeframe: "1d" }) });
  const full = s05ResearchStrategy.evaluate(candles, config);
  const cutoff = 430;
  const prefix = candles.slice(0, cutoff);
  const partial = s05ResearchStrategy.evaluate(prefix, config);

  assert.deepEqual(partial.at(-1), full[cutoff - 1]);
  assert.equal(prefix.at(-1).openTimeMs, T0 + (cutoff - 1) * DAY);
  assert.throws(
    () => s05ResearchStrategy.evaluate(
      candles.map((candle, index) => index === 200
        ? { ...candle, series: series({ venue: "bybit", timeframe: "1d" }) }
        : candle),
      config
    ),
    /exactly one series/u
  );
});

test("trade-capable strategy defaults to a 15m primary decision and requires an explicit plan", async () => {
  const { defineResearchStrategy, validateResearchStrategyTradingConfig, DEFAULT_MULTI_TIMEFRAME_TRADE_PLAN } = await import("../../packages/research/dist/index.js");
  const { TRADE_TIMEFRAMES } = await import("../../packages/domain/dist/index.js");
  const definition = defineResearchStrategy({
    ...s05ResearchStrategy,
    strategyId: "VIE-TF-TEST",
    strategyVersion: "intraday-v1",
    supportedTimeframes: [...TRADE_TIMEFRAMES, "1m", "4h", "1d"],
    tradeTimeframes: [...TRADE_TIMEFRAMES],
    multiTimeframePlan: DEFAULT_MULTI_TIMEFRAME_TRADE_PLAN,
    validateConfig: (candidate) => candidate,
    configHash: () => "a".repeat(64),
    timeframe: (config) => config.timeframe,
    registration: () => ({
      strategyId: "VIE-TF-TEST",
      strategyVersion: "intraday-v1",
      description: "Intraday timeframe policy test",
      ruleSpecification: {},
      parameterSpecification: {}
    })
  });
  const accepted = { strategyId: "VIE-TF-TEST", version: "intraday-v1", timeframe: "15m" };
  assert.deepEqual(validateResearchStrategyTradingConfig(definition, accepted), accepted);
  for (const timeframe of ["1m", "5m", "10m", "30m", "45m", "1h", "4h", "1d"]) {
    const config = { ...accepted, timeframe };
    assert.throws(() => validateResearchStrategyTradingConfig(definition, config), /restricted to 5m|primary decision timeframe/u);
  }
});

test("trade-capable strategies must declare an explicit multi-timeframe plan", async () => {
  const { defineResearchStrategy } = await import("../../packages/research/dist/index.js");
  const { TRADE_TIMEFRAMES } = await import("../../packages/domain/dist/index.js");
  assert.throws(() => defineResearchStrategy({
    ...s05ResearchStrategy,
    strategyId: "VIE-TF-NO-PLAN",
    strategyVersion: "intraday-v1",
    supportedTimeframes: [...TRADE_TIMEFRAMES],
    tradeTimeframes: [...TRADE_TIMEFRAMES]
  }), /explicit multi-timeframe plan/u);
});

test("legacy strategies without a trade allowlist cannot pass the trade-config gate", () => {
  assert.throws(
    () => validateResearchStrategyTradingConfig(s05ResearchStrategy, defaultS05Config("1d")),
    /restricted to 5m/u
  );
});

test("strategy definitions reject 1m and higher-than-1h trade allowlist entries", () => {
  assert.throws(
    () => defineResearchStrategy({
      ...s05ResearchStrategy,
      tradeTimeframes: ["1m", "4h"],
      multiTimeframePlan: { primaryDecisionTimeframe: "5m", contextTimeframes: [], executionTimeframe: "5m" }
    }),
    /allowlist/u
  );
});


test("generic replay runtime defaults to the intraday trade gate", async () => {
  const { defineReplayStrategyRuntime } = await import("../../packages/research/dist/index.js");
  const runtime = defineReplayStrategyRuntime(
    s05ResearchStrategy,
    () => ({ action: "no_entry", reason: "policy test" })
  );

  assert.equal(runtime.mode, "trade");
  assert.throws(() => runtime.validateConfig(defaultS05Config("1d")), /restricted to 5m/u);
  assert.throws(() => runtime.validateConfig(defaultS05Config("4h")), /restricted to 5m/u);
});

test("S05 (research only, ADR 0017) uses an explicit legacy_research mode, never the trade mode", async () => {
  const { defineReplayStrategyRuntime } = await import("../../packages/research/dist/index.js");
  const legacyRuntime = defineReplayStrategyRuntime(
    s05ResearchStrategy,
    () => ({ action: "no_entry", reason: "legacy fixture" }),
    { mode: "legacy_research" }
  );
  assert.equal(legacyRuntime.mode, "legacy_research");
  assert.deepEqual(legacyRuntime.validateConfig(defaultS05Config("1d")), defaultS05Config("1d"));
  assert.deepEqual(legacyRuntime.validateConfig(defaultS05Config("4h")), defaultS05Config("4h"));
});


test("intraday replay rejects source candles outside the selected primary decision timeframe", async () => {
  const { defineResearchStrategy } = await import("../../packages/research/dist/index.js");
  const { defineReplayStrategyRuntime } = await import("../../packages/research/dist/index.js");
  const { TRADE_TIMEFRAMES } = await import("../../packages/domain/dist/index.js");
  const definition = defineResearchStrategy({
    ...s05ResearchStrategy,
    strategyId: "VIE-REPLAY-TF-TEST",
    strategyVersion: "intraday-v1",
    supportedTimeframes: [...TRADE_TIMEFRAMES],
    tradeTimeframes: [...TRADE_TIMEFRAMES],
    multiTimeframePlan: { primaryDecisionTimeframe: "5m", contextTimeframes: [], executionTimeframe: "5m" },
    validateConfig: (candidate) => candidate,
    configHash: () => "b".repeat(64),
    timeframe: (config) => config.timeframe,
    evaluate: (candles) => candles.map((candle) => ({ sourceCandleOpenTimeMs: candle.openTimeMs })),
    registration: () => ({
      strategyId: "VIE-REPLAY-TF-TEST",
      strategyVersion: "intraday-v1",
      description: "Replay timeframe boundary test",
      ruleSpecification: {},
      parameterSpecification: {}
    })
  });
  const runtime = defineReplayStrategyRuntime(definition, () => ({ action: "no_entry", reason: "policy test" }));
  const config = { strategyId: "VIE-REPLAY-TF-TEST", version: "intraday-v1", timeframe: "5m" };
  const wrongSeries = [{
    series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "4h" },
    openTimeMs: Date.UTC(2025, 0, 1),
    closeTimeMs: Date.UTC(2025, 0, 1) + 4 * 60 * 60 * 1000,
    open: "100", high: "101", low: "99", close: "100",
    baseVolume: "1", quoteVolume: "100", tradeCount: 1, isFinal: true, source: "fixture"
  }];
  assert.throws(() => runtime.evaluate(wrongSeries, config), /must match the strategy's selected trade timeframe/u);
});


test("intraday replay requires every timeframe above 5m to be built by the versioned 5m resampler", async () => {
  const { defineResearchStrategy } = await import("../../packages/research/dist/index.js");
  const { defineReplayStrategyRuntime } = await import("../../packages/research/dist/index.js");
  const { CANDLE_RESAMPLER_VERSION, TRADE_TIMEFRAMES } = await import("../../packages/domain/dist/index.js");
  const definition = defineResearchStrategy({
    ...s05ResearchStrategy,
    strategyId: "VIE-REPLAY-LINEAGE-TEST",
    strategyVersion: "intraday-v1",
    supportedTimeframes: [...TRADE_TIMEFRAMES],
    tradeTimeframes: [...TRADE_TIMEFRAMES],
    multiTimeframePlan: { primaryDecisionTimeframe: "15m", contextTimeframes: [], executionTimeframe: "5m" },
    validateConfig: (candidate) => candidate,
    configHash: () => "c".repeat(64),
    timeframe: (config) => config.timeframe,
    evaluate: (candles) => candles.map((candle) => ({ sourceCandleOpenTimeMs: candle.openTimeMs, source: candle.source })),
    registration: () => ({
      strategyId: "VIE-REPLAY-LINEAGE-TEST",
      strategyVersion: "intraday-v1",
      description: "Replay source lineage boundary",
      ruleSpecification: {},
      parameterSpecification: {}
    })
  });
  const runtime = defineReplayStrategyRuntime(definition, () => ({ action: "no_entry", reason: "policy test" }));
  const config = { strategyId: "VIE-REPLAY-LINEAGE-TEST", version: "intraday-v1", timeframe: "15m" };
  const base = {
    series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "15m" },
    openTimeMs: Date.UTC(2025, 0, 1),
    closeTimeMs: Date.UTC(2025, 0, 1) + 15 * 60 * 1000,
    open: "100", high: "101", low: "99", close: "100",
    baseVolume: "1", quoteVolume: "100", tradeCount: 1, isFinal: true
  };
  assert.throws(
    () => runtime.evaluate([{ ...base, source: "exchange:native:binance" }], config),
    /derived from complete 5m source candles/u
  );
  const derived = { ...base, source: "derived:" + CANDLE_RESAMPLER_VERSION };
  assert.equal(runtime.evaluate([derived], config).length, 1);
});


test("trade replay validates candle integrity and refuses a gap instead of silently bridging it", async () => {
  const { defineResearchStrategy } = await import("../../packages/research/dist/index.js");
  const { defineReplayStrategyRuntime } = await import("../../packages/research/dist/index.js");
  const { CANDLE_RESAMPLER_VERSION, TRADE_TIMEFRAMES } = await import("../../packages/domain/dist/index.js");
  const definition = defineResearchStrategy({
    ...s05ResearchStrategy,
    strategyId: "VIE-REPLAY-GAP-TEST",
    strategyVersion: "intraday-v1",
    supportedTimeframes: [...TRADE_TIMEFRAMES],
    tradeTimeframes: [...TRADE_TIMEFRAMES],
    multiTimeframePlan: { primaryDecisionTimeframe: "5m", contextTimeframes: [], executionTimeframe: "5m" },
    validateConfig: (candidate) => candidate,
    configHash: () => "d".repeat(64),
    timeframe: (config) => config.timeframe,
    evaluate: (candles) => candles.map((candle) => ({ sourceCandleOpenTimeMs: candle.openTimeMs })),
    registration: () => ({
      strategyId: "VIE-REPLAY-GAP-TEST",
      strategyVersion: "intraday-v1",
      description: "Replay gap refusal test",
      ruleSpecification: {},
      parameterSpecification: {}
    })
  });
  const runtime = defineReplayStrategyRuntime(definition, () => ({ action: "no_entry", reason: "policy test" }));
  const config = { strategyId: "VIE-REPLAY-GAP-TEST", version: "intraday-v1", timeframe: "5m" };
  const t0 = Date.UTC(2025, 0, 1);
  const make = openTimeMs => ({
    series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "5m" },
    openTimeMs, closeTimeMs: openTimeMs + 5 * 60 * 1000,
    open: "100", high: "101", low: "99", close: "100",
    baseVolume: "1", quoteVolume: "100", tradeCount: 1,
    isFinal: true, source: "exchange:binance:spot"
  });
  assert.throws(() => runtime.evaluate([make(t0), make(t0 + 10 * 60 * 1000)], config), /missing candle/u);
  assert.throws(() => runtime.evaluate([{ ...make(t0), high: "99" }], config), error => error instanceof Error && error.message.includes("High below open/close"));
  assert.equal(runtime.evaluate([make(t0), make(t0 + 5 * 60 * 1000)], config).length, 2);
});
