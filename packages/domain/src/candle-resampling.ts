import { decAdd, decCmp } from "./signed-decimal.js";
import { assertTradeTimeframe, type TradeTimeframe } from "./trading-timeframe.js";
import { TIMEFRAME_MS, validateCandle, type Candle } from "./candle.js";

export const ONE_MINUTE_MS = 60_000 as const;
export const CANDLE_RESAMPLER_VERSION = "one-minute-ohlcv-resampler-v1";

export interface CandleResampleOptions {
  /** Inclusive, one-minute-aligned lower boundary of the coverage window. */
  readonly fromOpenTimeMs?: number;
  /** Exclusive, one-minute-aligned upper boundary of the coverage window. */
  readonly untilOpenTimeMs?: number;
}

export interface IncompleteCandleBucket {
  readonly bucketOpenTimeMs: number;
  readonly bucketCloseTimeMs: number;
  readonly expectedMinuteCount: number;
  readonly observedMinuteCount: number;
  /** Missing source-minute opens that fall inside the requested coverage range. */
  readonly missingMinuteOpenTimesMs: readonly number[];
  /** True when the requested coverage range does not contain the entire bucket. */
  readonly partialCoverageRange: boolean;
}

export interface CandleResampleResult {
  readonly resamplerVersion: string;
  readonly sourceTimeframe: "1m";
  readonly targetTimeframe: TradeTimeframe;
  readonly requestedFromOpenTimeMs: number | null;
  readonly requestedUntilOpenTimeMs: number | null;
  readonly sourceCandleCount: number;
  readonly candles: readonly Candle[];
  /** Incomplete buckets are never emitted as candles. */
  readonly incompleteBuckets: readonly IncompleteCandleBucket[];
}

function assertMinuteBoundary(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value % ONE_MINUTE_MS !== 0) {
    throw new RangeError(field + " must be a non-negative UTC one-minute boundary.");
  }
}

function assertOneInstrument(candles: readonly Candle[]): void {
  if (candles.length < 2) return;
  const first = candles[0]!;
  for (let index = 1; index < candles.length; index += 1) {
    const candle = candles[index]!;
    if (
      candle.series.venue !== first.series.venue ||
      candle.series.productType !== first.series.productType ||
      candle.series.symbol !== first.series.symbol
    ) {
      throw new RangeError("One-minute resampling accepts exactly one venue/product/symbol series.");
    }
  }
}

function buildAggregate(source: readonly Candle[], timeframe: TradeTimeframe, bucketOpenTimeMs: number): Candle {
  const first = source[0]!;
  const last = source[source.length - 1]!;
  let high = first.high;
  let low = first.low;
  let baseVolume = "0";
  let quoteVolume: string | null = "0";
  let tradeCount: number | null = 0;

  for (const candle of source) {
    if (decCmp(candle.high, high) > 0) high = candle.high;
    if (decCmp(candle.low, low) < 0) low = candle.low;
    baseVolume = decAdd(baseVolume, candle.baseVolume);
    if (quoteVolume !== null) quoteVolume = candle.quoteVolume === null ? null : decAdd(quoteVolume, candle.quoteVolume);
    if (tradeCount !== null) {
      tradeCount = candle.tradeCount === null ? null : tradeCount + candle.tradeCount;
      if (tradeCount !== null && !Number.isSafeInteger(tradeCount)) {
        throw new RangeError("Aggregated trade count exceeds the safe integer range.");
      }
    }
  }

  return validateCandle({
    series: { ...first.series, timeframe },
    openTimeMs: bucketOpenTimeMs,
    closeTimeMs: bucketOpenTimeMs + TIMEFRAME_MS[timeframe],
    open: first.open,
    high,
    low,
    close: last.close,
    baseVolume,
    quoteVolume,
    tradeCount,
    isFinal: true,
    source: timeframe === "1m" ? first.source : "derived:" + CANDLE_RESAMPLER_VERSION
  });
}

/**
 * Build deterministic, UTC-aligned trade candles from one 1m series.
 * Every target interval requires every constituent minute. Missing minutes
 * invalidate the entire target bar; interpolation and gap filling are forbidden.
 */
export function resampleOneMinuteCandles(
  input: readonly Candle[],
  requestedTimeframe: TradeTimeframe,
  options: CandleResampleOptions = {}
): CandleResampleResult {
  const timeframe = assertTradeTimeframe(requestedTimeframe);
  if ((options.fromOpenTimeMs === undefined) !== (options.untilOpenTimeMs === undefined)) {
    throw new RangeError("Both fromOpenTimeMs and untilOpenTimeMs must be supplied together.");
  }

  for (let index = 0; index < input.length; index += 1) {
    const candle = input[index]!;
    validateCandle(candle);
    if (candle.series.timeframe !== "1m") throw new RangeError("Resampling source candles must use the 1m timeframe.");
    if (index > 0 && candle.openTimeMs <= input[index - 1]!.openTimeMs) {
      throw new RangeError("One-minute source candles must be strictly chronological and unique.");
    }
  }
  assertOneInstrument(input);

  if (input.length === 0 && options.fromOpenTimeMs === undefined) {
    return {
      resamplerVersion: CANDLE_RESAMPLER_VERSION,
      sourceTimeframe: "1m",
      targetTimeframe: timeframe,
      requestedFromOpenTimeMs: null,
      requestedUntilOpenTimeMs: null,
      sourceCandleCount: 0,
      candles: [],
      incompleteBuckets: []
    };
  }

  const from = options.fromOpenTimeMs ?? input[0]!.openTimeMs;
  const until = options.untilOpenTimeMs ?? input[input.length - 1]!.closeTimeMs;
  assertMinuteBoundary(from, "fromOpenTimeMs");
  assertMinuteBoundary(until, "untilOpenTimeMs");
  if (until <= from) throw new RangeError("untilOpenTimeMs must be greater than fromOpenTimeMs.");
  for (const candle of input) {
    if (candle.openTimeMs < from || candle.openTimeMs >= until) {
      throw new RangeError("Source candle falls outside the declared coverage window.");
    }
  }

  const byOpenTime = new Map<number, Candle>(input.map(candle => [candle.openTimeMs, candle]));
  const targetMs = TIMEFRAME_MS[timeframe];
  const expectedMinuteCount = targetMs / ONE_MINUTE_MS;
  const firstBucket = Math.floor(from / targetMs) * targetMs;
  const candles: Candle[] = [];
  const incompleteBuckets: IncompleteCandleBucket[] = [];

  for (let bucketOpenTimeMs = firstBucket; bucketOpenTimeMs < until; bucketOpenTimeMs += targetMs) {
    const bucketCloseTimeMs = bucketOpenTimeMs + targetMs;
    const partialCoverageRange = bucketOpenTimeMs < from || bucketCloseTimeMs > until;
    const bucketRows: Candle[] = [];
    const missingMinuteOpenTimesMs: number[] = [];

    for (let minuteOpenTimeMs = bucketOpenTimeMs; minuteOpenTimeMs < bucketCloseTimeMs; minuteOpenTimeMs += ONE_MINUTE_MS) {
      if (minuteOpenTimeMs < from || minuteOpenTimeMs >= until) continue;
      const candle = byOpenTime.get(minuteOpenTimeMs);
      if (candle === undefined) missingMinuteOpenTimesMs.push(minuteOpenTimeMs);
      else bucketRows.push(candle);
    }

    const complete = !partialCoverageRange &&
      missingMinuteOpenTimesMs.length === 0 &&
      bucketRows.length === expectedMinuteCount;
    if (!complete) {
      incompleteBuckets.push({
        bucketOpenTimeMs,
        bucketCloseTimeMs,
        expectedMinuteCount,
        observedMinuteCount: bucketRows.length,
        missingMinuteOpenTimesMs,
        partialCoverageRange
      });
      continue;
    }
    candles.push(buildAggregate(bucketRows, timeframe, bucketOpenTimeMs));
  }

  return {
    resamplerVersion: CANDLE_RESAMPLER_VERSION,
    sourceTimeframe: "1m",
    targetTimeframe: timeframe,
    requestedFromOpenTimeMs: from,
    requestedUntilOpenTimeMs: until,
    sourceCandleCount: input.length,
    candles,
    incompleteBuckets
  };
}
