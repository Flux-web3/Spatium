import {
  TIMEFRAME_MS,
  dec,
  decAbs,
  decAdd,
  decCmp,
  decDiv,
  decIsZero,
  decMul,
  decRatio,
  decSub,
  decSum,
  seriesKeyString,
  type Candle,
  type CandleSeriesKey,
  type CandleTimeframe
} from "@vie-mavi/domain";
import { hashObject } from "./hash.js";

/**
 * VIE-001 baseline policy framework (schema vie-baseline-policy-v2).
 *
 * The primary statistic is FIXED and owner-approved: the arithmetic mean of
 * eligible completed observations from the preceding seven calendar days.
 * Everything else that the owner has not decided (issue #1) is an explicit,
 * hashed field of a policy document. The same policy document and the same
 * observations always give the same observation and the same hashes. A
 * policy change is a new policy document (new version and hash); stored
 * observations are never recomputed under another policy's identity.
 *
 * Status `provisional` means an engineering proposal; only a document with
 * `status: "approved"` and an approval record may be described as approved.
 */
export const BASELINE_POLICY_SCHEMA = "vie-baseline-policy-v2";
export const BASELINE_ENGINE_VERSION = "vie-baseline-engine-v2" as const;

export type TimeframeSupport = "supported" | "unsupported_insufficient_sample";
/** VIE-001's versioned baseline policy has its own timeframe contract. It is not the trade-timeframe allowlist. */
export type BaselineTimeframe = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";
export type VolumeMeasure = "quote_turnover" | "base_volume";
export type VolumeProvenance = "candle" | "trade_derived";

export interface BaselinePolicyDocument {
  readonly schema: typeof BASELINE_POLICY_SCHEMA;
  readonly policyId: string;
  /** Globally unique policy version (one hash per version). */
  readonly version: string;
  readonly status: "provisional" | "approved";
  readonly approval: null | { readonly decidedBy: string; readonly decidedAt: string; readonly reference: string };
  /** production_candidate: may drive RVOL; research_control: comparison only, never production. */
  readonly purpose: "production_candidate" | "research_control";
  readonly statistic: "arithmetic_mean";
  readonly lookbackCalendarDays: 7;
  /**
   * same_utc_slot: candidates are the observations opening at t − k·24h, k = 1..7.
   * all_prior_7d: every observation opening in [t − 7d, t) (unaligned research control only).
   */
  readonly alignment: "same_utc_slot" | "all_prior_7d";
  readonly timestamps: "utc_epoch_ms_open_time_grid";
  readonly minimumEligibleSamples: number;
  readonly timeframes: Readonly<Record<BaselineTimeframe, TimeframeSupport>>;
  readonly currentWindow: { readonly partial: "exclude"; readonly maxCurrentAgeMs: number | null };
  readonly missing: "exclude_never_zero";
  readonly maintenance: "exclude_with_reason";
  readonly stale: "exclude_with_reason";
  readonly unverifiedMapping: "exclude_with_reason";
  readonly measuredZero: "eligible" | "exclude";
  readonly outliers: { readonly mode: "diagnostic_only" | "exclude_from_eligibility"; readonly madThreshold: string };
  readonly floor: { readonly minimumBaselineValue: string | null };
  readonly volume: { readonly measure: VolumeMeasure; readonly provenance: VolumeProvenance };
  readonly zeroBaseline: "suppress_relative_volume";
  readonly recalculation: "new_policy_version_never_rewrite";
}

export class BaselinePolicyError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BaselinePolicyError";
  }
}

const ALL_TIMEFRAMES: readonly BaselineTimeframe[] = ["1m", "5m", "15m", "1h", "4h", "1d"];

export function validateBaselinePolicy(p: BaselinePolicyDocument): BaselinePolicyDocument {
  if (p.schema !== BASELINE_POLICY_SCHEMA) throw new BaselinePolicyError("Unknown baseline policy schema.");
  if (p.statistic !== "arithmetic_mean") throw new BaselinePolicyError("The primary statistic is the owner-approved arithmetic mean; it cannot be changed.");
  if (p.lookbackCalendarDays !== 7) throw new BaselinePolicyError("The lookback is fixed at seven calendar days; it is never widened.");
  if (!/^[a-z0-9][a-z0-9._-]{2,80}$/u.test(p.policyId) || !/^[a-z0-9][a-z0-9._-]{2,80}$/u.test(p.version)) throw new BaselinePolicyError("policyId and version must be lower-case identifiers.");
  if (p.status === "approved" && (p.approval === null || p.approval.decidedBy.trim() === "" || p.approval.reference.trim() === "")) {
    throw new BaselinePolicyError("An approved policy needs an approval record (owner, date, reference).");
  }
  if (p.status === "provisional" && p.approval !== null) throw new BaselinePolicyError("A provisional policy cannot carry an approval record.");
  if (p.alignment === "all_prior_7d" && p.purpose !== "research_control") throw new BaselinePolicyError("The unaligned window is a research control only; it cannot be a production baseline.");
  if (p.purpose === "research_control" && p.status === "approved") throw new BaselinePolicyError("A research control is never approved for production.");
  const maxSamples = p.alignment === "same_utc_slot" ? 7 : Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(p.minimumEligibleSamples) || p.minimumEligibleSamples < 1 || p.minimumEligibleSamples > maxSamples) {
    throw new BaselinePolicyError("minimumEligibleSamples must be an integer in 1.." + (p.alignment === "same_utc_slot" ? 7 : "n") + ".");
  }
  for (const tf of ALL_TIMEFRAMES) {
    const support = p.timeframes[tf];
    if (support !== "supported" && support !== "unsupported_insufficient_sample") throw new BaselinePolicyError("timeframes." + tf + " must be declared.");
  }
  if (p.currentWindow.partial !== "exclude") {
    throw new BaselinePolicyError("Only 'exclude' is implemented for partial current windows; elapsed-time normalisation needs an approved, fixture-tested formula.");
  }
  if (p.currentWindow.maxCurrentAgeMs !== null && (!Number.isSafeInteger(p.currentWindow.maxCurrentAgeMs) || p.currentWindow.maxCurrentAgeMs <= 0)) {
    throw new BaselinePolicyError("currentWindow.maxCurrentAgeMs must be null or a positive integer.");
  }
  if (p.missing !== "exclude_never_zero" || p.maintenance !== "exclude_with_reason" || p.stale !== "exclude_with_reason" || p.unverifiedMapping !== "exclude_with_reason") {
    throw new BaselinePolicyError("Missing, maintenance, stale and unverified-mapping windows are excluded with a reason; they are never zero.");
  }
  if (p.measuredZero !== "eligible" && p.measuredZero !== "exclude") throw new BaselinePolicyError("measuredZero must be eligible or exclude.");
  if (decCmp(p.outliers.madThreshold, "0") <= 0) throw new BaselinePolicyError("outliers.madThreshold must be positive.");
  if (p.floor.minimumBaselineValue !== null && decCmp(p.floor.minimumBaselineValue, "0") <= 0) throw new BaselinePolicyError("A floor must be positive or null.");
  if (p.zeroBaseline !== "suppress_relative_volume" || p.recalculation !== "new_policy_version_never_rewrite") throw new BaselinePolicyError("Unsupported zero-baseline or recalculation rule.");
  if (p.volume.measure !== "quote_turnover" && p.volume.measure !== "base_volume") throw new BaselinePolicyError("Unknown volume measure.");
  if (p.volume.provenance !== "candle" && p.volume.provenance !== "trade_derived") throw new BaselinePolicyError("Unknown volume provenance.");
  return p;
}

/** SHA-256 of the canonical policy document: the policy's identity. */
export function baselinePolicyHash(p: BaselinePolicyDocument): string {
  return hashObject(validateBaselinePolicy(p));
}

/**
 * PROPOSED configuration (issue #1 options analysis) — owner decision required.
 * Not an approval: status is provisional and every observation carries it.
 */
export function proposedBaselinePolicy(): BaselinePolicyDocument {
  return {
    schema: BASELINE_POLICY_SCHEMA,
    policyId: "vie-baseline",
    version: "vie-baseline-v2-proposed-1",
    status: "provisional",
    approval: null,
    purpose: "production_candidate",
    statistic: "arithmetic_mean",
    lookbackCalendarDays: 7,
    alignment: "same_utc_slot",
    timestamps: "utc_epoch_ms_open_time_grid",
    minimumEligibleSamples: 5,
    timeframes: { "1m": "supported", "5m": "supported", "15m": "supported", "1h": "supported", "4h": "supported", "1d": "unsupported_insufficient_sample" },
    currentWindow: { partial: "exclude", maxCurrentAgeMs: null },
    missing: "exclude_never_zero",
    maintenance: "exclude_with_reason",
    stale: "exclude_with_reason",
    unverifiedMapping: "exclude_with_reason",
    measuredZero: "eligible",
    outliers: { mode: "diagnostic_only", madThreshold: "5" },
    floor: { minimumBaselineValue: null },
    volume: { measure: "quote_turnover", provenance: "candle" },
    zeroBaseline: "suppress_relative_volume",
    recalculation: "new_policy_version_never_rewrite"
  };
}

/** The same rules as the proposal but with the unaligned seven-day window: research control only. */
export function unalignedControlPolicy(base: BaselinePolicyDocument = proposedBaselinePolicy()): BaselinePolicyDocument {
  return { ...base, policyId: "vie-baseline-control", version: base.version + "-unaligned-control", purpose: "research_control", alignment: "all_prior_7d",
    minimumEligibleSamples: base.minimumEligibleSamples, timeframes: { ...base.timeframes, "1d": "supported" } };
}

// ---------------------------------------------------------------------------
// Observations (input) — provenance-tagged, never substituted.
// ---------------------------------------------------------------------------

/** Quality flags of one input window. Any flag makes the window ineligible, with that reason. */
export type ObservationFlag = "maintenance" | "stale" | "unverified_mapping" | "incomplete" | "sequence_gap" | "degraded";

export interface VolumeObservation {
  readonly series: CandleSeriesKey;
  readonly openTimeMs: number;
  readonly closeTimeMs: number;
  readonly measure: VolumeMeasure;
  readonly provenance: VolumeProvenance;
  /** null = not reported / unavailable (never zero). "0" = measured zero. */
  readonly value: string | null;
  readonly final: boolean;
  readonly flags: readonly ObservationFlag[];
}

/** Completed candles → candle-derived observations of one measure (no conversion between measures). */
export function observationsFromCandles(candles: readonly Candle[], measure: VolumeMeasure, flags: ReadonlyMap<number, readonly ObservationFlag[]> = new Map()): VolumeObservation[] {
  return candles.map(c => ({
    series: c.series,
    openTimeMs: c.openTimeMs,
    closeTimeMs: c.closeTimeMs,
    measure,
    provenance: "candle",
    value: measure === "quote_turnover" ? c.quoteVolume : c.baseVolume,
    final: c.isFinal === true,
    flags: flags.get(c.openTimeMs) ?? []
  }));
}

/** Coverage state of a one-minute trade aggregate (migration 003) → observation flags. */
export function flagsFromCoverageState(state: string): readonly ObservationFlag[] | "eligible" {
  switch (state) {
    case "complete": return "eligible";
    case "incomplete": return ["incomplete"];
    case "stale": return ["stale"];
    case "degraded": return ["degraded"];
    case "sequence_gap": return ["sequence_gap"];
    case "unverified_mapping": return ["unverified_mapping"];
    default: return ["degraded"];
  }
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export type BaselineV2Status =
  | "ready"
  | "warmup"
  | "insufficient_sample"
  | "current_missing"
  | "current_volume_unreported"
  | "current_incomplete"
  | "current_stale"
  | "current_maintenance"
  | "current_unverified_mapping"
  | "zero_baseline"
  | "below_floor"
  | "unsupported_timeframe";

export type ExclusionReason =
  | "before_history"
  | "missing"
  | "volume_unreported"
  | "incomplete"
  | "maintenance"
  | "stale"
  | "unverified_mapping"
  | "sequence_gap"
  | "degraded"
  | "measured_zero_excluded_by_policy"
  | "outlier_excluded_by_policy";

export interface BaselineV2Input {
  readonly series: CandleSeriesKey;
  /** Observations of this ONE series, keyed by open time (other series are refused). */
  readonly observations: ReadonlyMap<number, VolumeObservation>;
  readonly historyStartMs: number;
  readonly observationOpenTimeMs: number;
  readonly evaluatedAtMs: number;
  readonly policy: BaselinePolicyDocument;
}

export interface BaselineV2Observation {
  readonly engineVersion: typeof BASELINE_ENGINE_VERSION;
  readonly policyId: string;
  readonly policyVersion: string;
  readonly policyHash: string;
  readonly provisional: boolean;
  readonly series: CandleSeriesKey;
  readonly measure: VolumeMeasure;
  readonly provenance: VolumeProvenance;
  readonly observationOpenTimeMs: number;
  readonly status: BaselineV2Status;
  readonly statusReason: string | null;
  readonly rawVolume: string | null;
  readonly baselineMean: string | null;
  readonly sampleCount: number;
  readonly requiredSamples: number;
  readonly candidateCount: number;
  readonly sampleOpenTimes: readonly number[];
  readonly excluded: readonly { readonly openTimeMs: number; readonly reason: ExclusionReason }[];
  readonly relativeVolume: string | null;
  readonly robust: { readonly median: string; readonly mad: string; readonly outlierOpenTimes: readonly number[] } | null;
  /** Hash of exactly the inputs used (current + candidate windows with values, flags and provenance). */
  readonly inputHash: string;
  /** Hash of this observation (all fields above). */
  readonly observationHash: string;
}

const DAY_MS = 86_400_000;

function median(values: readonly string[]): string {
  const sorted = [...values].sort(decCmp);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] as string;
  return decDiv(decAdd(sorted[mid - 1] as string, sorted[mid] as string), "2", 40, "truncate");
}

function robustStats(samples: readonly { openTimeMs: number; value: string }[], threshold: string): { median: string; mad: string; outlierOpenTimes: number[] } {
  const values = samples.map(s => s.value);
  const med = median(values);
  const mad = median(values.map(v => decAbs(decSub(v, med))));
  const limit = decMul(threshold, mad);
  const outlierOpenTimes = decIsZero(mad)
    ? samples.filter(s => decCmp(s.value, med) !== 0).map(s => s.openTimeMs)
    : samples.filter(s => decCmp(decAbs(decSub(s.value, med)), limit) > 0).map(s => s.openTimeMs);
  return { median: med, mad, outlierOpenTimes };
}

function sameSeries(a: CandleSeriesKey, b: CandleSeriesKey): boolean {
  return a.venue === b.venue && a.productType === b.productType && a.symbol === b.symbol && a.timeframe === b.timeframe;
}

function inputRecord(o: VolumeObservation | undefined, openTimeMs: number): unknown {
  return o === undefined ? { openTimeMs, absent: true } : { openTimeMs, value: o.value, final: o.final, flags: [...o.flags].sort(), provenance: o.provenance, measure: o.measure };
}

/**
 * Compute one baseline observation under a policy document. Throws (never
 * silently adapts) when an input observation belongs to another series,
 * measure or provenance than the policy declares.
 */
export function computeBaselineV2(input: BaselineV2Input): BaselineV2Observation {
  const policy = validateBaselinePolicy(input.policy);
  const policyHash = baselinePolicyHash(policy);
  const { series } = input;
  const tf = TIMEFRAME_MS[series.timeframe];
  for (const o of input.observations.values()) {
    if (!sameSeries(o.series, series)) throw new BaselinePolicyError("Observation from another series (" + seriesKeyString(o.series) + "); series are never blended.");
    if (o.measure !== policy.volume.measure) throw new BaselinePolicyError("Observation measure " + o.measure + " differs from the policy measure " + policy.volume.measure + "; measures are never substituted.");
    if (o.provenance !== policy.volume.provenance) throw new BaselinePolicyError("Observation provenance " + o.provenance + " differs from the policy provenance " + policy.volume.provenance + "; provenance is never substituted.");
  }

  const candidates: number[] = [];
  if (tf !== undefined && tf <= DAY_MS && DAY_MS % tf === 0) {
    if (policy.alignment === "same_utc_slot") {
      for (let k = 1; k <= 7; k += 1) candidates.push(input.observationOpenTimeMs - k * DAY_MS);
    } else {
      for (let t = input.observationOpenTimeMs - 7 * DAY_MS; t < input.observationOpenTimeMs; t += tf) candidates.push(t);
    }
  }
  const current = input.observations.get(input.observationOpenTimeMs);
  const inputHash = hashObject({
    engine: BASELINE_ENGINE_VERSION, series: seriesKeyString(series), observationOpenTimeMs: input.observationOpenTimeMs, historyStartMs: input.historyStartMs,
    current: inputRecord(current, input.observationOpenTimeMs),
    candidates: candidates.map(t => (t < input.historyStartMs ? { openTimeMs: t, beforeHistory: true } : inputRecord(input.observations.get(t), t))),
    currentAgeMs: policy.currentWindow.maxCurrentAgeMs === null || current === undefined ? null : input.evaluatedAtMs - current.closeTimeMs
  });

  const finish = (body: Omit<BaselineV2Observation, "engineVersion" | "policyId" | "policyVersion" | "policyHash" | "provisional" | "series" | "measure" | "provenance" | "observationOpenTimeMs" | "requiredSamples" | "inputHash" | "observationHash">): BaselineV2Observation => {
    const core = {
      engineVersion: BASELINE_ENGINE_VERSION, policyId: policy.policyId, policyVersion: policy.version, policyHash, provisional: policy.status !== "approved",
      series, measure: policy.volume.measure, provenance: policy.volume.provenance, observationOpenTimeMs: input.observationOpenTimeMs,
      requiredSamples: policy.minimumEligibleSamples, inputHash, ...body
    };
    return { ...core, observationHash: hashObject(core) };
  };
  const empty = { rawVolume: null, baselineMean: null, sampleCount: 0, candidateCount: candidates.length, sampleOpenTimes: [], excluded: [], relativeVolume: null, robust: null };

  if (tf === undefined || tf > DAY_MS || DAY_MS % tf !== 0) return finish({ ...empty, status: "unsupported_timeframe", statusReason: "timeframe_does_not_divide_a_day" });
  const baselineTimeframe = ALL_TIMEFRAMES.find(timeframe => timeframe === series.timeframe);
  if (baselineTimeframe === undefined || policy.timeframes[baselineTimeframe] !== "supported") {
    return finish({ ...empty, status: "unsupported_timeframe", statusReason: series.timeframe === "1d"
      ? "seven_calendar_days_give_at_most_7_daily_observations_lookback_is_never_widened"
      : "timeframe_not_supported_by_policy" });
  }
  if (current === undefined) return finish({ ...empty, status: "current_missing", statusReason: null });
  if (!current.final || current.flags.includes("incomplete")) return finish({ ...empty, status: "current_incomplete", statusReason: "partial_current_window_excluded" });
  if (current.flags.includes("maintenance")) return finish({ ...empty, status: "current_maintenance", statusReason: null });
  if (current.flags.includes("unverified_mapping")) return finish({ ...empty, status: "current_unverified_mapping", statusReason: null });
  if (current.flags.includes("stale") || current.flags.includes("sequence_gap") || current.flags.includes("degraded")) {
    return finish({ ...empty, status: "current_stale", statusReason: "current_window_flagged:" + [...current.flags].sort().join(",") });
  }
  if (current.value === null) return finish({ ...empty, status: "current_volume_unreported", statusReason: null });
  const rawVolume = dec(current.value);
  if (policy.currentWindow.maxCurrentAgeMs !== null && input.evaluatedAtMs - current.closeTimeMs > policy.currentWindow.maxCurrentAgeMs) {
    return finish({ ...empty, rawVolume, status: "current_stale", statusReason: "current_window_older_than_max_age" });
  }

  let samples: { openTimeMs: number; value: string }[] = [];
  const excluded: { openTimeMs: number; reason: ExclusionReason }[] = [];
  for (const t of candidates) {
    if (t < input.historyStartMs) { excluded.push({ openTimeMs: t, reason: "before_history" }); continue; }
    const o = input.observations.get(t);
    if (o === undefined) { excluded.push({ openTimeMs: t, reason: "missing" }); continue; }
    if (!o.final || o.flags.includes("incomplete")) { excluded.push({ openTimeMs: t, reason: "incomplete" }); continue; }
    const flag = (["maintenance", "unverified_mapping", "stale", "sequence_gap", "degraded"] as const).find(f => o.flags.includes(f));
    if (flag !== undefined) { excluded.push({ openTimeMs: t, reason: flag }); continue; }
    if (o.value === null) { excluded.push({ openTimeMs: t, reason: "volume_unreported" }); continue; }
    if (policy.measuredZero === "exclude" && decIsZero(o.value)) { excluded.push({ openTimeMs: t, reason: "measured_zero_excluded_by_policy" }); continue; }
    samples.push({ openTimeMs: t, value: dec(o.value) });
  }
  let robust = samples.length === 0 ? null : robustStats(samples, policy.outliers.madThreshold);
  if (policy.outliers.mode === "exclude_from_eligibility" && robust !== null && robust.outlierOpenTimes.length > 0 && samples.length >= 3) {
    const out = new Set(robust.outlierOpenTimes);
    for (const s of samples) if (out.has(s.openTimeMs)) excluded.push({ openTimeMs: s.openTimeMs, reason: "outlier_excluded_by_policy" });
    samples = samples.filter(s => !out.has(s.openTimeMs));
  }
  excluded.sort((a, b) => b.openTimeMs - a.openTimeMs);
  const base = { rawVolume, sampleCount: samples.length, candidateCount: candidates.length, sampleOpenTimes: samples.map(s => s.openTimeMs), excluded };
  if (samples.length < policy.minimumEligibleSamples) {
    const warmup = excluded.some(e => e.reason === "before_history");
    return finish({ ...base, status: warmup ? "warmup" : "insufficient_sample", statusReason: samples.length + "<" + policy.minimumEligibleSamples, baselineMean: null, relativeVolume: null, robust });
  }
  const mean = dec(decRatio(decSum(samples.map(s => s.value)), String(samples.length)));
  if (decIsZero(mean)) return finish({ ...base, status: "zero_baseline", statusReason: "relative_volume_suppressed", baselineMean: mean, relativeVolume: null, robust });
  if (policy.floor.minimumBaselineValue !== null && decCmp(mean, policy.floor.minimumBaselineValue) < 0) {
    return finish({ ...base, status: "below_floor", statusReason: "mean_below_" + dec(policy.floor.minimumBaselineValue), baselineMean: mean, relativeVolume: null, robust });
  }
  return finish({ ...base, status: "ready", statusReason: null, baselineMean: mean, relativeVolume: decRatio(rawVolume, mean), robust });
}

/** Convenience: index a series' observations by open time. */
export function indexObservations(observations: readonly VolumeObservation[]): Map<number, VolumeObservation> {
  const map = new Map<number, VolumeObservation>();
  for (const o of observations) {
    if (map.has(o.openTimeMs)) throw new BaselinePolicyError("Duplicate observation at " + new Date(o.openTimeMs).toISOString() + "; conflicts must be resolved before baselining.");
    map.set(o.openTimeMs, o);
  }
  return map;
}
