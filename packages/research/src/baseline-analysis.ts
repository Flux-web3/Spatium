import { TIMEFRAME_MS, decCmp, decRatio, decSub, decAbs, type CandleSeriesKey, type CandleTimeframe } from "@vie-mavi/domain";
import {
  BASELINE_ENGINE_VERSION,
  baselinePolicyHash,
  computeBaselineV2,
  indexObservations,
  proposedBaselinePolicy,
  unalignedControlPolicy,
  type BaselinePolicyDocument,
  type BaselineTimeframe,
  type BaselineV2Status,
  type ObservationFlag,
  type VolumeObservation
} from "./baseline-policy.js";
import { hashObject } from "./hash.js";

/**
 * VIE-001 offline sensitivity and coverage harness.
 *
 * DETERMINISTIC SYNTHETIC FIXTURES ONLY. Results describe how each policy
 * BEHAVES on controlled inputs (software correctness and calculation
 * behaviour). The "ground truth" is artificial (injected events), so
 * detection and false-positive rates say nothing about real-market
 * predictive power. The RVOL threshold below is an analysis constant, not a
 * production alert threshold.
 */
export const BASELINE_COMPARISON_SCHEMA = "vie-baseline-policy-comparison-v1";
export const ANALYSIS_RVOL_THRESHOLD = "3";
const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Monday 2024-01-22 00:00 UTC: the evaluation span crosses the January → February month boundary. */
export const ANALYSIS_T0 = Date.UTC(2024, 0, 22);
const HISTORY_DAYS = 15;
const EVAL_FROM_DAY = 8;
const EVAL_DAYS = 7;

export interface FixtureScenario {
  readonly id: string;
  readonly description: string;
  readonly timeframe: CandleTimeframe;
  readonly observations: readonly VolumeObservation[];
  /** Open times where an anomaly was injected (artificial ground truth); empty = no anomaly anywhere. */
  readonly anomalies: readonly number[];
  /** Sustained anomaly start (for detection delay), if any. */
  readonly sustainedStartMs: number | null;
}

const SERIES: CandleSeriesKey = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };

/** Deterministic hash-based pseudo-random fraction in [0, 1) (no Math.random). */
function unit(seed: string): number {
  return parseInt(hashObject(seed).slice(0, 8), 16) / 0x1_0000_0000;
}

function diurnal(t: number): number {
  const hour = new Date(t).getUTCHours();
  const weekday = new Date(t).getUTCDay();
  const session = hour >= 13 && hour <= 15 ? 4000 : 0;
  const weekend = weekday === 0 || weekday === 6 ? 0.7 : 1;
  return Math.round((1000 + session) * weekend);
}

function build(id: string, description: string, value: (t: number, i: number) => number | null, opts: {
  timeframe?: CandleTimeframe; flags?: (t: number) => ObservationFlag[]; final?: (t: number) => boolean; anomalies?: number[]; sustainedStartMs?: number | null; days?: number;
} = {}): FixtureScenario {
  const timeframe = opts.timeframe ?? "1h";
  const tf = TIMEFRAME_MS[timeframe];
  const series = { ...SERIES, timeframe };
  const observations: VolumeObservation[] = [];
  const end = ANALYSIS_T0 + (opts.days ?? HISTORY_DAYS) * DAY;
  for (let t = ANALYSIS_T0, i = 0; t < end; t += tf, i += 1) {
    const v = value(t, i);
    const flags = opts.flags?.(t) ?? [];
    if (v === null && flags.length === 0) continue; // missing window: absent
    observations.push({ series, openTimeMs: t, closeTimeMs: t + tf, measure: "quote_turnover", provenance: "candle",
      value: v === null ? null : String(v), final: opts.final?.(t) ?? true, flags });
  }
  return { id, description, timeframe, observations, anomalies: opts.anomalies ?? [], sustainedStartMs: opts.sustainedStartMs ?? null };
}

export function baselineFixtureScenarios(): readonly FixtureScenario[] {
  const d = (day: number, hour: number): number => ANALYSIS_T0 + day * DAY + hour * HOUR;
  const spikeAt = d(11, 10);
  const surgeStart = d(12, 9);
  const surge = new Set([0, 1, 2, 3, 4, 5].map(k => surgeStart + k * HOUR));
  const outlierHistoric = d(5, 14);
  return [
    build("regular", "Flat 1000 turnover every hour (no seasonality, no anomaly).", () => 1000),
    build("diurnal", "Recurring 13:00–15:00 UTC session (5x) and 0.7x weekends; no anomaly.", t => diurnal(t)),
    build("spike", "Diurnal plus a single 6x spike at day 11 10:00 UTC.", t => diurnal(t) * (t === spikeAt ? 6 : 1), { anomalies: [spikeAt] }),
    build("sustained_surge", "Diurnal plus a 4x surge for six consecutive hours from day 12 09:00 UTC.", t => diurnal(t) * (surge.has(t) ? 4 : 1),
      { anomalies: [...surge], sustainedStartMs: surgeStart }),
    build("gradual_expansion", "Diurnal growing 6% per day (no single anomaly).", (t, i) => Math.round(diurnal(t) * (1 + 0.06 * Math.floor(i / 24)))),
    build("sudden_decline", "Diurnal falling to 30% from day 10 (no high-volume anomaly).", t => Math.round(diurnal(t) * (t >= d(10, 0) ? 0.3 : 1))),
    build("measured_zero", "Diurnal with measured zero turnover 00:00–05:00 on days 4–6 and 9.", t => {
      const day = Math.floor((t - ANALYSIS_T0) / DAY);
      const hour = new Date(t).getUTCHours();
      return (day >= 4 && day <= 6) || day === 9 ? (hour <= 5 ? 0 : diurnal(t)) : diurnal(t);
    }),
    build("missing_20pct", "Diurnal with ~20% of windows absent (deterministic).", t => (unit("miss:" + t) < 0.2 ? null : diurnal(t))),
    build("stale", "Diurnal with ~15% of windows flagged stale (value withheld).", t => (unit("stale:" + t) < 0.15 ? null : diurnal(t)),
      { flags: t => (unit("stale:" + t) < 0.15 ? ["stale"] : []) }),
    build("maintenance", "Diurnal with a weekly Wednesday 02:00–05:59 UTC maintenance block (flagged, no value).", t => {
      const date = new Date(t);
      return date.getUTCDay() === 3 && date.getUTCHours() >= 2 && date.getUTCHours() <= 5 ? null : diurnal(t);
    }, { flags: t => { const date = new Date(t); return date.getUTCDay() === 3 && date.getUTCHours() >= 2 && date.getUTCHours() <= 5 ? ["maintenance"] : []; } }),
    build("partial_current", "Diurnal where every window of day 12 is still open (not final).", t => diurnal(t), { final: t => t < d(12, 0) || t >= d(13, 0) }),
    build("outlier", "Diurnal with one historic 20x outlier at day 5 14:00 UTC inside later baselines.", t => diurnal(t) * (t === outlierHistoric ? 20 : 1)),
    build("mapping_change", "Diurnal; mapping unverified for days 6–8 (windows flagged, values withheld).", t => {
      const day = Math.floor((t - ANALYSIS_T0) / DAY);
      return day >= 6 && day <= 8 ? null : diurnal(t);
    }, { flags: t => { const day = Math.floor((t - ANALYSIS_T0) / DAY); return day >= 6 && day <= 8 ? ["unverified_mapping"] : []; } }),
    build("sparse_daily", "Daily candles, 15 days, regular turnover (thin sample).", () => 24_000, { timeframe: "1d" })
  ];
}

export interface PolicyVariant {
  readonly id: string;
  readonly label: string;
  readonly policy: BaselinePolicyDocument;
}

/** The variants compared: the proposal, one change at a time, and the unaligned research control. */
export function baselinePolicyVariants(): readonly PolicyVariant[] {
  const p = proposedBaselinePolicy();
  const v = (id: string, label: string, patch: Partial<BaselinePolicyDocument>): PolicyVariant =>
    ({ id, label, policy: { ...p, ...patch, version: p.version + "-" + id } });
  return [
    { id: "proposed", label: "Proposed: same-UTC-slot, min 5 of 7, diagnostic outliers, measured zero eligible, no floor; 1d unsupported", policy: p },
    v("min3", "Minimum eligible samples 3", { minimumEligibleSamples: 3 }),
    v("min4", "Minimum eligible samples 4", { minimumEligibleSamples: 4 }),
    v("min6", "Minimum eligible samples 6", { minimumEligibleSamples: 6 }),
    v("min7", "Minimum eligible samples 7 (all slots required)", { minimumEligibleSamples: 7 }),
    v("outlier_exclude", "MAD outliers excluded from eligibility (changes the sample, not the statistic)", { outliers: { mode: "exclude_from_eligibility", madThreshold: "5" } }),
    v("zero_exclude", "Measured zero windows excluded", { measuredZero: "exclude" }),
    v("floor_100", "Minimum baseline floor 100 (quote units)", { floor: { minimumBaselineValue: "100" } }),
    v("daily_supported", "1d supported (at most 7 daily samples)", { timeframes: { ...p.timeframes, "1d": "supported" } }),
    { id: "unaligned_control", label: "Research control: all windows in the prior seven days (not a production baseline)", policy: unalignedControlPolicy(p) }
  ];
}

interface EvaluationOutcome {
  readonly openTimeMs: number;
  readonly status: BaselineV2Status;
  readonly relativeVolume: string | null;
  readonly sampleCount: number;
  readonly baselineMean: string | null;
}

function evaluate(scenario: FixtureScenario, policy: BaselinePolicyDocument): EvaluationOutcome[] {
  const index = indexObservations(scenario.observations);
  const tf = TIMEFRAME_MS[scenario.timeframe];
  const series = scenario.observations[0]!.series;
  const out: EvaluationOutcome[] = [];
  const from = ANALYSIS_T0 + EVAL_FROM_DAY * DAY;
  const to = from + EVAL_DAYS * DAY;
  for (let t = from; t < to; t += tf) {
    const o = computeBaselineV2({ series, observations: index, historyStartMs: ANALYSIS_T0, observationOpenTimeMs: t, evaluatedAtMs: t + tf, policy });
    out.push({ openTimeMs: t, status: o.status, relativeVolume: o.relativeVolume, sampleCount: o.sampleCount, baselineMean: o.baselineMean });
  }
  return out;
}

const flagged = (o: EvaluationOutcome): boolean => o.status === "ready" && o.relativeVolume !== null && decCmp(o.relativeVolume, ANALYSIS_RVOL_THRESHOLD) >= 0;
const ratio = (n: number, d: number): string | null => (d === 0 ? null : decRatio(String(n), String(d)));

function summarise(scenario: FixtureScenario, variant: PolicyVariant, outcomes: readonly EvaluationOutcome[]): Record<string, unknown> {
  const statusCounts: Record<string, number> = {};
  for (const o of outcomes) statusCounts[o.status] = (statusCounts[o.status] ?? 0) + 1;
  const ready = outcomes.filter(o => o.status === "ready");
  const truth = new Set(scenario.anomalies);
  const inWindowTruth = outcomes.filter(o => truth.has(o.openTimeMs));
  const detected = inWindowTruth.filter(flagged).length;
  const falsePositives = ready.filter(o => !truth.has(o.openTimeMs) && flagged(o)).length;
  const lowRelativeVolume = ready.filter(o => o.relativeVolume !== null && decCmp(o.relativeVolume, "0.5") <= 0).length;
  const negatives = ready.filter(o => !truth.has(o.openTimeMs)).length;
  let detectionDelaySlots: number | null = null;
  if (scenario.sustainedStartMs !== null) {
    const tf = TIMEFRAME_MS[scenario.timeframe];
    const first = outcomes.find(o => truth.has(o.openTimeMs) && flagged(o));
    detectionDelaySlots = first === undefined ? null : (first.openTimeMs - scenario.sustainedStartMs) / tf;
  }
  const samples = outcomes.map(o => o.sampleCount);
  return {
    scenario: scenario.id,
    policy: variant.id,
    evaluations: outcomes.length,
    statusCounts,
    availability: ratio(ready.length, outcomes.length),
    suppressionRate: ratio(outcomes.length - ready.length, outcomes.length),
    eligibleSamples: { min: Math.min(...samples), max: Math.max(...samples), mean: ratio(samples.reduce((a, b) => a + b, 0), samples.length) },
    groundTruthAnomalies: inWindowTruth.length,
    detected,
    detectionRate: ratio(detected, inWindowTruth.length),
    detectionDelaySlots,
    falsePositives,
    falsePositiveRate: ratio(falsePositives, negatives),
    lowRelativeVolumeWindows: lowRelativeVolume
  };
}

/** Outlier sensitivity: largest relative change in the baseline mean caused by one injected historic outlier. */
function outlierSensitivity(variants: readonly PolicyVariant[]): Record<string, unknown>[] {
  const scenarios = baselineFixtureScenarios();
  const clean = scenarios.find(s => s.id === "diurnal")!;
  const dirty = scenarios.find(s => s.id === "outlier")!;
  return variants.filter(v => v.policy.alignment === "same_utc_slot").map(v => {
    const a = evaluate(clean, v.policy);
    const b = evaluate(dirty, v.policy);
    let max = "0";
    let affected = 0;
    a.forEach((x, i) => {
      const y = b[i]!;
      if (x.baselineMean === null || y.baselineMean === null || decCmp(x.baselineMean, "0") === 0) return;
      const change = decRatio(decAbs(decSub(y.baselineMean, x.baselineMean)), x.baselineMean);
      if (decCmp(change, "0") > 0) affected += 1;
      if (decCmp(change, max) > 0) max = change;
    });
    return { policy: v.id, affectedEvaluations: affected, maxRelativeMeanChange: max };
  });
}

/** Availability of the proposal as the fraction of missing windows grows. */
function missingSensitivity(variant: PolicyVariant): Record<string, unknown>[] {
  return [0, 0.1, 0.2, 0.3, 0.4, 0.5].map(fraction => {
    const scenario = build("missing_" + fraction, "", t => (unit("ms:" + t) < fraction ? null : diurnal(t)));
    const outcomes = evaluate(scenario, variant.policy);
    return { missingFraction: String(fraction), policy: variant.id, availability: ratio(outcomes.filter(o => o.status === "ready").length, outcomes.length) };
  });
}

/** Stability between adjacent minimum-sample policies: share of evaluations with identical status and RVOL. */
function stability(results: Map<string, Map<string, EvaluationOutcome[]>>): Record<string, unknown>[] {
  const pairs: [string, string][] = [["min3", "min4"], ["min4", "proposed"], ["proposed", "min6"], ["min6", "min7"], ["proposed", "outlier_exclude"], ["proposed", "zero_exclude"], ["proposed", "floor_100"]];
  return pairs.map(([a, b]) => {
    let same = 0;
    let total = 0;
    for (const byPolicy of results.values()) {
      const x = byPolicy.get(a)!;
      const y = byPolicy.get(b)!;
      x.forEach((o, i) => {
        total += 1;
        if (o.status === y[i]!.status && o.relativeVolume === y[i]!.relativeVolume) same += 1;
      });
    }
    return { from: a, to: b, identicalShare: ratio(same, total), evaluations: total };
  });
}

/** Sample structure of a seven-calendar-day baseline per timeframe (arithmetic; no data needed). */
export function timeframeAnalysis(policy: BaselinePolicyDocument = proposedBaselinePolicy()): Record<string, unknown>[] {
  const tfs: BaselineTimeframe[] = ["1m", "5m", "15m", "1h", "4h", "1d"];
  return tfs.map(tf => {
    const perDay = DAY / TIMEFRAME_MS[tf];
    const aligned = 7;
    return {
      timeframe: tf,
      windowsPerDay: perDay,
      alignedSamplesMax: aligned,
      unalignedSamplesMax: 7 * perDay,
      proposedSupport: policy.timeframes[tf],
      historyDaysUntilFirstReady: policy.minimumEligibleSamples,
      relativeStandardErrorFactor: { minimum: (1 / Math.sqrt(policy.minimumEligibleSamples)).toFixed(4), full: (1 / Math.sqrt(aligned)).toFixed(4) },
      baselineRowsPerSeriesPerDay: perDay,
      candidateReadsPerEvaluation: { aligned, unaligned: 7 * perDay },
      weekdayBalance: "balanced (one sample per weekday) only when all 7 samples are eligible",
      note: tf === "1d"
        ? "Aligned and unaligned are identical (the 7 prior daily candles). 7 samples, each a different weekday, with no intraday seasonality to remove; the lookback is never widened, so the proposal returns unsupported_timeframe. Alternatives (owner decision): accept 7-sample daily baselines; or a separately approved longer daily statistic."
        : "At most 7 like-for-like samples regardless of timeframe; finer timeframes add windows per day, not samples per baseline."
    };
  });
}

/** Full deterministic comparison report (machine-readable). */
export function buildBaselinePolicyComparison(): Record<string, unknown> {
  const variants = baselinePolicyVariants();
  const scenarios = baselineFixtureScenarios();
  const outcomes = new Map<string, Map<string, EvaluationOutcome[]>>();
  const results: Record<string, unknown>[] = [];
  for (const scenario of scenarios) {
    const byPolicy = new Map<string, EvaluationOutcome[]>();
    for (const variant of variants) {
      const o = evaluate(scenario, variant.policy);
      byPolicy.set(variant.id, o);
      results.push(summarise(scenario, variant, o));
    }
    if (scenario.timeframe === "1h") outcomes.set(scenario.id, byPolicy);
  }
  // Isolation checks: a foreign-series, foreign-measure or foreign-provenance observation is refused, never blended.
  const base = scenarios[0]!.observations;
  const isolation = [
    { case: "other_venue_series", mutate: (o: VolumeObservation): VolumeObservation => ({ ...o, series: { ...o.series, venue: "bybit" } }) },
    { case: "spot_vs_perpetual", mutate: (o: VolumeObservation): VolumeObservation => ({ ...o, series: { ...o.series, productType: "linear_perpetual" } }) },
    { case: "base_volume_substituted", mutate: (o: VolumeObservation): VolumeObservation => ({ ...o, measure: "base_volume" }) },
    { case: "trade_derived_substituted", mutate: (o: VolumeObservation): VolumeObservation => ({ ...o, provenance: "trade_derived" }) }
  ].map(c => {
    const mixed = base.map((o, i) => (i === 5 ? c.mutate(o) : o));
    try {
      computeBaselineV2({ series: base[0]!.series, observations: indexObservations(mixed), historyStartMs: ANALYSIS_T0, observationOpenTimeMs: ANALYSIS_T0 + 8 * DAY, evaluatedAtMs: ANALYSIS_T0 + 9 * DAY, policy: proposedBaselinePolicy() });
      return { case: c.case, outcome: "accepted" };
    } catch {
      return { case: c.case, outcome: "refused" };
    }
  });
  return {
    schema: BASELINE_COMPARISON_SCHEMA,
    engineVersion: BASELINE_ENGINE_VERSION,
    evidenceClass: "deterministic_synthetic_fixtures_software_behaviour_only_not_real_market_evidence",
    analysisRvolThreshold: ANALYSIS_RVOL_THRESHOLD,
    analysisNote: "Ground truth is injected; detection and false-positive rates describe calculation behaviour on fixtures, not predictive power. The threshold is an analysis constant, not a production alert threshold.",
    evaluationSpan: { from: new Date(ANALYSIS_T0 + EVAL_FROM_DAY * DAY).toISOString(), days: EVAL_DAYS, historyStart: new Date(ANALYSIS_T0).toISOString() },
    policies: variants.map(v => ({ id: v.id, label: v.label, version: v.policy.version, status: v.policy.status, purpose: v.policy.purpose, hash: baselinePolicyHash(v.policy) })),
    scenarios: scenarios.map(s => ({ id: s.id, description: s.description, timeframe: s.timeframe, observations: s.observations.length, anomalies: s.anomalies.length })),
    results,
    outlierSensitivity: outlierSensitivity(variants),
    missingSensitivity: missingSensitivity(variants[0]!),
    stability: stability(outcomes),
    isolation,
    timeframes: timeframeAnalysis()
  };
}
