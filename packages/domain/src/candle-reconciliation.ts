import { decCmp } from "./signed-decimal.js";
import { CANDLE_RESAMPLER_VERSION } from "./candle-resampling.js";
import { assertTradeTimeframe, type TradeTimeframe } from "./trading-timeframe.js";
import { TIMEFRAME_MS, validateCandle, type Candle } from "./candle.js";

export type CandleReconciliationField = "open" | "high" | "low" | "close" | "baseVolume" | "quoteVolume" | "tradeCount";

export interface CandleFieldMismatch {
  readonly openTimeMs: number;
  readonly field: CandleReconciliationField;
  readonly nativeValue: string | number;
  readonly derivedValue: string | number;
}

export interface CandleReconciliationReport {
  readonly version: "native-vs-derived-candle-reconciliation-v1";
  readonly timeframe: TradeTimeframe;
  readonly nativeCount: number;
  readonly derivedCount: number;
  readonly matchedCount: number;
  readonly missingNativeOpenTimesMs: readonly number[];
  readonly missingDerivedOpenTimesMs: readonly number[];
  readonly mismatches: readonly CandleFieldMismatch[];
  /** Null means at least one side did not report the field, so it cannot be compared. */
  readonly uncomparableQuoteVolumeCount: number;
  readonly uncomparableTradeCountCount: number;
  readonly status: "exact_match" | "mismatch" | "coverage_mismatch" | "unverifiable";
}

function assertSeries(candles: readonly Candle[], label: string, timeframe: TradeTimeframe): void {
  for (let index = 0; index < candles.length; index += 1) {
    const candle = validateCandle(candles[index]!);
    if (candle.series.timeframe !== timeframe) {
      throw new RangeError(label + " candle timeframe does not match reconciliation timeframe.");
    }
    if (index > 0) {
      const previous = candles[index - 1]!;
      if (
        candle.series.venue !== previous.series.venue ||
        candle.series.productType !== previous.series.productType ||
        candle.series.symbol !== previous.series.symbol
      ) throw new RangeError("Candle reconciliation cannot combine venues, products or instruments.");
      if (candle.openTimeMs <= previous.openTimeMs) {
        throw new RangeError(label + " candles must be strictly chronological and unique.");
      }
    }
  }
}

/**
 * Compare exchange-native bars against the independently 1m-derived series.
 * This is a data-quality check only: native bars never replace derived trade
 * inputs. Exact OHLCV equality is required when the provider reports a field.
 */
export function reconcileNativeAndDerivedCandles(
  nativeCandles: readonly Candle[],
  derivedCandles: readonly Candle[]
): CandleReconciliationReport {
  if (nativeCandles.length === 0 && derivedCandles.length === 0) {
    throw new RangeError("Candle reconciliation requires at least one native or derived candle.");
  }
  const timeframe = assertTradeTimeframe(nativeCandles[0]?.series.timeframe ?? derivedCandles[0]!.series.timeframe);
  if (timeframe === "1m") throw new RangeError("1m is the canonical source and cannot be reconciled as a derived interval.");
  assertSeries(nativeCandles, "Native", timeframe);
  assertSeries(derivedCandles, "Derived", timeframe);

  const reference = nativeCandles[0] ?? derivedCandles[0]!;
  for (const candle of [...nativeCandles, ...derivedCandles]) {
    if (
      candle.series.venue !== reference.series.venue ||
      candle.series.productType !== reference.series.productType ||
      candle.series.symbol !== reference.series.symbol
    ) throw new RangeError("Native and derived candles must belong to the same venue/product/symbol.");
  }
  if (nativeCandles.some(candle => candle.source.startsWith("derived:"))) {
    throw new RangeError("Native comparison series must not contain derived candles.");
  }
  const requiredSource = "derived:" + CANDLE_RESAMPLER_VERSION;
  if (derivedCandles.some(candle => candle.source !== requiredSource)) {
    throw new RangeError("Derived comparison series must use the current 1m resampler provenance.");
  }

  const native = new Map(nativeCandles.map(candle => [candle.openTimeMs, candle]));
  const derived = new Map(derivedCandles.map(candle => [candle.openTimeMs, candle]));
  const allTimes = [...new Set([...native.keys(), ...derived.keys()])].sort((a, b) => a - b);
  const missingNativeOpenTimesMs: number[] = [];
  const missingDerivedOpenTimesMs: number[] = [];
  const mismatches: CandleFieldMismatch[] = [];
  let matchedCount = 0;
  let uncomparableQuoteVolumeCount = 0;
  let uncomparableTradeCountCount = 0;

  const decimalFields = ["open", "high", "low", "close", "baseVolume"] as const;
  for (const openTimeMs of allTimes) {
    const n = native.get(openTimeMs);
    const d = derived.get(openTimeMs);
    if (n === undefined) { missingNativeOpenTimesMs.push(openTimeMs); continue; }
    if (d === undefined) { missingDerivedOpenTimesMs.push(openTimeMs); continue; }
    matchedCount += 1;
    for (const field of decimalFields) {
      if (decCmp(n[field], d[field]) !== 0) mismatches.push({ openTimeMs, field, nativeValue: n[field], derivedValue: d[field] });
    }
    if (n.quoteVolume === null || d.quoteVolume === null) uncomparableQuoteVolumeCount += 1;
    else if (decCmp(n.quoteVolume, d.quoteVolume) !== 0) mismatches.push({ openTimeMs, field: "quoteVolume", nativeValue: n.quoteVolume, derivedValue: d.quoteVolume });
    if (n.tradeCount === null || d.tradeCount === null) uncomparableTradeCountCount += 1;
    else if (n.tradeCount !== d.tradeCount) mismatches.push({ openTimeMs, field: "tradeCount", nativeValue: n.tradeCount, derivedValue: d.tradeCount });
  }

  const coverageMismatch = missingNativeOpenTimesMs.length > 0 || missingDerivedOpenTimesMs.length > 0;
  const unverifiable = uncomparableQuoteVolumeCount > 0 || uncomparableTradeCountCount > 0;
  const status = mismatches.length > 0 ? "mismatch"
    : coverageMismatch ? "coverage_mismatch"
    : unverifiable ? "unverifiable"
    : "exact_match";

  return Object.freeze({
    version: "native-vs-derived-candle-reconciliation-v1",
    timeframe,
    nativeCount: nativeCandles.length,
    derivedCount: derivedCandles.length,
    matchedCount,
    missingNativeOpenTimesMs: Object.freeze(missingNativeOpenTimesMs),
    missingDerivedOpenTimesMs: Object.freeze(missingDerivedOpenTimesMs),
    mismatches: Object.freeze(mismatches),
    uncomparableQuoteVolumeCount,
    uncomparableTradeCountCount,
    status
  });
}
