import { decCmp } from "@vie-mavi/domain";
import type { Candle } from "@vie-mavi/domain";
import type { CostModel, FillModel, FundingSource } from "./costs.js";
import { hashObject } from "./hash.js";
import { summarizeTrades, type MetricsSummary } from "./metrics.js";
import { runS05Replay, type ReplayResult, type ReplayWindow } from "./replay.js";
import { s05ConfigHash, type S05Config } from "./s05.js";

/**
 * Chronological evaluation helpers. Parameters are selected ONLY on a
 * training window and then evaluated once on the following, non-overlapping
 * test window. Test (out-of-sample) results are never used for selection.
 */

export interface ChronologicalSplit {
  readonly train: ReplayWindow;
  readonly validation: ReplayWindow;
  readonly outOfSample: ReplayWindow;
}

/** Contiguous train/validation/OOS split by time; boundaries aligned to stepMs. */
export function chronologicalSplit(startMs: number, endMs: number, trainFraction: number, validationFraction: number, stepMs: number): ChronologicalSplit {
  if (!(trainFraction > 0 && validationFraction > 0 && trainFraction + validationFraction < 1)) throw new RangeError("Fractions must leave a non-empty OOS segment.");
  const span = endMs - startMs;
  const align = (t: number): number => startMs + Math.floor((t - startMs) / stepMs) * stepMs;
  const trainEnd = align(startMs + span * trainFraction);
  const validationEnd = align(startMs + span * (trainFraction + validationFraction));
  if (!(startMs < trainEnd && trainEnd < validationEnd && validationEnd < endMs)) throw new RangeError("Split produced an empty segment.");
  return {
    train: { startMs, endMs: trainEnd, label: "train" },
    validation: { startMs: trainEnd, endMs: validationEnd, label: "validation" },
    outOfSample: { startMs: validationEnd, endMs, label: "out_of_sample" }
  };
}

export interface WalkForwardFold {
  readonly train: ReplayWindow;
  readonly test: ReplayWindow;
}

/** Rolling folds: train [t, t+trainMs), test [t+trainMs, t+trainMs+testMs), advancing by testMs. */
export function rollingFolds(startMs: number, endMs: number, trainMs: number, testMs: number): readonly WalkForwardFold[] {
  const folds: WalkForwardFold[] = [];
  for (let t = startMs, index = 0; t + trainMs + testMs <= endMs; t += testMs, index += 1) {
    folds.push({
      train: { startMs: t, endMs: t + trainMs, label: "wf" + index + "_train" },
      test: { startMs: t + trainMs, endMs: t + trainMs + testMs, label: "wf" + index + "_test" }
    });
  }
  return folds;
}

export interface WalkForwardInput {
  readonly runId: string;
  readonly candles: readonly Candle[];
  readonly grid: readonly S05Config[];
  readonly folds: readonly WalkForwardFold[];
  readonly costs: CostModel | null;
  readonly fill: FillModel;
  readonly funding: FundingSource;
  readonly objective: "net_expectancy" | "gross_expectancy";
  readonly minimumTrainingTrades: number;
}

export interface FoldResult {
  readonly fold: WalkForwardFold;
  readonly candidates: readonly { readonly configHash: string; readonly summary: MetricsSummary }[];
  readonly selectedConfigHash: string | null;
  readonly selectionReason: string;
  readonly test: ReplayResult | null;
}

export interface WalkForwardResult {
  readonly runId: string;
  readonly gridHash: string;
  readonly objective: WalkForwardInput["objective"];
  readonly folds: readonly FoldResult[];
}

export function runWalkForward(input: WalkForwardInput): WalkForwardResult {
  if (input.grid.length === 0) throw new RangeError("Parameter grid is empty.");
  if (input.objective === "net_expectancy" && input.costs === null) throw new RangeError("Net objective requires a cost model.");
  for (const fold of input.folds) {
    if (fold.train.endMs > fold.test.startMs) throw new RangeError("Training window overlaps its test window.");
  }
  const hashes = input.grid.map(s05ConfigHash);
  const folds: FoldResult[] = input.folds.map((fold, foldIndex) => {
    const candidates = input.grid.map((config, index) => {
      const result = runS05Replay({
        runId: input.runId + ":f" + foldIndex + ":train:" + hashes[index]!.slice(0, 12),
        candles: input.candles, config, costs: input.costs, fill: input.fill, funding: input.funding, window: fold.train
      });
      return { configHash: hashes[index]!, summary: summarizeTrades(result.trades, fold.train.startMs, fold.train.endMs) };
    });
    let best: { index: number; value: string } | null = null;
    candidates.forEach((candidate, index) => {
      if (candidate.summary.completed < input.minimumTrainingTrades) return;
      if (input.objective === "net_expectancy" && candidate.summary.basis !== "net") return;
      // Net objective uses net expectancy; gross objective uses the labelled gross expectancy.
      const value = input.objective === "net_expectancy" ? candidate.summary.expectancy : candidate.summary.grossExpectancy;
      if (value === null) return;
      if (best === null || decCmp(value, best.value) > 0) best = { index, value };
    });
    if (best === null) {
      return { fold, candidates, selectedConfigHash: null, selectionReason: "no_candidate_met_minimum_training_trades", test: null };
    }
    const chosen = best as { index: number; value: string };
    const test = runS05Replay({
      runId: input.runId + ":f" + foldIndex + ":test",
      candles: input.candles, config: input.grid[chosen.index]!, costs: input.costs, fill: input.fill, funding: input.funding, window: fold.test
    });
    return { fold, candidates, selectedConfigHash: hashes[chosen.index]!, selectionReason: "max_training_" + input.objective + "_tie_lowest_grid_index", test };
  });
  return { runId: input.runId, gridHash: hashObject(hashes), objective: input.objective, folds };
}
