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
  type Candle,
  type CandleSeriesKey
} from "@vie-mavi/domain";

/**
 * VIE-001 volume baseline, time-slot aligned (policy vie-baseline-slot-v1).
 *
 * Primary statistic (unchanged, owner-approved): arithmetic mean of eligible,
 * completed observations from the preceding seven calendar days.
 * Alignment (this build): only observations at the SAME UTC time-of-day slot
 * are comparable — for a candle opening at t, the candidates are the candles
 * opening at t − k·24h, k = 1..7. For a daily candle this is the previous
 * seven daily candles (at most seven samples; flagged as thin).
 *
 * The minimum eligible sample count, the near-zero floor and the outlier
 * threshold are explicit, versioned policy parameters. The values supplied
 * by PROVISIONAL_BASELINE_POLICY are engineering placeholders pending the
 * VIE-001 decision and must not be read as approved values.
 *
 * Missing history is never zero: missing slots are excluded with a reason
 * and reduce the sample count.
 */

export interface BaselinePolicy {
  readonly version: string;
  readonly lookbackCalendarDays: 7;
  readonly statistic: "arithmetic_mean";
  readonly alignment: "same_utc_time_of_day_slot";
  readonly volumeField: "quoteVolume" | "baseVolume";
  readonly minimumEligibleSamples: number;
  /** Baselines below this value are classified 'below_floor' (null = no floor). */
  readonly minimumBaselineValue: string | null;
  /** Current candle older than this relative to evaluation time is stale. */
  readonly maxCurrentAgeMs: number | null;
  /** Robust secondary detector: |x − median| > threshold · MAD flags an outlier. */
  readonly outlierMadThreshold: string;
  readonly provisional: boolean;
}

export const PROVISIONAL_BASELINE_POLICY: BaselinePolicy = {
  version: "vie-baseline-slot-v1",
  lookbackCalendarDays: 7,
  statistic: "arithmetic_mean",
  alignment: "same_utc_time_of_day_slot",
  volumeField: "quoteVolume",
  minimumEligibleSamples: 5,
  minimumBaselineValue: null,
  maxCurrentAgeMs: null,
  outlierMadThreshold: "5",
  provisional: true
};

export type BaselineStatus =
  | "ready"
  | "warmup" // series history does not yet span the lookback
  | "insufficient_sample" // enough history but too many missing/ineligible slots
  | "current_missing" // no completed observation for the evaluated slot
  | "current_volume_unreported"
  | "current_stale"
  | "zero_baseline"
  | "below_floor"
  | "unsupported_timeframe";

export type ExcludedReason = "missing" | "before_history" | "volume_unreported";

export interface BaselineObservation {
  readonly policyVersion: string;
  readonly provisional: boolean;
  /** Volume field the policy measured (persisted as volume_field; never assumed). */
  readonly volumeField: BaselinePolicy["volumeField"];
  readonly series: CandleSeriesKey;
  readonly observationOpenTimeMs: number;
  readonly status: BaselineStatus;
  readonly rawVolume: string | null;
  readonly baselineMean: string | null;
  readonly sampleCount: number;
  readonly requiredSamples: number;
  readonly sampleOpenTimes: readonly number[];
  readonly excluded: readonly { readonly openTimeMs: number; readonly reason: ExcludedReason }[];
  /** current / baseline mean at 12 fractional digits (half-even); null unless ready. */
  readonly relativeVolume: string | null;
  readonly robust: { readonly median: string; readonly mad: string; readonly outlierOpenTimes: readonly number[] } | null;
  readonly thinDailySample: boolean;
}

const DAY_MS = 86_400_000;

function median(values: readonly string[]): string {
  const sorted = [...values].sort(decCmp);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] as string;
  return decDiv(decAdd(sorted[mid - 1] as string, sorted[mid] as string), "2", 40, "truncate");
}

export interface BaselineInput {
  readonly series: CandleSeriesKey;
  /** All known final candles of this ONE series, keyed by open time. */
  readonly candlesByOpenTime: ReadonlyMap<number, Candle>;
  /** Open time of the earliest candle ever collected for the series. */
  readonly historyStartMs: number;
  readonly observationOpenTimeMs: number;
  readonly evaluatedAtMs: number;
  readonly policy: BaselinePolicy;
}

function volumeOf(candle: Candle, field: BaselinePolicy["volumeField"]): string | null {
  return field === "quoteVolume" ? candle.quoteVolume : candle.baseVolume;
}

export function computeSlotBaseline(input: BaselineInput): BaselineObservation {
  const { series, policy } = input;
  if (!Number.isSafeInteger(policy.minimumEligibleSamples) || policy.minimumEligibleSamples < 1 || policy.minimumEligibleSamples > 7) {
    throw new RangeError("minimumEligibleSamples must be an integer 1..7 for a seven-day slot baseline.");
  }
  const base = {
    policyVersion: policy.version,
    provisional: policy.provisional,
    volumeField: policy.volumeField,
    series,
    observationOpenTimeMs: input.observationOpenTimeMs,
    requiredSamples: policy.minimumEligibleSamples,
    thinDailySample: series.timeframe === "1d"
  };
  const empty = { rawVolume: null, baselineMean: null, sampleCount: 0, sampleOpenTimes: [], excluded: [], relativeVolume: null, robust: null };
  const tf = TIMEFRAME_MS[series.timeframe];
  if (tf === undefined || tf > DAY_MS || DAY_MS % tf !== 0) return { ...base, ...empty, status: "unsupported_timeframe" };

  const current = input.candlesByOpenTime.get(input.observationOpenTimeMs);
  if (current === undefined) return { ...base, ...empty, status: "current_missing" };
  assertSeries(current, series);
  const rawVolume = volumeOf(current, policy.volumeField);
  if (rawVolume === null) return { ...base, ...empty, status: "current_volume_unreported" };
  if (policy.maxCurrentAgeMs !== null && input.evaluatedAtMs - current.closeTimeMs > policy.maxCurrentAgeMs) {
    return { ...base, ...empty, rawVolume, status: "current_stale" };
  }

  const samples: { openTimeMs: number; volume: string }[] = [];
  const excluded: { openTimeMs: number; reason: ExcludedReason }[] = [];
  for (let k = 1; k <= policy.lookbackCalendarDays; k += 1) {
    const slot = input.observationOpenTimeMs - k * DAY_MS;
    if (slot < input.historyStartMs) {
      excluded.push({ openTimeMs: slot, reason: "before_history" });
      continue;
    }
    const candle = input.candlesByOpenTime.get(slot);
    if (candle === undefined) {
      excluded.push({ openTimeMs: slot, reason: "missing" });
      continue;
    }
    assertSeries(candle, series);
    const volume = volumeOf(candle, policy.volumeField);
    if (volume === null) {
      excluded.push({ openTimeMs: slot, reason: "volume_unreported" });
      continue;
    }
    samples.push({ openTimeMs: slot, volume });
  }

  const values = samples.map(sample => sample.volume);
  const result = {
    ...base,
    rawVolume,
    sampleCount: samples.length,
    sampleOpenTimes: samples.map(sample => sample.openTimeMs),
    excluded
  };
  const warmup = excluded.some(item => item.reason === "before_history");
  if (samples.length < policy.minimumEligibleSamples) {
    return { ...result, status: warmup ? "warmup" : "insufficient_sample", baselineMean: null, relativeVolume: null, robust: null };
  }

  const mean = decRatio(decSum(values), String(values.length));
  const med = median(values);
  const mad = median(values.map(value => decAbs(decSub(value, med))));
  const limit = decMul(policy.outlierMadThreshold, mad);
  const outliers = decIsZero(mad)
    ? samples.filter(sample => decCmp(sample.volume, med) !== 0).map(sample => sample.openTimeMs)
    : samples.filter(sample => decCmp(decAbs(decSub(sample.volume, med)), limit) > 0).map(sample => sample.openTimeMs);
  const robust = { median: med, mad, outlierOpenTimes: outliers };

  if (decIsZero(mean)) return { ...result, status: "zero_baseline", baselineMean: dec(mean), relativeVolume: null, robust };
  if (policy.minimumBaselineValue !== null && decCmp(mean, policy.minimumBaselineValue) < 0) {
    return { ...result, status: "below_floor", baselineMean: dec(mean), relativeVolume: null, robust };
  }
  return { ...result, status: "ready", baselineMean: dec(mean), relativeVolume: decRatio(rawVolume, mean), robust };
}

/**
 * Unaligned control (for comparison only): arithmetic mean of every candle
 * of the series in the preceding seven days regardless of time of day.
 * It exists to demonstrate the alignment effect and must not drive signals.
 */
export function computeUnalignedControl(input: BaselineInput): { mean: string | null; sampleCount: number; relativeVolume: string | null } {
  const tf = TIMEFRAME_MS[input.series.timeframe];
  const current = input.candlesByOpenTime.get(input.observationOpenTimeMs);
  const rawVolume = current === undefined ? null : volumeOf(current, input.policy.volumeField);
  const values: string[] = [];
  for (let t = input.observationOpenTimeMs - 7 * DAY_MS; t < input.observationOpenTimeMs; t += tf) {
    const candle = input.candlesByOpenTime.get(t);
    const volume = candle === undefined ? null : volumeOf(candle, input.policy.volumeField);
    if (volume !== null) values.push(volume);
  }
  if (values.length === 0) return { mean: null, sampleCount: 0, relativeVolume: null };
  const mean = decRatio(decSum(values), String(values.length));
  return {
    mean: dec(mean),
    sampleCount: values.length,
    relativeVolume: rawVolume === null || decIsZero(mean) ? null : decRatio(rawVolume, mean)
  };
}

function assertSeries(candle: Candle, series: CandleSeriesKey): void {
  const s = candle.series;
  if (s.venue !== series.venue || s.productType !== series.productType || s.symbol !== series.symbol || s.timeframe !== series.timeframe) {
    throw new Error("Baseline input contains a candle from another series; series must never be blended.");
  }
}
