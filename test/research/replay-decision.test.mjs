import assert from "node:assert/strict";
import test from "node:test";
import { adaptS05Decision, validateReplayDecision } from "../../packages/research/dist/index.js";

test("generic replay decision accepts a valid long entry", () => {
  const d = { action: "enter", direction: "long", entryReferencePrice: "100", initialStopPrice: "95", reason: "breakout_confirmed" };
  assert.deepEqual(validateReplayDecision(d), d);
});
test("generic replay decision rejects short direction and invalid stop placement", () => {
  assert.throws(() => validateReplayDecision({ action: "enter", direction: "short", entryReferencePrice: "100", initialStopPrice: "105", reason: "short" }), /Only long/u);
  assert.throws(() => validateReplayDecision({ action: "enter", direction: "long", entryReferencePrice: "100", initialStopPrice: "100", reason: "bad_stop" }), /below/u);
});
test("generic replay decision rejects malformed decimals, missing reasons and full-size partial exits", () => {
  assert.throws(() => validateReplayDecision({ action: "hold", nextStopPrice: "NaN", reason: "hold" }), /positive canonical decimal/u);
  assert.throws(() => validateReplayDecision({ action: "exit", reason: " " }), /reason is required/u);
  assert.throws(() => validateReplayDecision({ action: "partial_exit", fractionOfOriginal: "1", level: "0.2", nextStopPrice: null, reason: "partial" }), /leave a positive quantity/u);
});
test("S05 adapter maps every legacy decision variant", () => {
  const p = { currentStop: "90", holdingCandles: 3, partialLevelsTaken: 0 };
  assert.equal(adaptS05Decision({ action: "not_ready", reason: "warmup" }, null).action, "not_ready");
  assert.equal(adaptS05Decision({ action: "blocked", reason: "data_gap_in_lookback_window" }, null).action, "blocked");
  assert.equal(adaptS05Decision({ action: "no_signal" }, null).action, "no_entry");
  assert.deepEqual(adaptS05Decision({ action: "enter", initialStop: "95", referencePrice: "100" }, null), { action: "enter", direction: "long", entryReferencePrice: "100", initialStopPrice: "95", reason: "s05_entry_qualification" });
  assert.deepEqual(adaptS05Decision({ action: "hold", newStop: "92" }, p), { action: "hold", nextStopPrice: "92", reason: "s05_position_hold" });
  assert.deepEqual(adaptS05Decision({ action: "partial_exit", fraction: "0.25", level: "0.4", newStop: "92" }, p), { action: "partial_exit", fractionOfOriginal: "0.25", level: "0.4", nextStopPrice: "92", reason: "s05_ensemble_score_partial_exit" });
  assert.deepEqual(adaptS05Decision({ action: "exit", reason: "max_holding_period" }, p), { action: "exit", reason: "max_holding_period" });
});
