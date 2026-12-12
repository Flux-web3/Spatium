import assert from "node:assert/strict";
import test from "node:test";
import { adjustSr01PValuesHolm, summarizeSr01MatchedOutcomes } from "../../packages/research/dist/index.js";

function outcome({
  episodeId,
  observationKind,
  matchedEpisodeId = null,
  clusterId,
  mfe,
  mae,
  barrier,
  completeness = "complete",
  confirmed = true,
  horizon = 6,
  zoneType = "support"
}) {
  return {
    episodeId,
    seriesKey: "binance:spot:BTCUSDT:1h",
    zoneType,
    classification: "touch",
    observationKind,
    matchedEpisodeId,
    interactionGroupId: episodeId,
    dependenceClusterId: clusterId,
    confirmedRejection: confirmed,
    confirmationReason: confirmed ? "support_close_above_midpoint" : "none",
    horizonHours: horizon,
    entryCandleOpenTimeMs: 1,
    horizonEndTimeMs: 2,
    entryPrice: "100",
    atrAtApproach: "2",
    observedBars: completeness === "complete" ? horizon : 2,
    completeness,
    maxFavourableExcursionAtr: mfe,
    maxAdverseExcursionAtr: mae,
    barrierFirst: barrier,
    conservativeBarrierFirst: barrier === "ambiguous_same_bar" ? "adverse_first" : barrier,
    barrierFirstAtMs: null,
    favourableBarrierPrice: "101",
    adverseBarrierPrice: "99",
    exclusionReason: completeness === "complete" ? null : completeness
  };
}

function pairedRows(count, { oneCluster = false } = {}) {
  const actual = [];
  const controls = [];
  for (let index = 0; index < count; index += 1) {
    const id = "event-" + index;
    actual.push(outcome({
      episodeId: id, observationKind: "zone_event", clusterId: oneCluster ? "all-events" : "cluster-" + index,
      mfe: "1.5", mae: "0.5", barrier: "favourable_first"
    }));
    controls.push(outcome({
      episodeId: "control-" + index, observationKind: "matched_no_zone_control", matchedEpisodeId: id,
      clusterId: "control-cluster-" + index, mfe: "1", mae: "1", barrier: "adverse_first"
    }));
  }
  return { actual, controls };
}

test("paired SR01 summaries use dependence clusters rather than raw event rows", () => {
  const { actual, controls } = pairedRows(10);
  const result = summarizeSr01MatchedOutcomes(actual, controls, {
    bootstrapIterations: 500, signFlipIterations: 500, seed: "unit-seed"
  });
  assert.equal(result.length, 1);
  const row = result[0];
  assert.equal(row.completePairCount, 10);
  assert.equal(row.independentClusterCount, 10);
  assert.equal(row.inferenceStatus, "cluster_inference_available");
  assert.equal(row.favourableExcursionDifferenceAtr.meanClusterDifference, 0.5);
  assert.equal(row.adverseExcursionDifferenceAtr.meanClusterDifference, -0.5);
  assert.equal(row.conservativeFavourableBarrierRateDifference.meanClusterDifference, 1);
  assert.ok(row.favourableExcursionDifferenceAtr.confidenceInterval95);
  assert.ok(row.favourableExcursionDifferenceAtr.twoSidedSignFlipPValue !== null);
  assert.equal(row.favourableExcursionDifferenceAtr.twoSidedSignFlipPValue, 2 / 1024);
});

test("many raw events in one overlapping time cluster remain descriptive only", () => {
  const { actual, controls } = pairedRows(24, { oneCluster: true });
  const [row] = summarizeSr01MatchedOutcomes(actual, controls, {
    bootstrapIterations: 100, signFlipIterations: 100
  });
  assert.equal(row.completePairCount, 24);
  assert.equal(row.independentClusterCount, 1);
  assert.equal(row.inferenceStatus, "descriptive_only_insufficient_clusters");
  assert.equal(row.favourableExcursionDifferenceAtr.confidenceInterval95, null);
  assert.equal(row.favourableExcursionDifferenceAtr.twoSidedSignFlipPValue, null);
});

test("incomplete pairs and missing controls are counted, never converted to zero", () => {
  const actual = [
    outcome({ episodeId: "ok", observationKind: "zone_event", clusterId: "c1", mfe: "1", mae: "1", barrier: "neither" }),
    outcome({ episodeId: "gap", observationKind: "zone_event", clusterId: "c2", mfe: null, mae: null, barrier: "unknown", completeness: "data_gap" }),
    outcome({ episodeId: "missing", observationKind: "zone_event", clusterId: "c3", mfe: "1", mae: "1", barrier: "neither" })
  ];
  const controls = [
    outcome({ episodeId: "control-ok", observationKind: "matched_no_zone_control", matchedEpisodeId: "ok", clusterId: "pc1", mfe: "1", mae: "1", barrier: "neither" }),
    outcome({ episodeId: "control-gap", observationKind: "matched_no_zone_control", matchedEpisodeId: "gap", clusterId: "pc2", mfe: null, mae: null, barrier: "unknown", completeness: "data_gap" })
  ];
  const [row] = summarizeSr01MatchedOutcomes(actual, controls);
  assert.equal(row.attemptedPairCount, 2);
  assert.equal(row.completePairCount, 1);
  assert.equal(row.incompletePairCount, 1);
  assert.equal(row.missingControlCount, 1);
});

test("confirmed and unconfirmed approaches are reported as separate strata", () => {
  const actual = [
    outcome({ episodeId: "confirmed", observationKind: "zone_event", clusterId: "c1", mfe: "1", mae: "1", barrier: "neither", confirmed: true }),
    outcome({ episodeId: "unconfirmed", observationKind: "zone_event", clusterId: "c2", mfe: "1", mae: "1", barrier: "neither", confirmed: false })
  ];
  const controls = [
    outcome({ episodeId: "pc1", observationKind: "matched_no_zone_control", matchedEpisodeId: "confirmed", clusterId: "p1", mfe: "1", mae: "1", barrier: "neither" }),
    outcome({ episodeId: "pc2", observationKind: "matched_no_zone_control", matchedEpisodeId: "unconfirmed", clusterId: "p2", mfe: "1", mae: "1", barrier: "neither" })
  ];
  const rows = summarizeSr01MatchedOutcomes(actual, controls);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.confirmedRejection).sort(), [false, true]);
});

test("Holm-Bonferroni adjusts a declared family and preserves caller order", () => {
  const result = adjustSr01PValuesHolm([
    { hypothesisId: "m1", pValue: 0.01 },
    { hypothesisId: "m2", pValue: 0.04 },
    { hypothesisId: "m3", pValue: 0.03 }
  ]);
  assert.deepEqual(result.map(row => row.holmAdjustedPValue), [0.03, 0.06, 0.06]);
});

test("invalid p-values, duplicate IDs and invalid bootstrap settings are refused", () => {
  assert.throws(() => adjustSr01PValuesHolm([{ hypothesisId: "x", pValue: 1.1 }]), /from 0 to 1/u);
  assert.throws(() => adjustSr01PValuesHolm([
    { hypothesisId: "x", pValue: 0.1 }, { hypothesisId: "x", pValue: 0.2 }
  ]), /unique/u);
  const { actual, controls } = pairedRows(10);
  assert.throws(() => summarizeSr01MatchedOutcomes(actual, controls, { bootstrapIterations: 1 }), /100 to 50000/u);
});
