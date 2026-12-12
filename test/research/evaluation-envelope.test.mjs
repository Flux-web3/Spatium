import assert from "node:assert/strict";
import test from "node:test";

import {
  RESEARCH_EVALUATION_PAYLOAD_VERSION,
  validateResearchEvaluationRecord
} from "../../packages/research/dist/index.js";

const base = {
  sourceCandleOpenTimeMs: 1_765_000_000_000,
  status: "evaluated",
  decision: "enter",
  decisionDetail: { action: "enter", reason: "confirmed_breakout" },
  payloadSchemaVersion: RESEARCH_EVALUATION_PAYLOAD_VERSION,
  payload: { trend: { direction: "up", strength: 0.82 }, volumeConfirmed: true }
};

test("strategy-neutral evaluation accepts a generic enter decision and native payload", () => {
  const result = validateResearchEvaluationRecord(base);
  assert.deepEqual(result, base);
  assert.equal(result.payloadSchemaVersion, "research-evaluation-v1");
});

test("strategy-neutral evaluation accepts no-signal and skipped status records", () => {
  assert.equal(validateResearchEvaluationRecord({ ...base, decision: "no_signal" }).decision, "no_signal");
  assert.equal(validateResearchEvaluationRecord({
    ...base, status: "not_ready", decision: "not_ready", decisionDetail: { reason: "warmup" }
  }).status, "not_ready");
  assert.equal(validateResearchEvaluationRecord({
    ...base, status: "data_gap", decision: "blocked", decisionDetail: { reason: "missing_candle" }
  }).status, "data_gap");
});

test("strategy-neutral evaluation rejects unsupported status, decision and envelope fields", () => {
  assert.throws(() => validateResearchEvaluationRecord({ ...base, status: "missing_data" }), /status is unsupported/u);
  assert.throws(() => validateResearchEvaluationRecord({ ...base, decision: "reverse" }), /decision code is unsupported/u);
  assert.throws(() => validateResearchEvaluationRecord({ ...base, undocumented: true }), /Unknown research evaluation field/u);
});

test("enter decisions require an evaluated status", () => {
  assert.throws(() => validateResearchEvaluationRecord({ ...base, status: "data_gap" }), /enter decision requires an evaluated status/u);
});

test("skipped evaluations cannot be mislabelled as a signal decision", () => {
  for (const decision of ["enter", "no_signal", "blocked"]) {
    assert.throws(
      () => validateResearchEvaluationRecord({ ...base, status: "data_stale", decision }),
      /skipped evaluation cannot carry/u
    );
  }
});

test("source candle timestamp and payload schema version are validated", () => {
  assert.throws(() => validateResearchEvaluationRecord({ ...base, sourceCandleOpenTimeMs: 1.5 }), /valid non-negative safe timestamp/u);
  assert.throws(() => validateResearchEvaluationRecord({ ...base, sourceCandleOpenTimeMs: Number.MAX_SAFE_INTEGER }), /valid non-negative safe timestamp/u);
  assert.throws(() => validateResearchEvaluationRecord({ ...base, payloadSchemaVersion: "x".repeat(65) }), /maximum 64/u);
});

test("decision detail and payload must be JSON objects", () => {
  assert.throws(() => validateResearchEvaluationRecord({ ...base, payload: [] }), /plain JSON object/u);
  assert.throws(() => validateResearchEvaluationRecord({ ...base, decisionDetail: new Date() }), /plain JSON object/u);
});

test("non-JSON numbers, undefined, bigint, functions, sparse arrays, cycles and getters are rejected", () => {
  assert.throws(() => validateResearchEvaluationRecord({ ...base, payload: { score: Number.NaN } }), /finite JSON numbers/u);
  assert.throws(() => validateResearchEvaluationRecord({ ...base, payload: { missing: undefined } }), /non-JSON value/u);
  assert.throws(() => validateResearchEvaluationRecord({ ...base, payload: { large: 1n } }), /non-JSON value/u);
  assert.throws(() => validateResearchEvaluationRecord({ ...base, payload: { fn: () => true } }), /non-JSON value/u);
  assert.throws(() => validateResearchEvaluationRecord({ ...base, payload: { negativeZero: -0 } }), /negative zero/u);
  const sparse = new Array(2);
  assert.throws(() => validateResearchEvaluationRecord({ ...base, payload: { items: sparse } }), /sparse array/u);
  const circular = {};
  circular.self = circular;
  assert.throws(() => validateResearchEvaluationRecord({ ...base, payload: { circular } }), /circular reference/u);
  const getter = {};
  Object.defineProperty(getter, "computed", { enumerable: true, get() { return "not stable"; } });
  assert.throws(() => validateResearchEvaluationRecord({ ...base, payload: getter }), /data property/u);
  const rootGetter = { ...base };
  Object.defineProperty(rootGetter, "status", { configurable: true, enumerable: true, get() { return "evaluated"; } });
  assert.throws(() => validateResearchEvaluationRecord(rootGetter), /data properties/u);
});
