import assert from "node:assert/strict";
import test from "node:test";

import { insertStrategyEvaluationRecords } from "../../packages/persistence/dist/index.js";
import { RESEARCH_EVALUATION_PAYLOAD_VERSION } from "../../packages/research/dist/index.js";

const context = {
  runKey: "generic-s01-run",
  seriesId: "8a4a81de-d838-4f08-85f0-1b5785f6b901",
  strategyId: "VIE-S01",
  strategyVersion: "s01-v1",
  configHash: "a".repeat(64),
  inputSnapshotHash: "b".repeat(64)
};
const at = Date.UTC(2026, 0, 1);
const signalUuid = "5c8a3f19-bcc9-4cec-a4e7-a10b599b7b1f";
const enter = {
  sourceCandleOpenTimeMs: at,
  status: "evaluated",
  decision: "enter",
  decisionDetail: { reason: "range_breakout", entryReferencePrice: "100", initialStopPrice: "98" },
  payloadSchemaVersion: RESEARCH_EVALUATION_PAYLOAD_VERSION,
  payload: { trendRegime: "up", volumeRatio: "1.8", priorRangeHigh: "99.5" }
};

function queryRecorder() {
  const calls = [];
  return {
    calls,
    async query(sql, values) {
      calls.push({ sql, values });
      return { rowCount: values.length / 17 };
    }
  };
}

test("generic evaluation persistence writes native JSON payload and leaves S05 fields NULL", async () => {
  const client = queryRecorder();
  const count = await insertStrategyEvaluationRecords(client, context, [enter], new Map([[at, signalUuid]]), false);
  assert.equal(count, 1);
  assert.equal(client.calls.length, 1);
  const { sql, values } = client.calls[0];
  assert.match(sql, /evaluation_payload_version, evaluation_payload/u);
  assert.match(sql, /long_count, component_count, score, components/u);
  assert.equal(values[5].getTime(), at);
  assert.equal(values[6], "evaluated");
  assert.equal(values[7], "enter");
  assert.deepEqual(JSON.parse(values[8]), enter.decisionDetail);
  assert.equal(values[9], null);
  assert.equal(values[10], null);
  assert.equal(values[11], null);
  assert.deepEqual(JSON.parse(values[12]), []);
  assert.equal(values[13], context.inputSnapshotHash);
  assert.equal(values[14], signalUuid);
  assert.equal(values[15], RESEARCH_EVALUATION_PAYLOAD_VERSION);
  assert.deepEqual(JSON.parse(values[16]), enter.payload);
});

test("generic evaluation persistence allows no-signal rows without a signal UUID", async () => {
  const client = queryRecorder();
  const result = { ...enter, decision: "no_signal", decisionDetail: { reason: "no_setup" } };
  assert.equal(await insertStrategyEvaluationRecords(client, context, [result], new Map(), true), 1);
  assert.equal(client.calls[0].values[14], null);
  assert.match(client.calls[0].sql, /ON CONFLICT \(run_key, series_id, config_hash, source_candle_open_time\) DO NOTHING/u);
});

test("generic evaluation persistence refuses enter rows without a persisted signal mapping", async () => {
  const client = queryRecorder();
  await assert.rejects(
    insertStrategyEvaluationRecords(client, context, [enter], new Map(), false),
    /requires a mapped signal UUID/u
  );
  assert.equal(client.calls.length, 0);
});

test("generic evaluation persistence refuses malformed signal UUID mappings before writing", async () => {
  const client = queryRecorder();
  await assert.rejects(
    insertStrategyEvaluationRecords(client, context, [enter], new Map([[at, "not-a-uuid"]]), false),
    /mapped signal UUID must be a UUID/u
  );
  assert.equal(client.calls.length, 0);
});

test("generic evaluation persistence validates the entire batch before writing", async () => {
  const client = queryRecorder();
  const invalid = { ...enter, status: "data_stale", decision: "no_signal" };
  await assert.rejects(
    insertStrategyEvaluationRecords(client, context, [enter, invalid], new Map([[at, signalUuid]]), false),
    /skipped evaluation cannot carry/u
  );
  assert.equal(client.calls.length, 0);
});

test("generic evaluation persistence rejects duplicate source candles in one batch", async () => {
  const client = queryRecorder();
  await assert.rejects(
    insertStrategyEvaluationRecords(client, context, [enter, enter], new Map([[at, signalUuid]]), false),
    /duplicate source candle timestamp/u
  );
  assert.equal(client.calls.length, 0);
});

test("generic evaluation persistence chunks inserts in bounded batches", async () => {
  const client = queryRecorder();
  const records = Array.from({ length: 401 }, (_, index) => ({
    ...enter,
    sourceCandleOpenTimeMs: at + index * 3_600_000,
    decision: "no_signal",
    decisionDetail: { index }
  }));
  const inserted = await insertStrategyEvaluationRecords(client, context, records, new Map(), false);
  assert.equal(inserted, 401);
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[0].values.length, 400 * 17);
  assert.equal(client.calls[1].values.length, 17);
});
