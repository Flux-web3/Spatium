import assert from "node:assert/strict";
import test from "node:test";
import { s05ReplayStrategy } from "../../packages/research/dist/index.js";
import { defaultS05Config } from "../../packages/research/dist/s05.js";

test("S05 runtime preserves strategy identity and validates config", () => {
  assert.equal(s05ReplayStrategy.strategyId, "VIE-S05");
  assert.equal(s05ReplayStrategy.strategyVersion, "s05-v1");
  assert.equal(s05ReplayStrategy.validateConfig(defaultS05Config).version, "s05-v1");
});
test("S05 runtime decisions retain source-candle provenance and shared decision shape", () => {
  const config = s05ReplayStrategy.validateConfig(defaultS05Config);
  const evaluation = { sourceCandleOpenTimeMs: 1_700_000_000_000, status: "not_ready", longCount: 0, componentCount: config.lookbacks.length, close: "100", stopCandidate: null };
  assert.deepEqual(s05ReplayStrategy.decide(evaluation, null, config), { action: "not_ready", reason: "insufficient_history_for_all_components" });
});
test("S05 runtime rejects non-monotonic evaluation provenance", () => {
  const config = s05ReplayStrategy.validateConfig(defaultS05Config);
  const candle = (time) => ({ openTimeMs: time, closeTimeMs: time + 86_400_000, open: "100", high: "101", low: "99", close: "100", baseVolume: "1", quoteVolume: "100", tradeCount: 1, source: "fixture", series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1d", sourceKind: "fixture" } });
  const bad = { ...s05ReplayStrategy, evaluate: () => [{ sourceCandleOpenTimeMs: 2 }, { sourceCandleOpenTimeMs: 1 }] };
  assert.throws(() => bad.evaluate([candle(1), candle(2)], config), /strictly increasing/u);
});
