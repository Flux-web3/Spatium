import assert from "node:assert/strict";
import test from "node:test";
import { s05ReplayStrategy } from "../../packages/research/dist/index.js";
import { defaultS05Config } from "../../packages/research/dist/s05.js";

test("S05 runtime preserves strategy identity and validates config", () => {
  assert.equal(s05ReplayStrategy.strategyId, "VIE-S05");
  assert.equal(s05ReplayStrategy.strategyVersion, "s05-v1");
  assert.equal(s05ReplayStrategy.validateConfig(defaultS05Config()).version, "s05-v1");
});
test("S05 runtime maps a not-ready evaluation to the shared decision contract", () => {
  const config = s05ReplayStrategy.validateConfig(defaultS05Config());
  const evaluation = { sourceCandleOpenTimeMs: 1_700_000_000_000, status: "not_ready", longCount: 0, componentCount: config.lookbacks.length, close: "100", stopCandidate: null };
  assert.deepEqual(s05ReplayStrategy.decide(evaluation, null, config), { action: "not_ready", reason: "insufficient_history_for_all_components" });
});
test("S05 runtime rejects missing or invalid source-candle provenance", () => {
  const config = s05ReplayStrategy.validateConfig(defaultS05Config());
  assert.throws(() => s05ReplayStrategy.decide({ sourceCandleOpenTimeMs: -1 }, null, config), /provenance/u);
});
test("S05 runtime rejects invalid position counters before policy evaluation", () => {
  const config = s05ReplayStrategy.validateConfig(defaultS05Config());
  const evaluation = { sourceCandleOpenTimeMs: 1_700_000_000_000, status: "not_ready", longCount: 0, componentCount: config.lookbacks.length, close: "100", stopCandidate: null };
  assert.throws(() => s05ReplayStrategy.decide(evaluation, { currentStop: "90", holdingCandles: -1, partialLevelsTaken: 0 }, config), /position counters/u);
});
