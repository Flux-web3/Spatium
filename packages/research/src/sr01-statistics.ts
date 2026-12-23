import { hashObject } from "./hash.js";
import type { Sr01EventHorizonOutcome } from "./sr01-event-outcomes.js";

export const SR01_MINIMUM_CLUSTERS_FOR_INFERENCE = 10;

export interface Sr01PairedMetricStatistics {
  readonly meanClusterDifference: number | null;
  readonly confidenceInterval95: readonly [number, number] | null;
  readonly twoSidedSignFlipPValue: number | null;
}

export interface Sr01MatchedOutcomeSummary {
  readonly zoneType: "support" | "resistance";
  readonly confirmedRejection: boolean;
  readonly horizonHours: 6 | 12 | 24 | 48;
  readonly attemptedPairCount: number;
  readonly completePairCount: number;
  readonly incompletePairCount: number;
  readonly missingControlCount: number;
  readonly independentClusterCount: number;
  readonly inferenceStatus: "cluster_inference_available" | "descriptive_only_insufficient_clusters";
  readonly favourableExcursionDifferenceAtr: Sr01PairedMetricStatistics;
  readonly adverseExcursionDifferenceAtr: Sr01PairedMetricStatistics;
  readonly conservativeFavourableBarrierRateDifference: Sr01PairedMetricStatistics;
}

export interface Sr01MatchedOutcomeOptions {
  readonly bootstrapIterations?: number;
  readonly signFlipIterations?: number;
  readonly seed?: string;
}

interface PairDifference {
  readonly episodeId: string;
  readonly clusterId: string;
  readonly mfeDifference: number;
  readonly maeDifference: number;
  readonly favourableBarrierDifference: number;
}

interface ClusterMeans {
  readonly mfe: number;
  readonly mae: number;
  readonly favourable: number;
  readonly eventCount: number;
}

function finiteNumber(value: string | null, field: string): number {
  if (value === null) throw new TypeError("SR01 statistic requires a non-null " + field + ".");
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new TypeError("SR01 statistic received a non-finite " + field + ".");
  return parsed;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) throw new RangeError("Cannot calculate a mean from an empty sample.");
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(sorted: readonly number[], probability: number): number {
  if (sorted.length === 0) throw new RangeError("Cannot calculate a percentile from an empty sample.");
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(probability * (sorted.length - 1))));
  return sorted[index] as number;
}

function seededRandom(seed: string): () => number {
  const digest = hashObject({ seed });
  let state = Number.parseInt(digest.slice(0, 8), 16) >>> 0;
  if (state === 0) state = 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function bootstrapClusterMean(
  values: readonly number[],
  iterations: number,
  random: () => number
): readonly [number, number] {
  const samples: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let total = 0;
    for (let index = 0; index < values.length; index += 1) {
      total += values[Math.floor(random() * values.length)] as number;
    }
    samples.push(total / values.length);
  }
  samples.sort((a, b) => a - b);
  return [percentile(samples, 0.025), percentile(samples, 0.975)];
}

function exactOrMonteCarloSignFlipPValue(
  values: readonly number[],
  monteCarloIterations: number,
  random: () => number
): number {
  const observed = Math.abs(mean(values));
  let extreme = 0;
  let total = 0;
  const exactEnumeration = values.length <= 16;
  if (exactEnumeration) {
    const combinations = 2 ** values.length;
    for (let mask = 0; mask < combinations; mask += 1) {
      let sum = 0;
      for (let index = 0; index < values.length; index += 1) {
        sum += ((mask & (1 << index)) === 0 ? -1 : 1) * (values[index] as number);
      }
      if (Math.abs(sum / values.length) >= observed - 1e-12) extreme += 1;
      total += 1;
    }
  } else {
    for (let iteration = 0; iteration < monteCarloIterations; iteration += 1) {
      let sum = 0;
      for (const value of values) sum += (random() < 0.5 ? -1 : 1) * value;
      if (Math.abs(sum / values.length) >= observed - 1e-12) extreme += 1;
      total += 1;
    }
  }
  if (total === 0) return 1;
  return exactEnumeration ? extreme / total : (extreme + 1) / (total + 1);
}

function metricStatistics(
  values: readonly number[],
  clusterCount: number,
  options: Required<Sr01MatchedOutcomeOptions>,
  seedSuffix: string
): Sr01PairedMetricStatistics {
  if (clusterCount < SR01_MINIMUM_CLUSTERS_FOR_INFERENCE || values.length !== clusterCount) {
    return { meanClusterDifference: values.length === 0 ? null : mean(values), confidenceInterval95: null, twoSidedSignFlipPValue: null };
  }
  const random = seededRandom(options.seed + "|" + seedSuffix);
  const confidenceInterval95 = bootstrapClusterMean(values, options.bootstrapIterations, random);
  const pValue = exactOrMonteCarloSignFlipPValue(values, options.signFlipIterations, random);
  return {
    meanClusterDifference: mean(values),
    confidenceInterval95,
    twoSidedSignFlipPValue: pValue
  };
}

/**
 * Compare real SR01 events against one-to-one matched no-zone controls.
 * The independent unit is the 48h overlapping-outcome-window cluster, not the
 * raw event row. Cluster means receive equal weight in inference so a dense
 * burst of zone revisions cannot manufacture a large nominal sample size.
 *
 * Only horizon-complete pairs enter the primary comparison. Censored and
 * data-gap pairs are counted but not silently converted to failures or zeros.
 */
export function summarizeSr01MatchedOutcomes(
  actual: readonly Sr01EventHorizonOutcome[],
  controls: readonly Sr01EventHorizonOutcome[],
  candidateOptions: Sr01MatchedOutcomeOptions = {}
): readonly Sr01MatchedOutcomeSummary[] {
  const options: Required<Sr01MatchedOutcomeOptions> = {
    bootstrapIterations: candidateOptions.bootstrapIterations ?? 5000,
    signFlipIterations: candidateOptions.signFlipIterations ?? 10000,
    seed: candidateOptions.seed ?? "vie-sr01-preregistered-default-seed"
  };
  if (!Number.isSafeInteger(options.bootstrapIterations) || options.bootstrapIterations < 100 || options.bootstrapIterations > 50000) {
    throw new RangeError("SR01 bootstrapIterations must be an integer from 100 to 50000.");
  }
  if (!Number.isSafeInteger(options.signFlipIterations) || options.signFlipIterations < 100 || options.signFlipIterations > 100000) {
    throw new RangeError("SR01 signFlipIterations must be an integer from 100 to 100000.");
  }
  if (options.seed.trim() === "") throw new TypeError("SR01 statistics seed must be non-empty.");

  const controlByMatchAndHorizon = new Map<string, Sr01EventHorizonOutcome>();
  for (const control of controls) {
    if (control.observationKind !== "matched_no_zone_control" || control.matchedEpisodeId === null) continue;
    const key = control.matchedEpisodeId + "|" + control.horizonHours;
    if (controlByMatchAndHorizon.has(key)) throw new Error("SR01 event has more than one matched control for the same horizon.");
    controlByMatchAndHorizon.set(key, control);
  }

  const groupKeys = new Map<string, { zoneType: "support" | "resistance"; confirmed: boolean; horizon: 6 | 12 | 24 | 48 }>();
  for (const row of actual) {
    if (row.observationKind !== "zone_event") continue;
    const key = [row.zoneType, String(row.confirmedRejection), String(row.horizonHours)].join("|");
    groupKeys.set(key, {
      zoneType: row.zoneType,
      confirmed: row.confirmedRejection,
      horizon: row.horizonHours
    });
  }

  const summaries: Sr01MatchedOutcomeSummary[] = [];
  for (const [groupKey, group] of [...groupKeys.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const pairs: PairDifference[] = [];
    let attemptedPairCount = 0;
    let incompletePairCount = 0;
    let missingControlCount = 0;

    const groupActual = actual.filter(row =>
      row.observationKind === "zone_event" &&
      row.zoneType === group.zoneType &&
      row.confirmedRejection === group.confirmed &&
      row.horizonHours === group.horizon);
    for (const event of groupActual) {
      const control = controlByMatchAndHorizon.get(event.episodeId + "|" + event.horizonHours);
      if (control === undefined) {
        missingControlCount += 1;
        continue;
      }
      attemptedPairCount += 1;
      if (event.completeness !== "complete" || control.completeness !== "complete" ||
          event.maxFavourableExcursionAtr === null || control.maxFavourableExcursionAtr === null ||
          event.maxAdverseExcursionAtr === null || control.maxAdverseExcursionAtr === null) {
        incompletePairCount += 1;
        continue;
      }
      const eventCluster = event.dependenceClusterId;
      const controlCluster = control.dependenceClusterId;
      if (eventCluster === "" || controlCluster === "") throw new Error("SR01 outcome is missing dependence-cluster identity.");
      const eventFavourable = event.conservativeBarrierFirst === "favourable_first" ? 1 : 0;
      const controlFavourable = control.conservativeBarrierFirst === "favourable_first" ? 1 : 0;
      pairs.push({
        episodeId: event.episodeId,
        clusterId: eventCluster,
        mfeDifference: finiteNumber(event.maxFavourableExcursionAtr, "actual MFE") -
          finiteNumber(control.maxFavourableExcursionAtr, "control MFE"),
        maeDifference: finiteNumber(event.maxAdverseExcursionAtr, "actual MAE") -
          finiteNumber(control.maxAdverseExcursionAtr, "control MAE"),
        favourableBarrierDifference: eventFavourable - controlFavourable
      });
    }

    const byCluster = new Map<string, PairDifference[]>();
    for (const pair of pairs) {
      const cluster = byCluster.get(pair.clusterId) ?? [];
      cluster.push(pair);
      byCluster.set(pair.clusterId, cluster);
    }
    const clusters: ClusterMeans[] = [...byCluster.values()].map(cluster => ({
      mfe: mean(cluster.map(pair => pair.mfeDifference)),
      mae: mean(cluster.map(pair => pair.maeDifference)),
      favourable: mean(cluster.map(pair => pair.favourableBarrierDifference)),
      eventCount: cluster.length
    }));
    const clusterMfe = clusters.map(cluster => cluster.mfe);
    const clusterMae = clusters.map(cluster => cluster.mae);
    const clusterFavourable = clusters.map(cluster => cluster.favourable);
    const inferenceStatus = clusters.length >= SR01_MINIMUM_CLUSTERS_FOR_INFERENCE
      ? "cluster_inference_available" : "descriptive_only_insufficient_clusters";

    summaries.push(Object.freeze({
      zoneType: group.zoneType,
      confirmedRejection: group.confirmed,
      horizonHours: group.horizon,
      attemptedPairCount,
      completePairCount: pairs.length,
      incompletePairCount,
      missingControlCount,
      independentClusterCount: clusters.length,
      inferenceStatus,
      favourableExcursionDifferenceAtr: metricStatistics(clusterMfe, clusters.length, options, groupKey + "|mfe"),
      adverseExcursionDifferenceAtr: metricStatistics(clusterMae, clusters.length, options, groupKey + "|mae"),
      conservativeFavourableBarrierRateDifference: metricStatistics(clusterFavourable, clusters.length, options, groupKey + "|barrier")
    }));
  }
  return Object.freeze(summaries);
}

export interface Sr01HolmAdjustedPValue {
  readonly hypothesisId: string;
  readonly rawPValue: number;
  readonly holmAdjustedPValue: number;
}

/** Holm-Bonferroni family-wise error correction across the declared test family. */
export function adjustSr01PValuesHolm(
  input: readonly { readonly hypothesisId: string; readonly pValue: number }[]
): readonly Sr01HolmAdjustedPValue[] {
  const seen = new Set<string>();
  for (const item of input) {
    if (item.hypothesisId.trim() === "" || seen.has(item.hypothesisId)) {
      throw new TypeError("SR01 Holm correction requires unique, non-empty hypothesis IDs.");
    }
    if (!Number.isFinite(item.pValue) || item.pValue < 0 || item.pValue > 1) {
      throw new RangeError("SR01 p-values must be finite numbers from 0 to 1.");
    }
    seen.add(item.hypothesisId);
  }
  const ordered = [...input].sort((a, b) => a.pValue - b.pValue || a.hypothesisId.localeCompare(b.hypothesisId));
  let previousAdjusted = 0;
  const results = new Map<string, Sr01HolmAdjustedPValue>();
  for (let index = 0; index < ordered.length; index += 1) {
    const item = ordered[index] as { hypothesisId: string; pValue: number };
    const rawAdjusted = Math.min(1, (ordered.length - index) * item.pValue);
    const adjusted = Math.max(previousAdjusted, rawAdjusted);
    previousAdjusted = adjusted;
    results.set(item.hypothesisId, Object.freeze({
      hypothesisId: item.hypothesisId,
      rawPValue: item.pValue,
      holmAdjustedPValue: adjusted
    }));
  }
  return Object.freeze(input.map(item => results.get(item.hypothesisId) as Sr01HolmAdjustedPValue));
}
