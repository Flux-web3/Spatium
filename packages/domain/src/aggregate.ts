import type { NonNegativeDecimalString } from "./decimal-string.js";
import type { ProductType, Venue } from "./market-data.js";

export const ONE_MINUTE_MS = 60_000 as const;

/**
 * Explicit coverage state for a one-minute window. Only "complete" can produce
 * a valid aggregate. A window without proven coverage must never be read as a
 * zero-activity interval.
 */
export type CoverageState =
  | "complete"
  | "incomplete"
  | "stale"
  | "degraded"
  | "sequence_gap"
  | "unverified_mapping"
  | "unavailable";

export const COVERAGE_STATES: readonly CoverageState[] = [
  "complete",
  "incomplete",
  "stale",
  "degraded",
  "sequence_gap",
  "unverified_mapping",
  "unavailable"
];

export type ClassificationStatus = "not_reported" | "partial" | "complete";

export interface AggregateSeriesKey {
  readonly mappingId: string;
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly venueInstrumentId: string;
  readonly canonicalInstrumentId: string;
  readonly quoteAsset: string;
  readonly mappingVersion: string;
}

/**
 * A deterministic, event-time one-minute aggregate for exactly one
 * venue/product/instrument mapping. Null means unknown/not reported;
 * "0" means a measured zero inside a covered window.
 */
export interface OneMinuteAggregate {
  readonly series: AggregateSeriesKey;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly coverageState: CoverageState;
  /** Exact number of milliseconds of the window with proven source coverage. */
  readonly coveredDurationMs: number;
  readonly openPrice: NonNegativeDecimalString | null;
  readonly highPrice: NonNegativeDecimalString | null;
  readonly lowPrice: NonNegativeDecimalString | null;
  readonly closePrice: NonNegativeDecimalString | null;
  readonly baseQuantity: NonNegativeDecimalString | null;
  readonly quoteTurnover: NonNegativeDecimalString | null;
  /** Null when the window is unavailable (no observation could be made). */
  readonly tradeCount: number | null;
  /** Complete-only (legacy semantics): null when any trade's aggressor side is unknown. */
  readonly takerBuyQuoteTurnover: NonNegativeDecimalString | null;
  readonly takerSellQuoteTurnover: NonNegativeDecimalString | null;
  /**
   * Aggressor breakdown that keeps the known part when some trades are
   * unclassified: buy + sell + unknown = quoteTurnover. Unknown turnover is
   * never allocated to either side. not_reported when quote turnover is
   * unknown or the window is unavailable; an empty covered window is a
   * measured zero ("complete", all zero).
   */
  readonly aggressorClassificationStatus: ClassificationStatus;
  readonly aggressorBuyQuoteTurnover: NonNegativeDecimalString | null;
  readonly aggressorSellQuoteTurnover: NonNegativeDecimalString | null;
  readonly aggressorUnknownQuoteTurnover: NonNegativeDecimalString | null;
  readonly aggressorBuyTradeCount: number | null;
  readonly aggressorSellTradeCount: number | null;
  readonly aggressorUnknownTradeCount: number | null;
  /** Duplicate source events discarded inside this window (capture statistic; not part of replay identity). */
  readonly duplicateEventCount: number;
  readonly rpiClassificationStatus: ClassificationStatus;
  readonly rpiQuoteTurnover: NonNegativeDecimalString | null;
  readonly nonRpiQuoteTurnover: NonNegativeDecimalString | null;
  readonly rpiUnclassifiedQuoteTurnover: NonNegativeDecimalString | null;
  readonly blockTradeClassificationStatus: ClassificationStatus;
  readonly blockTradeQuoteTurnover: NonNegativeDecimalString | null;
  readonly nonBlockTradeQuoteTurnover: NonNegativeDecimalString | null;
  readonly blockTradeUnclassifiedQuoteTurnover: NonNegativeDecimalString | null;
  readonly firstSourceEventTimeMs: number | null;
  readonly lastSourceEventTimeMs: number | null;
  readonly firstSourceEventId: string | null;
  readonly lastSourceEventId: string | null;
  readonly lastReceivedAtMs: number | null;
  readonly adapterVersions: readonly string[];
  readonly aggregationVersion: string;
  readonly qualityReasons: readonly string[];
}

export function isAggregateValid(aggregate: OneMinuteAggregate): boolean {
  return aggregate.coverageState === "complete" &&
    aggregate.coveredDurationMs === aggregate.windowEndMs - aggregate.windowStartMs &&
    aggregate.qualityReasons.length === 0;
}

export function minuteFloor(timestampMs: number): number {
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0) {
    throw new RangeError("Timestamp must be a non-negative safe integer.");
  }
  return timestampMs - (timestampMs % ONE_MINUTE_MS);
}
