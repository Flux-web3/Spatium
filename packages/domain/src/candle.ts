import { decCmp, dec } from "./signed-decimal.js";
import type { ProductType, Venue } from "./market-data.js";

export type CandleTimeframe = "1m" | "5m" | "10m" | "15m" | "30m" | "45m" | "1h" | "4h" | "1d";

export const TIMEFRAME_MS: Readonly<Record<CandleTimeframe, number>> = {
  "1m": 60_000,
  "5m": 300_000,
  "10m": 600_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "45m": 2_700_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000
};

export const CANDLE_TIMEFRAMES = Object.keys(TIMEFRAME_MS) as CandleTimeframe[];

export function isCandleTimeframe(value: string): value is CandleTimeframe {
  return Object.hasOwn(TIMEFRAME_MS, value);
}

/** One exchange/product/symbol/timeframe series. Series are never blended. */
export interface CandleSeriesKey {
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly symbol: string;
  readonly timeframe: CandleTimeframe;
}

export function seriesKeyString(key: CandleSeriesKey): string {
  return key.venue + ":" + key.productType + ":" + key.symbol + ":" + key.timeframe;
}

export function sameSeries(a: CandleSeriesKey, b: CandleSeriesKey): boolean {
  return a.venue === b.venue && a.productType === b.productType && a.symbol === b.symbol && a.timeframe === b.timeframe;
}

/**
 * A closed (final) OHLCV candle. Prices and volumes are exact decimal
 * strings. closeTimeMs is exclusive (openTimeMs + timeframe). quoteVolume and
 * tradeCount are null when the provider does not report them.
 */
export interface Candle {
  readonly series: CandleSeriesKey;
  readonly openTimeMs: number;
  readonly closeTimeMs: number;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  readonly baseVolume: string;
  readonly quoteVolume: string | null;
  readonly tradeCount: number | null;
  readonly isFinal: true;
  readonly source: string;
}

export class CandleValidationError extends Error {
  public readonly field: string;
  public constructor(field: string, message: string) {
    super(field + ": " + message);
    this.name = "CandleValidationError";
    this.field = field;
  }
}

/** Reject impossible or malformed candles; never repair them. */
export function validateCandle(candle: Candle): Candle {
  const tf = TIMEFRAME_MS[candle.series.timeframe];
  if (tf === undefined) throw new CandleValidationError("timeframe", "Unsupported timeframe.");
  if (!/^[A-Z0-9]{2,30}$/u.test(candle.series.symbol)) throw new CandleValidationError("symbol", "Invalid symbol.");
  if (!Number.isSafeInteger(candle.openTimeMs) || candle.openTimeMs < 0) throw new CandleValidationError("openTimeMs", "Invalid timestamp.");
  if (candle.openTimeMs % tf !== 0) throw new CandleValidationError("openTimeMs", "Open time is not aligned to the UTC timeframe grid.");
  if (candle.closeTimeMs !== candle.openTimeMs + tf) throw new CandleValidationError("closeTimeMs", "Close time must equal open time + timeframe.");
  if (candle.isFinal !== true) throw new CandleValidationError("isFinal", "Only final candles are accepted.");
  const prices = { open: candle.open, high: candle.high, low: candle.low, close: candle.close };
  for (const [field, value] of Object.entries(prices)) {
    try {
      dec(value);
    } catch {
      throw new CandleValidationError(field, "Not a plain decimal.");
    }
    if (decCmp(value, "0") <= 0) throw new CandleValidationError(field, "Price must be positive.");
  }
  if (decCmp(candle.high, candle.low) < 0) throw new CandleValidationError("high", "High below low.");
  if (decCmp(candle.high, candle.open) < 0 || decCmp(candle.high, candle.close) < 0) {
    throw new CandleValidationError("high", "High below open/close.");
  }
  if (decCmp(candle.low, candle.open) > 0 || decCmp(candle.low, candle.close) > 0) {
    throw new CandleValidationError("low", "Low above open/close.");
  }
  for (const [field, value] of [["baseVolume", candle.baseVolume], ["quoteVolume", candle.quoteVolume]] as const) {
    if (value === null) continue;
    try {
      dec(value);
    } catch {
      throw new CandleValidationError(field, "Not a plain decimal.");
    }
    if (decCmp(value, "0") < 0) throw new CandleValidationError(field, "Volume cannot be negative.");
  }
  if (candle.tradeCount !== null && (!Number.isSafeInteger(candle.tradeCount) || candle.tradeCount < 0)) {
    throw new CandleValidationError("tradeCount", "Trade count must be a non-negative integer.");
  }
  return candle;
}

/** A candle is complete only once its close time has passed. */
export function isCandleClosedAt(openTimeMs: number, timeframe: CandleTimeframe, nowMs: number): boolean {
  return openTimeMs + TIMEFRAME_MS[timeframe] <= nowMs;
}

export interface CandleGap {
  readonly fromOpenTimeMs: number;
  readonly toOpenTimeMs: number;
  readonly missingCount: number;
}

/** Missing open times between consecutive candles of one sorted series. */
export function findCandleGaps(openTimes: readonly number[], timeframe: CandleTimeframe): readonly CandleGap[] {
  const tf = TIMEFRAME_MS[timeframe];
  const gaps: CandleGap[] = [];
  for (let index = 1; index < openTimes.length; index += 1) {
    const previous = openTimes[index - 1] as number;
    const current = openTimes[index] as number;
    if (current <= previous) throw new RangeError("Open times must be strictly increasing.");
    const missing = (current - previous) / tf - 1;
    if (missing > 0) gaps.push({ fromOpenTimeMs: previous + tf, toOpenTimeMs: current - tf, missingCount: missing });
  }
  return gaps;
}
