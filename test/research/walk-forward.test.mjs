import assert from "node:assert/strict";
import test from "node:test";

import { chronologicalSplit, defaultS05Config, rollingFolds, runWalkForward } from "../../packages/research/dist/index.js";
import { COSTS, DAY, FILL, T0, candlesFromCloses, choppyDeclineCloses, trendCloses } from "../helpers/candles.mjs";

const closes = [...trendCloses(380, 60, 60), ...choppyDeclineCloses().slice(380)];
const candles = candlesFromCloses(closes);
const end = T0 + candles.length * DAY;
const grid = [
  { ...defaultS05Config("1d"), entryScoreThreshold: "0.5" },
  { ...defaultS05Config("1d"), entryScoreThreshold: "0.7", exitScoreThreshold: "0.2" },
  { ...defaultS05Config("1d"), entryScoreThreshold: "1", exitScoreThreshold: "0.4" }
];

test("chronological splits and folds never overlap", () => {
  const split = chronologicalSplit(T0, end, 0.6, 0.2, DAY);
  assert.ok(split.train.endMs <= split.validation.startMs && split.validation.endMs <= split.outOfSample.startMs);
  for (const fold of rollingFolds(T0 + 380 * DAY, end, 80 * DAY, 40 * DAY)) {
    assert.ok(fold.train.endMs <= fold.test.startMs);
  }
  assert.throws(() => chronologicalSplit(T0, end, 0.9, 0.2, DAY), RangeError);
});

test("parameter selection uses training data only; test data cannot influence it", () => {
  const folds = [{ train: { startMs: T0 + 370 * DAY, endMs: T0 + 470 * DAY, label: "train" }, test: { startMs: T0 + 470 * DAY, endMs: end, label: "test" } }];
  const base = { runId: "wf", candles, grid, folds, costs: COSTS, fill: FILL, funding: { status: "not_applicable" }, objective: "net_expectancy", minimumTrainingTrades: 1 };
  const original = runWalkForward(base);
  // Replace every candle in the test window with a different path.
  const altered = candles.map((c, i) => (c.openTimeMs >= T0 + 470 * DAY ? candlesFromCloses(closes.map((v, j) => (j >= 470 ? v * 2 : v)))[i] : c));
  const perturbed = runWalkForward({ ...base, candles: altered });
  assert.equal(original.folds[0].selectedConfigHash, perturbed.folds[0].selectedConfigHash);
  assert.deepEqual(original.folds[0].candidates, perturbed.folds[0].candidates, "training results are unchanged");
  assert.notDeepEqual(original.folds[0].test.trades, perturbed.folds[0].test.trades, "test results do change");
  assert.throws(() => runWalkForward({ ...base, costs: null }), /requires a cost model/);
  assert.throws(() => runWalkForward({ ...base, folds: [{ train: { startMs: 0, endMs: 10, label: "a" }, test: { startMs: 5, endMs: 20, label: "b" } }] }), /overlaps/);
});
