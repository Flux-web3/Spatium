import { TIMEFRAME_MS, type Candle, type CandleTimeframe } from "@vie-mavi/domain";
import type { CostModel, FillModel, FundingSource } from "./costs.js";
import { candleSnapshot, hashObject } from "./hash.js";
import { calendarYearPeriod, summarizeByGroup, summarizeTrades, type MetricsSummary } from "./metrics.js";
import { runS05Replay, type ReplayResult } from "./replay.js";
import { evaluateS05, s05ConfigHash, validateS05Config, type S05Config } from "./s05.js";
import { assessS05Eligibility, protocolHash, protocolWindows, type S05Protocol } from "./s05-protocol.js";
import {
  DIAGNOSTICS_VERSION,
  MIN_TRADES_FOR_INFERENCE,
  closedReturns,
  deflatedSharpeRatio,
  degradation,
  moments,
  neighbourhoodStability,
  probabilityOfBacktestOverfitting,
  profitConcentration,
  seededRandom
} from "./s05-diagnostics.js";
import { rollingFolds, runWalkForward } from "./walk-forward.js";

/**
 * S05 controlled research framework (vie-s05-experiment-v1).
 *
 * Experiments are PRE-REGISTERED: a manifest fixes the hypothesis, the exact
 * configuration and its hash, the frozen protocol and its hash, the phase,
 * the cost scenarios, any stress, and the features used. S05 is price-only:
 * a manifest listing "rvol" is valid only as a separate strategy version of
 * kind volume_enhanced_variant. No phase other than final_oos may touch the
 * protocol's out-of-sample window, and final_oos runs only on eligible real
 * data, once (database-enforced).
 *
 * Fixture results are software checks labelled fixture_not_evidence; they are
 * never used to rank or promote a configuration.
 */
export const S05_EXPERIMENT_SCHEMA = "vie-s05-experiment-v1" as const;
export const S05_EXPERIMENT_RUNNER_VERSION = "vie-s05-experiment-runner-v1" as const;

export type ExperimentKind = "core" | "robustness" | "negative_control" | "volume_enhanced_variant";
export type ExperimentPhase = "selection" | "validation" | "final_oos" | "diagnostic";
export type DataClass = "fixture" | "synthetic" | "local_import" | "exchange";

export interface ExperimentStress {
  readonly missingCandleFraction?: string;
  readonly entryDelayCandles?: number;
  readonly slippageMultiplier?: string;
  readonly shuffles?: number;
}

export interface S05ExperimentManifest {
  readonly schema: typeof S05_EXPERIMENT_SCHEMA;
  readonly experimentId: string;
  readonly family: string;
  readonly kind: ExperimentKind;
  readonly hypothesis: string;
  readonly protocolId: string;
  readonly protocolHash: string;
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly config: S05Config;
  readonly configHash: string;
  readonly gridConfigHashes: readonly string[];
  readonly timeframe: CandleTimeframe;
  readonly protocolTimeframe: boolean;
  readonly phase: ExperimentPhase;
  readonly window: "train" | "validation" | "train_and_validation" | "out_of_sample";
  readonly costScenarios: readonly string[];
  readonly stress: ExperimentStress;
  readonly features: readonly string[];
  readonly selectionUsesOutOfSample: false;
  readonly dataRequirement: "frozen_protocol_eligible_series" | "fixture_only" | "research_only_timeframe" | "multiple_eligible_series";
  readonly manifestHash: string;
}

export class ExperimentError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ExperimentError";
  }
}

type ManifestCore = Omit<S05ExperimentManifest, "schema" | "manifestHash" | "protocolId" | "protocolHash" | "strategyId" | "strategyVersion" | "configHash" | "selectionUsesOutOfSample" | "timeframe" | "protocolTimeframe" | "gridConfigHashes"> & { gridConfigHashes?: readonly string[] };

export function makeManifest(protocol: S05Protocol, input: ManifestCore): S05ExperimentManifest {
  // Derived fields are always recomputed, never copied from an existing manifest.
  const { manifestHash: _h, schema: _s, protocolId: _pi, protocolHash: _ph, strategyId: _si, strategyVersion: _sv, configHash: _ch, selectionUsesOutOfSample: _so,
    timeframe: _tf, protocolTimeframe: _pt, ...core } = input as ManifestCore & Partial<S05ExperimentManifest>;
  const config = validateS05Config(core.config);
  const body = {
    schema: S05_EXPERIMENT_SCHEMA,
    ...core,
    gridConfigHashes: core.gridConfigHashes ?? [],
    protocolId: protocol.protocolId,
    protocolHash: protocolHash(protocol),
    strategyId: config.strategyId,
    strategyVersion: config.version,
    configHash: s05ConfigHash(config),
    timeframe: config.timeframe,
    protocolTimeframe: config.timeframe === protocol.timeframe,
    selectionUsesOutOfSample: false as const
  };
  return validateManifest({ ...body, manifestHash: hashObject(body) });
}

export function validateManifest(m: S05ExperimentManifest): S05ExperimentManifest {
  if (m.schema !== S05_EXPERIMENT_SCHEMA) throw new ExperimentError("Unknown experiment schema.");
  if (!/^[a-z0-9][a-z0-9:._-]{2,160}$/u.test(m.experimentId)) throw new ExperimentError("Invalid experiment id.");
  if (m.selectionUsesOutOfSample !== false) throw new ExperimentError("Selection can never use out-of-sample data.");
  if (m.features.includes("rvol") || m.features.includes("volume")) {
    if (m.kind !== "volume_enhanced_variant" || m.strategyVersion === "s05-v1") {
      throw new ExperimentError("S05 is price-only: a volume feature needs a separate strategy version and a volume_enhanced_variant experiment.");
    }
  }
  if (m.kind === "volume_enhanced_variant" && !m.features.some(f => f === "rvol" || f === "volume")) throw new ExperimentError("A volume-enhanced variant must declare its volume feature.");
  if (m.phase === "final_oos" && m.window !== "out_of_sample") throw new ExperimentError("final_oos uses exactly the protocol out-of-sample window.");
  if (m.phase !== "final_oos" && m.window === "out_of_sample") throw new ExperimentError("Only the one-shot final_oos phase may use the out-of-sample window.");
  if (m.phase === "selection" && m.window !== "train_and_validation" && m.window !== "train") throw new ExperimentError("Selection uses train (and validation) data only.");
  const { manifestHash, ...body } = m;
  if (hashObject(body) !== manifestHash) throw new ExperimentError("Manifest hash does not match its content.");
  if (s05ConfigHash(m.config) !== m.configHash) throw new ExperimentError("Config hash does not match the configuration.");
  return m;
}

const withVersion = (config: S05Config, version: string, patch: Partial<S05Config> = {}): S05Config => ({ ...config, ...patch, version });

/**
 * The pre-registered experiment matrix for a frozen protocol. Core = the
 * protocol's own runs; robustness = stresses of the canonical configuration;
 * negative controls = checks that should show NO edge or NO difference.
 */
export function buildS05ExperimentMatrix(protocol: S05Protocol): readonly S05ExperimentManifest[] {
  const base = protocol.baseConfig;
  const grid = protocol.grid.map(o => ({ ...base, ...o, strategyId: base.strategyId, timeframe: base.timeframe }) as S05Config);
  const gridHashes = grid.map(s05ConfigHash);
  const scenarios = protocol.costs.scenarios.map(s => s.label);
  const sel = protocol.selection.costScenario;
  const tf = protocol.timeframe;
  // S05-v1 keeps its original ids (its matrix hash is pinned in s05-policy.ts). A successor protocol's experiments
  // are namespaced by its version so they never collide with the baseline's registered experiments. Families
  // stay shared, so trial counts (multiple-testing burden) accumulate across the baseline and its successors.
  const ns = base.version === "s05-v1" ? "s05." : "s05." + base.version + ".";
  const m = (core: ManifestCore): S05ExperimentManifest =>
    makeManifest(protocol, { ...core, experimentId: core.experimentId.replace(/^s05\./u, ns) });
  const out: S05ExperimentManifest[] = [
    m({ experimentId: "s05.core.canonical." + tf, family: "s05.core.canonical", kind: "core", phase: "validation", window: "validation", config: base,
      hypothesis: "The frozen canonical S05 configuration has positive net expectancy on the validation window under each labelled cost scenario.",
      costScenarios: ["gross_only", ...scenarios], stress: {}, features: ["price"], dataRequirement: "frozen_protocol_eligible_series" }),
    m({ experimentId: "s05.core.grid-selection." + tf, family: "s05.core.grid-selection", kind: "core", phase: "selection", window: "train_and_validation", config: base, gridConfigHashes: gridHashes,
      hypothesis: "Walk-forward, train-only selection over the frozen grid; reports per-fold choices, DSR and PBO where valid.",
      costScenarios: [sel], stress: {}, features: ["price"], dataRequirement: "frozen_protocol_eligible_series" }),
    m({ experimentId: "s05.core.final-oos." + tf, family: "s05.core.final-oos", kind: "core", phase: "final_oos", window: "out_of_sample", config: base,
      hypothesis: "One-shot untouched out-of-sample evaluation of the configuration fixed before it (protocol baseConfig).",
      costScenarios: ["gross_only", ...scenarios], stress: {}, features: ["price"], dataRequirement: "frozen_protocol_eligible_series" }),
    ...base.lookbacks.map(n => m({ experimentId: "s05.core.single-lookback-l" + n + "." + tf, family: "s05.core.single-lookback", kind: "core", phase: "diagnostic", window: "validation",
      config: withVersion(base, base.version + "-research-lb" + n, { lookbacks: [n] }),
      hypothesis: "Component diagnostic: the single " + n + "-candle Donchian component alone (research variant, not a selection candidate).",
      costScenarios: ["gross_only", sel], stress: {}, features: ["price"], dataRequirement: "frozen_protocol_eligible_series" })),
    ...protocol.researchOnlyTimeframes.map(rt => m({ experimentId: "s05.core.canonical." + rt, family: "s05.core.canonical", kind: "core", phase: "diagnostic", window: "validation",
      config: { ...base, timeframe: rt },
      hypothesis: "Research-only " + rt + " variant of the canonical configuration (not protocol-eligible; cannot be selected or promoted).",
      costScenarios: ["gross_only", sel], stress: {}, features: ["price"], dataRequirement: "research_only_timeframe" })),
    m({ experimentId: "s05.robust.grid-neighbourhood." + tf, family: "s05.robust.grid-neighbourhood", kind: "robustness", phase: "diagnostic", window: "train", config: base, gridConfigHashes: gridHashes,
      hypothesis: "Train-window objective is stable across adjacent grid points (single-parameter neighbours).",
      costScenarios: [sel], stress: {}, features: ["price"], dataRequirement: "frozen_protocol_eligible_series" }),
    m({ experimentId: "s05.robust.regime-by-year." + tf, family: "s05.robust.regime-by-year", kind: "robustness", phase: "diagnostic", window: "train_and_validation", config: base,
      hypothesis: "Results are not concentrated in a single calendar year (regime dependence).",
      costScenarios: ["gross_only", sel], stress: {}, features: ["price"], dataRequirement: "frozen_protocol_eligible_series" }),
    m({ experimentId: "s05.robust.cross-series." + tf, family: "s05.robust.cross-series", kind: "robustness", phase: "diagnostic", window: "validation", config: base,
      hypothesis: "Independent per-series results (each instrument and venue separately, never pooled) agree in sign; compared only after all exist.",
      costScenarios: ["gross_only", sel], stress: {}, features: ["price"], dataRequirement: "multiple_eligible_series" }),
    ...["0.02", "0.05"].map(f => m({ experimentId: "s05.robust.missing-candles-" + f.replace("0.", "p") + "." + tf, family: "s05.robust.missing-candles", kind: "robustness", phase: "diagnostic", window: "validation", config: base,
      hypothesis: "Deterministically removing " + f + " of validation-window candles does not reverse the result (gap handling stress).",
      costScenarios: ["gross_only", sel], stress: { missingCandleFraction: f }, features: ["price"], dataRequirement: "frozen_protocol_eligible_series" })),
    m({ experimentId: "s05.robust.entry-delay-1." + tf, family: "s05.robust.entry-delay", kind: "robustness", phase: "diagnostic", window: "validation", config: base,
      hypothesis: "Entering one candle later than the protocol fill does not reverse the result.",
      costScenarios: ["gross_only", sel], stress: { entryDelayCandles: 1 }, features: ["price"], dataRequirement: "frozen_protocol_eligible_series" }),
    m({ experimentId: "s05.robust.cost-sensitivity." + tf, family: "s05.robust.cost-sensitivity", kind: "robustness", phase: "diagnostic", window: "validation", config: base,
      hypothesis: "Net expectancy under 10/25/50 bps round-trip hypothetical scenarios; gross reported separately.",
      costScenarios: ["gross_only", ...scenarios], stress: {}, features: ["price"], dataRequirement: "frozen_protocol_eligible_series" }),
    m({ experimentId: "s05.robust.slippage-x2." + tf, family: "s05.robust.slippage", kind: "robustness", phase: "diagnostic", window: "validation", config: base,
      hypothesis: "Doubling the selection scenario's slippage (hypothetical) does not reverse the net result.",
      costScenarios: [sel], stress: { slippageMultiplier: "2" }, features: ["price"], dataRequirement: "frozen_protocol_eligible_series" }),
    m({ experimentId: "s05.neg.shuffled-returns." + tf, family: "s05.neg.shuffled-returns", kind: "negative_control", phase: "diagnostic", window: "validation", config: base,
      hypothesis: "On paths built from randomly permuted candle shapes (no serial dependence), S05 shows no systematic edge; the real-path result is compared with this distribution.",
      costScenarios: ["gross_only"], stress: { shuffles: 20 }, features: ["price"], dataRequirement: "frozen_protocol_eligible_series" }),
    m({ experimentId: "s05.neg.lookback-permutation." + tf, family: "s05.neg.lookback-permutation", kind: "negative_control", phase: "diagnostic", window: "validation",
      config: { ...base, lookbacks: [...base.lookbacks].reverse() },
      hypothesis: "Permuting the lookback order changes neither the configuration identity nor any result.",
      costScenarios: ["gross_only"], stress: {}, features: ["price"], dataRequirement: "fixture_only" }),
    m({ experimentId: "s05.neg.truncation-equivalence." + tf, family: "s05.neg.truncation-equivalence", kind: "negative_control", phase: "diagnostic", window: "validation", config: base,
      hypothesis: "Evaluations on a truncated history equal the prefix of evaluations on the full history (no look-ahead).",
      costScenarios: ["gross_only"], stress: {}, features: ["price"], dataRequirement: "fixture_only" }),
    m({ experimentId: "s05.neg.volume-independence." + tf, family: "s05.neg.volume-independence", kind: "negative_control", phase: "diagnostic", window: "validation", config: base,
      hypothesis: "Changing every candle volume changes no S05 decision or trade (S05 is price-only; VIE-001 cannot alter it).",
      costScenarios: ["gross_only"], stress: {}, features: ["price"], dataRequirement: "fixture_only" }),
    m({ experimentId: "s05.neg.whipsaw-fixture." + tf, family: "s05.neg.whipsaw-fixture", kind: "negative_control", phase: "diagnostic", window: "validation", config: base,
      hypothesis: "On a synthetic false-breakout / whipsaw path the replay stays internally consistent and costs dominate (software check only).",
      costScenarios: ["gross_only", sel], stress: {}, features: ["price"], dataRequirement: "fixture_only" })
  ];
  const ids = new Set<string>();
  for (const e of out) {
    if (ids.has(e.experimentId)) throw new ExperimentError("Duplicate experiment id " + e.experimentId);
    ids.add(e.experimentId);
  }
  return out;
}

export function matrixHash(matrix: readonly S05ExperimentManifest[]): string {
  return hashObject(matrix.map(m => m.manifestHash));
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface ExperimentRunInput {
  readonly manifest: S05ExperimentManifest;
  readonly protocol: S05Protocol;
  readonly candles: readonly Candle[];
  readonly dataClass: DataClass;
  readonly funding: FundingSource;
  readonly fill: FillModel;
  /** Real-data coverage integrity for eligibility (fixtures: ignored). */
  readonly integrity?: { readonly status: "pass" | "fail"; readonly failures: readonly string[] };
}

export interface ExperimentResult {
  readonly runnerVersion: typeof S05_EXPERIMENT_RUNNER_VERSION;
  readonly experimentId: string;
  readonly manifestHash: string;
  readonly status: "completed" | "blocked" | "suppressed";
  readonly reasons: readonly string[];
  readonly dataClass: DataClass;
  readonly evidenceLabel: "fixture_not_evidence" | "real_data_research_not_validated";
  readonly dataSnapshotHash: string | null;
  readonly outputs: Record<string, unknown>;
  readonly decisionLog: readonly string[];
  readonly resultHash: string;
}

function costModelOf(protocol: S05Protocol, label: string, slippageMultiplier = "1"): CostModel | null {
  if (label === "gross_only") return null;
  const s = protocol.costs.scenarios.find(x => x.label === label);
  if (s === undefined) throw new ExperimentError("Unknown cost scenario " + label);
  const slip = slippageMultiplier === "1" ? s.slippageBpsPerSide : String(Number(s.slippageBpsPerSide) * Number(slippageMultiplier));
  return { version: "scenario:" + s.label + (slippageMultiplier === "1" ? "" : ":slippage-x" + slippageMultiplier), source: "assumption",
    label: s.label + " (" + s.basis + "; HYPOTHETICAL, not a venue fee schedule)", feeBpsPerSide: s.feeBpsPerSide, halfSpreadBps: s.halfSpreadBps, slippageBpsPerSide: slip };
}

function compact(summary: MetricsSummary): Record<string, unknown> {
  return {
    basis: summary.basis, completed: summary.completed, open: summary.open, notFilled: summary.notFilled, winRate: summary.winRate,
    expectancy: summary.expectancy, grossExpectancy: summary.grossExpectancy, profitFactor: summary.profitFactor, grossProfitFactor: summary.grossProfitFactor,
    maxDrawdown: summary.maxDrawdown, netCompleteness: summary.netCompleteness, fundingStatus: summary.fundingStatus, sampleAdequacy: summary.sampleAdequacy,
    exitReasons: summary.exitReasons
  };
}

function windowOf(protocol: S05Protocol, w: S05ExperimentManifest["window"], firstMs: number): { startMs: number; endMs: number; label: string } {
  const pw = protocolWindows(protocol);
  switch (w) {
    case "train": return { startMs: firstMs, endMs: pw.train.endMs, label: "train" };
    case "validation": return { startMs: pw.validation.startMs, endMs: pw.validation.endMs, label: "validation" };
    case "train_and_validation": return { startMs: firstMs, endMs: pw.validation.endMs, label: "train_and_validation" };
    case "out_of_sample": return { startMs: pw.oos.startMs, endMs: pw.oos.endMs, label: "out_of_sample" };
  }
}

/** Candles visible to a non-OOS run: never anything at or after the OOS start (no leakage, even as warm-up). */
function visibleCandles(protocol: S05Protocol, manifest: S05ExperimentManifest, candles: readonly Candle[]): readonly Candle[] {
  if (manifest.phase === "final_oos") return candles.filter(c => c.openTimeMs < protocolWindows(protocol).oos.endMs);
  return candles.filter(c => c.openTimeMs < protocolWindows(protocol).validation.endMs);
}

function replay(input: ExperimentRunInput, candles: readonly Candle[], config: S05Config, costLabel: string, window: { startMs: number; endMs: number; label: string }, fill = input.fill, slip = "1"): ReplayResult {
  return runS05Replay({ runId: input.manifest.experimentId + ":" + costLabel + ":" + window.label, candles, config, costs: costModelOf(input.protocol, costLabel, slip), fill, funding: input.funding, window });
}

/** Rebuild a price path from permuted candle shapes (open-relative ratios); seeded, deterministic. */
export function shuffledPath(candles: readonly Candle[], seed: number): Candle[] {
  const rnd = seededRandom(seed);
  const shapes = candles.map((c, i) => ({
    gap: i === 0 ? 1 : Number(c.open) / Number(candles[i - 1]!.close),
    close: Number(c.close) / Number(c.open), high: Number(c.high) / Number(c.open), low: Number(c.low) / Number(c.open)
  }));
  for (let i = shapes.length - 1; i > 1; i -= 1) {
    const j = 1 + Math.floor(rnd() * i);
    [shapes[i], shapes[j]] = [shapes[j]!, shapes[i]!];
  }
  let prevClose = Number(candles[0]!.open);
  return candles.map((c, i) => {
    const s = shapes[i]!;
    const open = i === 0 ? Number(c.open) : prevClose * s.gap;
    const close = open * s.close;
    prevClose = close;
    const f = (x: number): string => x.toFixed(8);
    return { ...c, open: f(open), close: f(close), high: f(Math.max(open * s.high, open, close)), low: f(Math.min(open * s.low, open, close)), source: "synthetic_shuffle_control" };
  });
}

/** Deterministically drop a fraction of candles inside a window (gap stress). */
export function dropCandles(candles: readonly Candle[], fraction: string, window: { startMs: number; endMs: number }, seed = 7): Candle[] {
  const rnd = seededRandom(seed);
  return candles.filter(c => !(c.openTimeMs >= window.startMs && c.openTimeMs < window.endMs && rnd() < Number(fraction)));
}

export function runS05Experiment(input: ExperimentRunInput): ExperimentResult {
  const { manifest, protocol } = input;
  validateManifest(manifest);
  const fixture = input.dataClass === "fixture" || input.dataClass === "synthetic";
  const log: string[] = ["runner=" + S05_EXPERIMENT_RUNNER_VERSION, "experiment=" + manifest.experimentId, "data_class=" + input.dataClass];
  const finish = (status: ExperimentResult["status"], reasons: string[], outputs: Record<string, unknown>, snapshot: string | null): ExperimentResult => {
    const body = { runnerVersion: S05_EXPERIMENT_RUNNER_VERSION, experimentId: manifest.experimentId, manifestHash: manifest.manifestHash, status, reasons, dataClass: input.dataClass,
      evidenceLabel: fixture ? "fixture_not_evidence" as const : "real_data_research_not_validated" as const, dataSnapshotHash: snapshot, outputs, decisionLog: log };
    return { ...body, resultHash: hashObject(body) };
  };
  if (input.candles.length === 0) return finish("blocked", ["no_candles"], {}, null);
  const series = input.candles[0]!.series;
  if (series.timeframe !== manifest.timeframe) return finish("blocked", ["series_timeframe_" + series.timeframe + "_differs_from_manifest_" + manifest.timeframe], {}, null);
  if (manifest.dataRequirement === "multiple_eligible_series") return finish("suppressed", ["aggregate_of_independent_per_series_results_needs_multiple_eligible_series"], {}, null);
  if (manifest.dataRequirement === "fixture_only" && !fixture) return finish("suppressed", ["software_control_runs_on_fixtures_only"], {}, null);
  if (!fixture) {
    if (manifest.dataRequirement === "research_only_timeframe") log.push("research_only_timeframe_not_protocol_eligible");
    else {
      const e = assessS05Eligibility(protocol, { integrityStatus: input.integrity?.status ?? "fail", integrityFailures: input.integrity?.failures ?? ["no_integrity_report"], dataClass: input.dataClass,
        firstCandleMs: input.candles[0]!.openTimeMs, lastCandleMs: input.candles.at(-1)!.openTimeMs, timeframe: series.timeframe });
      if (!e.eligible) return finish("blocked", e.reasons.map(String), {}, null);
    }
  }
  if (manifest.phase === "final_oos" && fixture) {
    return finish("suppressed", ["final_oos_is_reserved_for_one_shot_evaluation_of_eligible_real_data"], {}, null);
  }
  const candles = visibleCandles(protocol, manifest, input.candles);
  if (candles.length === 0) return finish("blocked", ["no_candles_before_the_window_end"], {}, null);
  log.push("visible_candles=" + candles.length + " (nothing at or after the " + (manifest.phase === "final_oos" ? "OOS end" : "OOS start") + ")");
  const snapshot = candleSnapshot(series.venue + ":" + series.productType + ":" + series.symbol + ":" + series.timeframe, candles).contentHash;
  const evaluable = candles[0]!.openTimeMs + protocol.windows.warmupCandles * TIMEFRAME_MS[series.timeframe];
  const window = windowOf(protocol, manifest.window, evaluable);
  if (window.endMs <= window.startMs) return finish("blocked", ["window_empty_after_warmup"], {}, snapshot);
  const outputs: Record<string, unknown> = { window: { start: new Date(window.startMs).toISOString(), end: new Date(window.endMs).toISOString() } };
  const perScenario = (cs: readonly Candle[], config: S05Config, fill = input.fill, slip = "1"): Record<string, unknown> => Object.fromEntries(manifest.costScenarios.map(label => {
    const r = replay(input, cs, config, label, window, fill, slip);
    return [label, { summary: compact(summarizeTrades(r.trades, window.startMs, window.endMs)), diagnostics: r.diagnostics }];
  }));
  const family = manifest.family;

  if (family === "s05.core.canonical" || family === "s05.core.single-lookback" || family === "s05.robust.cost-sensitivity" || family === "s05.core.final-oos") {
    outputs["results"] = perScenario(candles, manifest.config);
    const gross = closedReturns(replay(input, candles, manifest.config, "gross_only", window).trades, "gross");
    outputs["concentration"] = profitConcentration(gross, 1);
    outputs["sharpeLike"] = gross.length < MIN_TRADES_FOR_INFERENCE ? { status: "unavailable", reason: "insufficient_closed_trades:" + gross.length + "<" + MIN_TRADES_FOR_INFERENCE } : { status: "computed", value: moments(gross) };
    if (family === "s05.core.canonical") {
      const train = closedReturns(replay(input, candles, manifest.config, "gross_only", windowOf(protocol, "train", evaluable)).trades, "gross");
      outputs["trainToValidationDegradation"] = degradation(train, gross);
    }
  } else if (family === "s05.core.grid-selection") {
    const grid = protocol.grid.map(o => ({ ...protocol.baseConfig, ...o, strategyId: protocol.baseConfig.strategyId, timeframe: protocol.baseConfig.timeframe }) as S05Config);
    const pw = protocolWindows(protocol);
    const folds = rollingFolds(evaluable, pw.validation.endMs, protocol.selection.trainDays * 86_400_000, protocol.selection.testDays * 86_400_000);
    const costs = costModelOf(protocol, protocol.selection.costScenario)!;
    const wf = runWalkForward({ runId: manifest.experimentId, candles, grid, folds, costs, fill: input.fill, funding: input.funding, objective: "net_expectancy", minimumTrainingTrades: protocol.selection.minimumTrainingTrades });
    outputs["walkForward"] = { gridHash: wf.gridHash, folds: wf.folds.map(f => ({ train: [new Date(f.fold.train.startMs).toISOString(), new Date(f.fold.train.endMs).toISOString()],
      test: [new Date(f.fold.test.startMs).toISOString(), new Date(f.fold.test.endMs).toISOString()], selectedConfigHash: f.selectedConfigHash, selectionReason: f.selectionReason,
      testSummary: f.test === null ? null : compact(summarizeTrades(f.test.trades, f.fold.test.startMs, f.fold.test.endMs)) })) };
    log.push("folds=" + folds.length + "; selection objective=net_expectancy under " + protocol.selection.costScenario + " (hypothetical scenario); OOS never visible");
    // Multiple-testing diagnostics over the whole selection span (train + validation), per configuration.
    const runs = grid.map(c => replay(input, candles, c, protocol.selection.costScenario, window));
    const returns = runs.map(r => closedReturns(r.trades, "net"));
    const sharpes = returns.map(r => moments(r)?.sharpe ?? null);
    const valid = sharpes.filter((s): s is number => s !== null);
    let bestIndex = -1;
    returns.forEach((r, i) => { if (r.length > 0 && (bestIndex < 0 || mean(r) > mean(returns[bestIndex]!))) bestIndex = i; });
    outputs["trials"] = grid.length;
    outputs["deflatedSharpe"] = bestIndex < 0 ? { status: "unavailable", reason: "no_closed_trades" } : deflatedSharpeRatio(returns[bestIndex]!, valid);
    const parts = 8;
    const span = window.endMs - window.startMs;
    const perf: (number | null)[][] = [];
    const counts: number[][] = [];
    runs.forEach(r => {
      const closed = r.trades.filter(t => t.status === "closed" && t.netReturn !== null && t.entryAtMs !== null);
      const buckets: number[][] = Array.from({ length: parts }, () => []);
      for (const t of closed) buckets[Math.min(parts - 1, Math.floor(((t.entryAtMs as number) - window.startMs) / (span / parts)))]!.push(Number(t.netReturn));
      perf.push(buckets.map(b => (b.length === 0 ? null : mean(b))));
      counts.push(buckets.map(b => b.length));
    });
    outputs["pbo"] = probabilityOfBacktestOverfitting(perf, counts);
  } else if (family === "s05.robust.grid-neighbourhood") {
    const overrides = protocol.grid;
    const grid = overrides.map(o => ({ ...protocol.baseConfig, ...o, strategyId: protocol.baseConfig.strategyId, timeframe: protocol.baseConfig.timeframe }) as S05Config);
    const objectives = grid.map(c => {
      const s = summarizeTrades(replay(input, candles, c, protocol.selection.costScenario, window).trades, window.startMs, window.endMs);
      return s.expectancy === null ? null : Number(s.expectancy);
    });
    const keys = overrides.map(o => Object.keys(o).sort().join(","));
    const neighbours = overrides.map((o, i) => overrides.map((p, j) => (i !== j && Math.abs(Object.keys(o).length - Object.keys(p).length) === 1 &&
      (Object.keys(o).every(k => k in p) || Object.keys(p).every(k => k in o)) ? j : -1)).filter(j => j >= 0));
    outputs["gridKeys"] = keys;
    outputs["neighbourhood"] = neighbourhoodStability(objectives, neighbours);
  } else if (family === "s05.robust.regime-by-year") {
    const r = replay(input, candles, manifest.config, protocol.selection.costScenario, window);
    const groups = summarizeByGroup(r.trades, calendarYearPeriod);
    outputs["byYear"] = groups.map(g => ({ period: g.key.period, summary: compact(g.summary) }));
  } else if (family === "s05.robust.missing-candles") {
    const stressed = dropCandles(candles, manifest.stress.missingCandleFraction ?? "0", window);
    outputs["droppedCandles"] = candles.length - stressed.length;
    outputs["baseline"] = perScenario(candles, manifest.config);
    outputs["stressed"] = perScenario(stressed, manifest.config);
  } else if (family === "s05.robust.entry-delay") {
    outputs["baseline"] = perScenario(candles, manifest.config);
    outputs["stressed"] = perScenario(candles, manifest.config, { ...input.fill, entryDelayCandles: manifest.stress.entryDelayCandles ?? 1 });
  } else if (family === "s05.robust.slippage") {
    outputs["baseline"] = perScenario(candles, manifest.config);
    outputs["stressed"] = perScenario(candles, manifest.config, input.fill, manifest.stress.slippageMultiplier ?? "1");
  } else if (family === "s05.neg.shuffled-returns") {
    const actual = summarizeTrades(replay(input, candles, manifest.config, "gross_only", window).trades, window.startMs, window.endMs);
    const n = manifest.stress.shuffles ?? 20;
    const dist = Array.from({ length: n }, (_, k) => summarizeTrades(replay(input, shuffledPath(candles, 1000 + k), manifest.config, "gross_only", window).trades, window.startMs, window.endMs).grossExpectancy);
    const defined = dist.filter((x): x is string => x !== null).map(Number);
    const a = actual.grossExpectancy === null ? null : Number(actual.grossExpectancy);
    outputs["actualGrossExpectancy"] = actual.grossExpectancy;
    outputs["shuffledGrossExpectancies"] = dist;
    outputs["empiricalPercentile"] = a === null || defined.length === 0 ? { status: "unavailable", reason: "no_defined_expectancy" }
      : { status: "computed", value: (defined.filter(x => x < a).length / defined.length).toFixed(6), caveats: ["shuffles_destroy_serial_dependence; one-sided; " + n + " paths"] };
  } else if (family === "s05.neg.lookback-permutation") {
    const sorted = { ...manifest.config, lookbacks: [...manifest.config.lookbacks].sort((x, y) => x - y) };
    const a = replay(input, candles, manifest.config, "gross_only", window);
    const b = replay(input, candles, sorted, "gross_only", window);
    outputs["sameConfigHash"] = s05ConfigHash(manifest.config) === s05ConfigHash(sorted);
    outputs["identicalTrades"] = hashObject(a.trades.map(t => [t.entryAtMs, t.grossReturn, t.exitReason])) === hashObject(b.trades.map(t => [t.entryAtMs, t.grossReturn, t.exitReason]));
  } else if (family === "s05.neg.truncation-equivalence") {
    const full = evaluateS05(candles, manifest.config);
    const cut = Math.floor(candles.length * 0.7);
    const prefix = evaluateS05(candles.slice(0, cut), manifest.config);
    outputs["evaluationsCompared"] = prefix.length;
    outputs["prefixIdentical"] = hashObject(prefix) === hashObject(full.slice(0, cut));
  } else if (family === "s05.neg.volume-independence") {
    const altered = candles.map((c, i) => ({ ...c, baseVolume: String(1 + (i % 97) * 13), quoteVolume: c.quoteVolume === null ? null : String(7 + (i % 89) * 101) }));
    const a = replay(input, candles, manifest.config, "gross_only", window);
    const b = replay(input, altered, manifest.config, "gross_only", window);
    const tradeKey = (r: ReplayResult): string => hashObject(r.trades.map(t => [t.entryAtMs, t.entryFillPrice, t.grossReturn, t.exitReason]));
    outputs["identicalDecisions"] = hashObject(a.evaluations.map(e => e.decision)) === hashObject(b.evaluations.map(e => e.decision));
    outputs["identicalTrades"] = tradeKey(a) === tradeKey(b);
    outputs["configHashUnchanged"] = a.manifest.configHash === b.manifest.configHash;
  } else if (family === "s05.neg.whipsaw-fixture") {
    outputs["results"] = perScenario(candles, manifest.config);
  } else {
    return finish("blocked", ["unknown_family:" + family], {}, snapshot);
  }
  return finish("completed", [], outputs, snapshot);
}

function mean(x: readonly number[]): number {
  return x.length === 0 ? NaN : x.reduce((a, b) => a + b, 0) / x.length;
}

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

export interface SeriesReadinessInput {
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  readonly timeframe: CandleTimeframe;
  readonly sourceKind: string;
  readonly dataClass: string;
  readonly eligible: boolean;
  readonly reasons: readonly string[];
}

export interface CostRegisterLike {
  readonly registerVersion: string;
  readonly sources: readonly { readonly item: string; readonly venues: readonly string[]; readonly status: string }[];
}

/**
 * Machine-readable S05 research-readiness report: exactly which
 * prerequisites exist and which remain unavailable. Contains no performance.
 */
export function buildS05Readiness(input: { readonly protocol: S05Protocol; readonly series: readonly SeriesReadinessInput[]; readonly costRegister: CostRegisterLike }): Record<string, unknown> {
  const { protocol } = input;
  const matrix = buildS05ExperimentMatrix(protocol);
  const venues = ["binance", "bybit"];
  const products = ["spot", "linear_perpetual"];
  const expected = protocol.instruments.flatMap(symbol => venues.flatMap(venue => products.flatMap(productType =>
    [protocol.timeframe, ...protocol.researchOnlyTimeframes].map(timeframe => ({ venue, productType, symbol, timeframe })))));
  const status = (item: string, venue: string): string => input.costRegister.sources.find(s => s.item === item && s.venues.includes(venue))?.status ?? "not_registered";
  const seriesRows = expected.map(e => {
    const found = input.series.filter(s => s.venue === e.venue && s.productType === e.productType && s.symbol === e.symbol && s.timeframe === e.timeframe);
    const real = found.filter(s => s.dataClass === "exchange" || s.dataClass === "local_import");
    const eligible = real.some(s => s.eligible) && e.timeframe === protocol.timeframe;
    const perp = e.productType === "linear_perpetual";
    return {
      ...e,
      protocolTimeframe: e.timeframe === protocol.timeframe,
      seriesFound: found.length,
      realDataSeries: real.length,
      eligibleForProtocol: eligible,
      reasons: found.length === 0 ? ["no_series_recorded"] : real.length === 0 ? ["fixture_or_synthetic_only"] : real.flatMap(s => s.reasons),
      grossResearch: eligible ? "possible" : "blocked",
      netResearch: eligible ? (perp ? "blocked_funding_" + status("funding_history", e.venue) : "scenario_based_only_hypothetical_costs") : "blocked",
      portfolioEligibility: perp ? "ineligible_margin_and_liquidation_semantics_" + status("maintenance_margin_rules_and_liquidation_semantics", e.venue) : (eligible ? "spot_possible_with_declared_costs" : "blocked")
    };
  });
  const anyEligible = seriesRows.some(r => r.eligibleForProtocol);
  return {
    schema: "vie-s05-research-readiness-v1",
    evidence: "readiness only: no performance is reported or implied",
    strategy: { strategyId: protocol.baseConfig.strategyId, version: protocol.baseConfig.version, configHash: s05ConfigHash(protocol.baseConfig), status: "research_candidate_not_approved" },
    protocol: { protocolId: protocol.protocolId, hash: protocolHash(protocol), status: protocol.status, frozenAt: protocol.frozenAt, windows: protocol.windows, minimums: protocol.minimums },
    grid: { size: protocol.grid.length, configHashes: protocol.grid.map(o => s05ConfigHash({ ...protocol.baseConfig, ...o, strategyId: protocol.baseConfig.strategyId, timeframe: protocol.baseConfig.timeframe } as S05Config)) },
    experiments: {
      matrixHash: matrixHash(matrix),
      total: matrix.length,
      byKind: Object.fromEntries(["core", "robustness", "negative_control"].map(k => [k, matrix.filter(m => m.kind === k).length])),
      realDataRunnable: anyEligible ? matrix.filter(m => m.dataRequirement === "frozen_protocol_eligible_series").map(m => m.experimentId) : [],
      realDataBlocked: anyEligible ? [] : matrix.filter(m => m.dataRequirement !== "fixture_only").map(m => m.experimentId),
      fixtureSoftwareChecks: matrix.filter(m => m.dataRequirement === "fixture_only").map(m => m.experimentId)
    },
    series: seriesRows,
    costs: {
      primaryNet: "unavailable: owner-approved venue fee schedule required (" + input.costRegister.registerVersion + ")",
      scenarios: protocol.costs.scenarios.map(s => ({ label: s.label, basis: s.basis, hypothetical: true })),
      unknownCostsAsZero: false,
      register: input.costRegister.sources.map(s => ({ item: s.item, venues: s.venues, status: s.status }))
    },
    perpetuals: { funding: "unavailable_never_zero", marginAndLiquidation: "unverified_ineligible_for_portfolio", leverage: { declaredDefault: "10x_margin_only", "25x": "disabled" } },
    statistics: { minimumClosedTradesForInference: MIN_TRADES_FOR_INFERENCE, diagnosticsVersion: DIAGNOSTICS_VERSION, deflatedSharpe: "computed only with >= 2 trials and >= 30 closed trades", pbo: "computed only with 4-16 even partitions and >= 5 closed trades per partition per configuration" },
    conclusion: anyEligible ? "real-data research can start for eligible series; nothing is validated" : "no qualified real history: no S05 performance conclusion is possible",
    prerequisitesRemaining: [
      ...(anyEligible ? [] : ["rights-approved klines source (no source approved in the rights register)", "qualified historical series passing coverage integrity for BTCUSDT/ETHUSDT/SOLUSDT 1d"]),
      "owner-approved venue fee schedule (primary net result)",
      "rights-cleared funding history (perpetual net)",
      "verified margin tiers and liquidation semantics (perpetual portfolio eligibility)"
    ]
  };
}

// ---------------------------------------------------------------------------
// Deterministic synthetic fixtures (software checks only; never evidence)
// ---------------------------------------------------------------------------

/**
 * A synthetic daily series covering the frozen protocol's windows. "cycles"
 * alternates trends and ranges; "whipsaw" produces repeated false breakouts.
 * Prices are generated with a seeded PRNG and are labelled source
 * "synthetic_fixture" — they are not, and must never be presented as,
 * exchange data.
 */
export function syntheticS05Fixture(kind: "cycles" | "whipsaw", symbol = "BTCUSDT", timeframe: CandleTimeframe = "1d", startMs = Date.UTC(2019, 0, 1), endMs = Date.UTC(2026, 11, 1)): Candle[] {
  const tf = TIMEFRAME_MS[timeframe];
  const rnd = seededRandom(kind === "cycles" ? 20190101 : 777);
  const out: Candle[] = [];
  let price = 100;
  for (let t = startMs, i = 0; t < endMs; t += tf, i += 1) {
    const phase = Math.floor(i / (kind === "cycles" ? 120 : 9)) % 4;
    const drift = kind === "cycles" ? [0.004, 0, -0.003, 0.0005][phase]! : [0.012, -0.012, 0.01, -0.01][phase]!;
    const open = price;
    const close = Math.max(1, open * (1 + drift + (rnd() - 0.5) * 0.03));
    const high = Math.max(open, close) * (1 + rnd() * 0.01);
    const low = Math.min(open, close) * (1 - rnd() * 0.01);
    price = close;
    const f = (x: number): string => x.toFixed(4);
    out.push({ series: { venue: "binance", productType: "spot", symbol, timeframe }, openTimeMs: t, closeTimeMs: t + tf, open: f(open), high: f(high), low: f(low), close: f(close),
      baseVolume: String(1000 + (i % 37) * 10), quoteVolume: f(close * (1000 + (i % 37) * 10)), tradeCount: 100, isFinal: true, source: "synthetic_fixture" });
  }
  return out;
}
