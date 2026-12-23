import { decAdd, decCmp } from "./signed-decimal.js";
import { assertTradeTimeframe, TRADE_BASE_TIMEFRAME, type TradeTimeframe } from "./trading-timeframe.js";
import { TIMEFRAME_MS, validateCandle, type Candle } from "./candle.js";

export const FIVE_MINUTE_MS = 300_000 as const;
export const CANDLE_RESAMPLER_VERSION = "five-minute-ohlcv-resampler-v1";

export interface CandleResampleOptions {
  /** Inclusive, five-minute-aligned lower boundary of the coverage window. */
  readonly fromOpenTimeMs?: number;
  /** Exclusive, five-minute-aligned upper boundary of the coverage window. */
  readonly untilOpenTimeMs?: number;
}

export interface IncompleteCandleBucket {
  readonly bucketOpenTimeMs: number;
  readonly bucketCloseTimeMs: number;
  readonly expectedSourceCount: number;
  readonly observedSourceCount: number;
  readonly missingSourceOpenTimesMs: readonly number[];
  readonly partialCoverageRange: boolean;
}

export interface CandleResampleResult {
  readonly resamplerVersion: string;
  readonly sourceTimeframe: typeof TRADE_BASE_TIMEFRAME;
  readonly targetTimeframe: TradeTimeframe;
  readonly requestedFromOpenTimeMs: number | null;
  readonly requestedUntilOpenTimeMs: number | null;
  readonly sourceCandleCount: number;
  readonly candles: readonly Candle[];
  readonly incompleteBuckets: readonly IncompleteCandleBucket[];
}

function assertFiveMinuteBoundary(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value % FIVE_MINUTE_MS !== 0) {
    throw new RangeError(field + " must be a non-negative UTC five-minute boundary.");
  }
}

function assertOneInstrument(candles: readonly Candle[]): void {
  if (candles.length < 2) return;
  const first = candles[0]!;
  for (let index = 1; index < candles.length; index += 1) {
    const candle = candles[index]!;
    if (candle.series.venue !== first.series.venue ||
        candle.series.productType !== first.series.productType ||
        candle.series.symbol !== first.series.symbol) {
      throw new RangeError("Five-minute resampling accepts exactly one venue/product/symbol series.");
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
    // The base interval retains exchange/local-import lineage. Slower bars
    // carry an immutable, versioned five-minute aggregation marker.
    source: timeframe === TRADE_BASE_TIMEFRAME ? first.source : "derived:" + CANDLE_RESAMPLER_VERSION
  });
}

/**
 * Build deterministic UTC-aligned trade candles from one canonical 5m series.
 * Every slower target requires every constituent 5m candle. Missing bars
 * invalidate the whole target; interpolation and gap filling are forbidden.
 * 1m remains an archival candle type, never a trade resampling source.
 */
export function resampleFiveMinuteCandles(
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
    if (candle.series.timeframe !== TRADE_BASE_TIMEFRAME) {
      throw new RangeError("Trade resampling source candles must use the 5m timeframe; 1m and other intervals are prohibited.");
    }
    if (candle.source.startsWith("derived:")) {
      throw new RangeError("5m resampling inputs must retain raw canonical source lineage.");
    }
    if (index > 0 && candle.openTimeMs <= input[index - 1]!.openTimeMs) {
      throw new RangeError("Five-minute source candles must be strictly chronological and unique.");
    }
  }
  assertOneInstrument(input);

  if (input.length === 0 && options.fromOpenTimeMs === undefined) {
    return {
      resamplerVersion: CANDLE_RESAMPLER_VERSION,
      sourceTimeframe: TRADE_BASE_TIMEFRAME,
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
  assertFiveMinuteBoundary(from, "fromOpenTimeMs");
  assertFiveMinuteBoundary(until, "untilOpenTimeMs");
  if (until <= from) throw new RangeError("untilOpenTimeMs must be greater than fromOpenTimeMs.");
  for (const candle of input) {
    if (candle.openTimeMs < from || candle.openTimeMs >= until) {
      throw new RangeError("Source candle falls outside the declared coverage window.");
    }
  }

  const byOpenTime = new Map<number, Candle>(input.map(candle => [candle.openTimeMs, candle]));
  const targetMs = TIMEFRAME_MS[timeframe];
  const expectedSourceCount = targetMs / FIVE_MINUTE_MS;
  if (!Number.isInteger(expectedSourceCount) || expectedSourceCount < 1) {
    throw new RangeError("Trade target must be an integer multiple of the 5m canonical source.");
  }
  const firstBucket = Math.floor(from / targetMs) * targetMs;
  const candles: Candle[] = [];
  const incompleteBuckets: IncompleteCandleBucket[] = [];

  for (let bucketOpenTimeMs = firstBucket; bucketOpenTimeMs < until; bucketOpenTimeMs += targetMs) {
    const bucketCloseTimeMs = bucketOpenTimeMs + targetMs;
    const partialCoverageRange = bucketOpenTimeMs < from || bucketCloseTimeMs > until;
    const bucketRows: Candle[] = [];
    const missingSourceOpenTimesMs: number[] = [];

    for (let sourceOpenTimeMs = bucketOpenTimeMs; sourceOpenTimeMs < bucketCloseTimeMs; sourceOpenTimeMs += FIVE_MINUTE_MS) {
      if (sourceOpenTimeMs < from || sourceOpenTimeMs >= until) continue;
      const candle = byOpenTime.get(sourceOpenTimeMs);
      if (candle === undefined) missingSourceOpenTimesMs.push(sourceOpenTimeMs);
      else bucketRows.push(candle);
    }

    const complete = !partialCoverageRange &&
      missingSourceOpenTimesMs.length === 0 &&
      bucketRows.length === expectedSourceCount;
    if (!complete) {
      incompleteBuckets.push({
        bucketOpenTimeMs,
        bucketCloseTimeMs,
        expectedSourceCount,
        observedSourceCount: bucketRows.length,
        missingSourceOpenTimesMs,
        partialCoverageRange
      });
      continue;
    }
    candles.push(buildAggregate(bucketRows, timeframe, bucketOpenTimeMs));
  }

  return {
    resamplerVersion: CANDLE_RESAMPLER_VERSION,
    sourceTimeframe: TRADE_BASE_TIMEFRAME,
    targetTimeframe: timeframe,
    requestedFromOpenTimeMs: from,
    requestedUntilOpenTimeMs: until,
    sourceCandleCount: input.length,
    candles,
    incompleteBuckets
  };
}
