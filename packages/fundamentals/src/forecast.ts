import { FundamentalsError, parseInstant } from "./common.js";

/**
 * Out-of-sample forecast research evaluation. Research only: releaseStatus is always NOT_RELEASED and
 * REVIEW_ELIGIBLE_NOT_RELEASED means "a human may review it", never "deploy it".
 * Provenance: adapted from Synodos PR #10 forecastResearch.ts. SPATIUM additions: labels must be available
 * by evaluation time (labelAvailableAt <= evaluatedAt), and a NO_SKILL_OVER_BASELINE status separates
 * "worse than prevalence" from "miscalibrated".
 */
export const FORECAST_RESEARCH_TARGETS = ["UPSIDE", "DOWNSIDE", "VOLATILITY_EXPANSION"] as const;
export type ForecastTarget = (typeof FORECAST_RESEARCH_TARGETS)[number];
export const FORECAST_GATES = Object.freeze({ minSamples: 100, minPositives: 20, minNegatives: 20, minClusters: 30, maxEce: 0.05, bins: 10 });

export interface ForecastSample {
  readonly sampleId: string;
  readonly assetId: string;
  readonly target: ForecastTarget;
  readonly probability: number;
  readonly outcome: boolean;
  readonly eventClusterId: string;
  readonly dataClass: "SYNTHETIC" | "VENUE_API";
  readonly trainingCutoffAt: string;
  readonly issuedAt: string;
  readonly targetWindowStart: string;
  readonly targetWindowEnd: string;
  readonly labelAvailableAt: string;
}
export interface CalibrationBin { readonly lower: number; readonly upper: number; readonly count: number; readonly meanPredicted: number | null; readonly observedFrequency: number | null }
export type ForecastReviewStatus = "INSUFFICIENT_OUT_OF_SAMPLE_DATA" | "SYNTHETIC_ONLY_NOT_ELIGIBLE" | "MIXED_DATA_CLASS_NOT_ELIGIBLE"
  | "CALIBRATION_NOT_ACCEPTABLE" | "NO_SKILL_OVER_BASELINE" | "REVIEW_ELIGIBLE_NOT_RELEASED";
export interface ForecastTargetEvaluation {
  readonly target: ForecastTarget; readonly sampleCount: number; readonly positives: number; readonly negatives: number;
  readonly independentEventClusters: number; readonly brierScore: number | null; readonly logLoss: number | null;
  readonly expectedCalibrationError: number | null; readonly brierSkillScore: number | null; readonly rocAuc: number | null;
  readonly calibrationBins: readonly CalibrationBin[]; readonly reviewStatus: ForecastReviewStatus;
}
export interface ForecastEvaluation {
  readonly modelVersion: string; readonly methodologyVersion: string; readonly dataClass: "SYNTHETIC" | "VENUE_API" | "MIXED" | "NONE";
  readonly sampleCount: number; readonly evaluatedAt: string; readonly releaseStatus: "NOT_RELEASED"; readonly targets: readonly ForecastTargetEvaluation[];
}

function validate(samples: readonly ForecastSample[], evaluatedAt: number): void {
  const ids = new Set<string>();
  const groups = new Map<string, ForecastSample[]>();
  for (const s of samples) {
    if (ids.has(s.sampleId)) throw new FundamentalsError("DUPLICATE_SAMPLE_ID", "Sample ids must be unique.");
    ids.add(s.sampleId);
    if (!(FORECAST_RESEARCH_TARGETS as readonly string[]).includes(s.target)) throw new FundamentalsError("INVALID_TARGET", "Unknown target " + s.target + ".");
    if (!Number.isFinite(s.probability) || s.probability < 0 || s.probability > 1) throw new FundamentalsError("INVALID_PROBABILITY", "Probabilities must be within [0, 1].");
    const [tr, is, st, en, lb] = [s.trainingCutoffAt, s.issuedAt, s.targetWindowStart, s.targetWindowEnd, s.labelAvailableAt].map((v, i) => parseInstant(v, ["trainingCutoffAt", "issuedAt", "targetWindowStart", "targetWindowEnd", "labelAvailableAt"][i]!));
    if (!(tr! < is! && is! <= st! && st! < en! && en! <= lb!)) throw new FundamentalsError("OUT_OF_SAMPLE_TIME_ORDER_INVALID", "Required: training cut-off < issue <= target start < target end <= label availability.");
    if (lb! > evaluatedAt) throw new FundamentalsError("LABEL_NOT_AVAILABLE_AT_EVALUATION", "A label became available after the evaluation time (look-ahead).");
    const key = s.assetId + ":" + s.target;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  for (const rows of groups.values()) {
    rows.sort((a, b) => Date.parse(a.targetWindowStart) - Date.parse(b.targetWindowStart));
    for (let i = 1; i < rows.length; i += 1) {
      if (Date.parse(rows[i]!.targetWindowStart) < Date.parse(rows[i - 1]!.targetWindowEnd)) throw new FundamentalsError("OVERLAPPING_HOLDOUT_WINDOWS", "Holdout windows overlap for the same asset and target.");
    }
  }
}

function rocAuc(rows: readonly ForecastSample[]): number | null {
  const pos = rows.filter(r => r.outcome).length;
  const neg = rows.length - pos;
  if (pos === 0 || neg === 0) return null;
  const sorted = [...rows].sort((a, b) => a.probability - b.probability);
  let rankSum = 0;
  for (let i = 0; i < sorted.length;) {
    let j = i + 1;
    while (j < sorted.length && sorted[j]!.probability === sorted[i]!.probability) j += 1;
    const avg = (i + 1 + j) / 2;
    for (let k = i; k < j; k += 1) if (sorted[k]!.outcome) rankSum += avg;
    i = j;
  }
  return (rankSum - pos * (pos + 1) / 2) / (pos * neg);
}

function evaluateTarget(target: ForecastTarget, all: readonly ForecastSample[]): ForecastTargetEvaluation {
  const rows = all.filter(s => s.target === target);
  const n = rows.length;
  const positives = rows.filter(r => r.outcome).length;
  const negatives = n - positives;
  const clusters = new Set(rows.map(r => r.eventClusterId)).size;
  const B = FORECAST_GATES.bins;
  const bins: CalibrationBin[] = Array.from({ length: B }, (_, i) => {
    const lower = i / B, upper = (i + 1) / B;
    const m = rows.filter(r => r.probability >= lower && (i === B - 1 ? r.probability <= upper : r.probability < upper));
    return m.length === 0 ? { lower, upper, count: 0, meanPredicted: null, observedFrequency: null }
      : { lower, upper, count: m.length, meanPredicted: m.reduce((s, r) => s + r.probability, 0) / m.length, observedFrequency: m.filter(r => r.outcome).length / m.length };
  });
  if (n === 0) return { target, sampleCount: 0, positives: 0, negatives: 0, independentEventClusters: 0, brierScore: null, logLoss: null,
    expectedCalibrationError: null, brierSkillScore: null, rocAuc: null, calibrationBins: bins, reviewStatus: "INSUFFICIENT_OUT_OF_SAMPLE_DATA" };
  const eps = 1e-15;
  const brier = rows.reduce((s, r) => s + (r.probability - Number(r.outcome)) ** 2, 0) / n;
  const logLoss = rows.reduce((s, r) => { const p = Math.min(1 - eps, Math.max(eps, r.probability)); return s - (r.outcome ? Math.log(p) : Math.log(1 - p)); }, 0) / n;
  const ece = bins.reduce((s, b) => b.count === 0 || b.meanPredicted === null || b.observedFrequency === null ? s : s + (b.count / n) * Math.abs(b.meanPredicted - b.observedFrequency), 0);
  const prevalence = positives / n;
  const baseline = prevalence * (1 - prevalence);
  const skill = baseline > 0 ? 1 - brier / baseline : null;
  const classes = new Set(rows.map(r => r.dataClass));
  const reviewStatus: ForecastReviewStatus =
    classes.size > 1 ? "MIXED_DATA_CLASS_NOT_ELIGIBLE"
    : classes.has("SYNTHETIC") ? "SYNTHETIC_ONLY_NOT_ELIGIBLE"
    : n < FORECAST_GATES.minSamples || positives < FORECAST_GATES.minPositives || negatives < FORECAST_GATES.minNegatives || clusters < FORECAST_GATES.minClusters ? "INSUFFICIENT_OUT_OF_SAMPLE_DATA"
    : ece > FORECAST_GATES.maxEce + 1e-12 ? "CALIBRATION_NOT_ACCEPTABLE"
    : skill === null || skill <= 0 ? "NO_SKILL_OVER_BASELINE"
    : "REVIEW_ELIGIBLE_NOT_RELEASED";
  return { target, sampleCount: n, positives, negatives, independentEventClusters: clusters, brierScore: brier, logLoss,
    expectedCalibrationError: ece, brierSkillScore: skill, rocAuc: rocAuc(rows), calibrationBins: bins, reviewStatus };
}

export function evaluateForecastResearch(input: { readonly modelVersion: string; readonly methodologyVersion: string; readonly evaluatedAt: string; readonly samples: readonly ForecastSample[] }): ForecastEvaluation {
  const evaluatedAt = parseInstant(input.evaluatedAt, "evaluatedAt");
  validate(input.samples, evaluatedAt);
  const classes = new Set(input.samples.map(s => s.dataClass));
  const dataClass = classes.size === 0 ? "NONE" : classes.size > 1 ? "MIXED" : [...classes][0]!;
  return { modelVersion: input.modelVersion, methodologyVersion: input.methodologyVersion, dataClass, sampleCount: input.samples.length,
    evaluatedAt: new Date(evaluatedAt).toISOString(), releaseStatus: "NOT_RELEASED", targets: FORECAST_RESEARCH_TARGETS.map(t => evaluateTarget(t, input.samples)) };
}
