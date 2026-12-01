import { TIMEFRAME_MS, findCandleGaps, type Candle, type CandleSeriesKey } from "@vie-mavi/domain";
import { candleSnapshot, hashObject } from "./hash.js";

/**
 * Deterministic historical coverage report (vie-coverage-v1). Identical
 * inputs give a byte-identical report and hash. States are kept distinct:
 * - unavailable: before the first stored candle or after the last closed one
 *   (not fetched, not permitted, or before the instrument existed);
 * - missing: an expected candle inside [first, last] that is not stored;
 * - invalid / incomplete: rows the provider sent that were rejected
 *   (from fetch evidence) — never stored;
 * - measured zero: a stored candle whose traded volume is exactly 0.
 * Nothing is filled, interpolated or forward-filled.
 */
export const COVERAGE_REPORT_VERSION = "vie-coverage-v1";

export interface FetchTotals {
  readonly pages: number;
  readonly received: number;
  readonly invalid: number;
  readonly outOfOrder: number;
  readonly duplicatesInPages: number;
  readonly openSkipped: number;
  readonly identical: number;
  readonly conflicts: number;
  readonly rejected: number;
}

export interface CoverageInput {
  readonly seriesId: string;
  readonly series: CandleSeriesKey;
  readonly sourceKind: "exchange_rest" | "fixture" | "local_import";
  readonly dataClass: "exchange" | "synthetic" | "local_import";
  readonly provider: string;
  readonly rightsStatus: string | null;
  /** Stored candles of exactly this series, ascending (as loaded from the database). */
  readonly candles: readonly Candle[];
  readonly fetchTotals: FetchTotals | null;
  /** Open times where a provider value differed from the stored candle (kept as evidence). */
  readonly conflictOpenTimesMs: readonly number[];
  readonly endpoints: readonly string[];
  readonly asOfMs: number;
}

export interface CoverageReport {
  readonly reportVersion: string;
  readonly seriesId: string;
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  readonly canonicalInstrument: null;
  readonly canonicalInstrumentNote: string;
  readonly timeframe: string;
  readonly sourceKind: string;
  readonly dataClass: string;
  readonly provider: string;
  readonly endpoints: readonly string[];
  readonly rightsStatus: string | null;
  readonly asOf: string;
  readonly firstCandle: string | null;
  readonly lastCandle: string | null;
  readonly expectedCandles: number;
  readonly receivedCandles: number;
  readonly missingCandles: number;
  readonly missingIntervals: readonly { readonly from: string; readonly to: string; readonly candles: number }[];
  readonly measuredZeroVolumeCandles: number;
  readonly duplicates: { readonly identicalReDeliveries: number; readonly duplicateRowsInPages: number } | null;
  readonly conflicts: number;
  readonly conflictOpenTimes: readonly string[];
  readonly invalidRowsFromProvider: number | null;
  readonly incompleteRowsSkipped: number | null;
  readonly outOfOrderRowsFromProvider: number | null;
  readonly fetchPages: number | null;
  readonly timestampPrecision: string;
  readonly sourceCorrectionsObserved: number;
  readonly coveragePercent: string | null;
  readonly dataSnapshotId: string;
  readonly dataSnapshotHash: string;
  readonly integrity: { readonly status: "pass" | "fail"; readonly failures: readonly string[] };
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

export function buildCoverageReport(input: CoverageInput): { report: CoverageReport; reportHash: string } {
  const tf = TIMEFRAME_MS[input.series.timeframe];
  const candles = input.candles;
  for (const c of candles) {
    if (c.series.venue !== input.series.venue || c.series.productType !== input.series.productType || c.series.symbol !== input.series.symbol || c.series.timeframe !== input.series.timeframe) {
      throw new RangeError("Coverage input contains a candle from another series; series are never blended.");
    }
  }
  const first = candles[0]?.openTimeMs ?? null;
  const last = candles.at(-1)?.openTimeMs ?? null;
  const expected = first === null || last === null ? 0 : Math.round((last - first) / tf) + 1;
  const ordered = candles.every((c, i) => i === 0 || c.openTimeMs > candles[i - 1]!.openTimeMs);
  const gaps = ordered ? findCandleGaps(candles.map(c => c.openTimeMs), input.series.timeframe) : [];
  const missing = gaps.reduce((acc, g) => acc + g.missingCount, 0);
  const snapshot = candleSnapshot(input.series.venue + ":" + input.series.productType + ":" + input.series.symbol + ":" + input.series.timeframe + ":" + input.sourceKind, candles);
  const failures: string[] = [];
  if (candles.length === 0) failures.push("no_candles");
  if (missing > 0) failures.push("missing_candles:" + missing);
  if (input.conflictOpenTimesMs.length > 0) failures.push("unresolved_conflicts:" + input.conflictOpenTimesMs.length);
  if (candles.some(c => c.openTimeMs % tf !== 0)) failures.push("unaligned_timestamps");
  if (!ordered) failures.push("unordered_or_duplicate_storage");
  const report: CoverageReport = {
    reportVersion: COVERAGE_REPORT_VERSION,
    seriesId: input.seriesId,
    venue: input.series.venue,
    productType: input.series.productType,
    symbol: input.series.symbol,
    canonicalInstrument: null,
    canonicalInstrumentNote: "Not inferred from the ticker; taken from verified exchange metadata only (instrument registry).",
    timeframe: input.series.timeframe,
    sourceKind: input.sourceKind,
    dataClass: input.dataClass,
    provider: input.provider,
    endpoints: [...input.endpoints].sort(),
    rightsStatus: input.rightsStatus,
    asOf: new Date(input.asOfMs).toISOString(),
    firstCandle: iso(first),
    lastCandle: iso(last),
    expectedCandles: expected,
    receivedCandles: candles.length,
    missingCandles: missing,
    missingIntervals: gaps.map(g => ({ from: new Date(g.fromOpenTimeMs).toISOString(), to: new Date(g.toOpenTimeMs).toISOString(), candles: g.missingCount })),
    measuredZeroVolumeCandles: candles.filter(c => /^0(\.0+)?$/.test(c.baseVolume)).length,
    duplicates: input.fetchTotals === null ? null : { identicalReDeliveries: input.fetchTotals.identical, duplicateRowsInPages: input.fetchTotals.duplicatesInPages },
    conflicts: input.conflictOpenTimesMs.length,
    conflictOpenTimes: [...input.conflictOpenTimesMs].sort((a, b) => a - b).map(t => new Date(t).toISOString()),
    invalidRowsFromProvider: input.fetchTotals?.invalid ?? null,
    incompleteRowsSkipped: input.fetchTotals?.openSkipped ?? null,
    outOfOrderRowsFromProvider: input.fetchTotals?.outOfOrder ?? null,
    fetchPages: input.fetchTotals?.pages ?? null,
    timestampPrecision: "milliseconds, UTC, aligned to the " + input.series.timeframe + " grid (microsecond archive timestamps converted only when exactly divisible)",
    sourceCorrectionsObserved: input.conflictOpenTimesMs.length,
    coveragePercent: expected === 0 ? null : ((candles.length / expected) * 100).toFixed(4),
    dataSnapshotId: "candles:" + snapshot.contentHash.slice(0, 16),
    dataSnapshotHash: snapshot.contentHash,
    integrity: { status: failures.length === 0 ? "pass" : "fail", failures }
  };
  return { report, reportHash: hashObject(report) };
}
