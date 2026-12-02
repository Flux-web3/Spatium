import {
  floorRatioDecimalString,
  minuteFloor,
  ONE_MINUTE_MS,
  type AggregateSeriesKey,
  type CoverageState,
  type OneMinuteAggregate,
  type TradeObservation
} from "@vie-mavi/domain";
import { WindowAccumulator } from "./window-accumulator.js";

export const AGGREGATION_VERSION = "vie-agg-1m-v1";

export type AddTradeResult =
  | { readonly status: "accepted"; readonly windowStartMs: number }
  | { readonly status: "duplicate"; readonly windowStartMs: number }
  /** A never-seen trade for an already finalized window. */
  | { readonly status: "late"; readonly windowStartMs: number }
  | { readonly status: "rejected"; readonly reason: "series_mismatch" };

export interface WindowCoverage {
  readonly state: CoverageState;
  readonly coveredDurationMs: number;
  readonly reasons: readonly string[];
}

export interface MappingAggregatorOptions {
  /** Finalized windows whose event IDs are retained to classify replays. */
  readonly retainedFinalizedWindows?: number;
  /** Hard cap on open windows held in memory (backpressure guard). */
  readonly maxOpenWindows?: number;
}

/**
 * Deterministic event-time aggregation for exactly one venue/product/
 * instrument mapping. It cannot receive another series: every trade's
 * identity must match the mapping key, so venues, products and quote assets
 * can never be merged.
 */
export class MappingAggregator {
  public readonly series: AggregateSeriesKey;
  private readonly windows = new Map<number, WindowAccumulator>();
  private readonly finalizedIds = new Map<number, ReadonlySet<string>>();
  private readonly retainedFinalizedWindows: number;
  private readonly maxOpenWindows: number;
  private nextWindow: number | null = null;

  public constructor(series: AggregateSeriesKey, options: MappingAggregatorOptions = {}) {
    this.series = series;
    this.retainedFinalizedWindows = options.retainedFinalizedWindows ?? 10;
    this.maxOpenWindows = options.maxOpenWindows ?? 240;
  }

  /** First window that has not been finalized; null until initialised. */
  public get nextWindowStartMs(): number | null {
    return this.nextWindow;
  }

  public get openWindowCount(): number {
    return this.windows.size;
  }

  public initialise(nextWindowStartMs: number): void {
    if (this.nextWindow !== null) throw new Error("Aggregator already initialised.");
    if (nextWindowStartMs % ONE_MINUTE_MS !== 0) throw new RangeError("Window start must be minute-aligned.");
    this.nextWindow = nextWindowStartMs;
  }

  public addTrade(trade: TradeObservation): AddTradeResult {
    const identity = trade.identity;
    if (
      identity.venue !== this.series.venue ||
      identity.productType !== this.series.productType ||
      identity.venueInstrumentId !== this.series.venueInstrumentId ||
      identity.quoteAsset !== this.series.quoteAsset ||
      identity.mappingVersion !== this.series.mappingVersion
    ) {
      return { status: "rejected", reason: "series_mismatch" };
    }
    const windowStartMs = minuteFloor(trade.eventTimeMs);
    if (this.nextWindow === null) throw new Error("Aggregator must be initialised before trades are added.");

    if (windowStartMs < this.nextWindow) {
      const retained = this.finalizedIds.get(windowStartMs);
      if (retained?.has(trade.sourceEventId) === true) return { status: "duplicate", windowStartMs };
      return { status: "late", windowStartMs };
    }

    let window = this.windows.get(windowStartMs);
    if (window === undefined) {
      if (this.windows.size >= this.maxOpenWindows) {
        throw new RangeError("Open-window limit reached for " + this.series.mappingId + "; refusing unbounded growth.");
      }
      window = new WindowAccumulator(windowStartMs, windowStartMs + ONE_MINUTE_MS);
      this.windows.set(windowStartMs, window);
    }
    return window.add(trade)
      ? { status: "accepted", windowStartMs }
      : { status: "duplicate", windowStartMs };
  }

  /** Whether the source event ID is known in an open or retained finalized window. */
  public hasSeen(windowStartMs: number, sourceEventId: string): boolean {
    return this.windows.get(windowStartMs)?.has(sourceEventId) === true ||
      this.finalizedIds.get(windowStartMs)?.has(sourceEventId) === true;
  }

  /**
   * Finalize the next window in strict order. Windows are never finalized out
   * of order, so a durable checkpoint always describes a contiguous prefix.
   */
  public finalizeNext(coverage: WindowCoverage): OneMinuteAggregate {
    if (this.nextWindow === null) throw new Error("Aggregator is not initialised.");
    const start = this.nextWindow;
    const end = start + ONE_MINUTE_MS;
    if (!Number.isSafeInteger(coverage.coveredDurationMs) || coverage.coveredDurationMs < 0 || coverage.coveredDurationMs > ONE_MINUTE_MS) {
      throw new RangeError("coveredDurationMs must be within the window.");
    }
    if (coverage.state === "complete" && coverage.coveredDurationMs !== ONE_MINUTE_MS) {
      throw new RangeError("A complete window must have full coverage.");
    }
    const window = this.windows.get(start) ?? new WindowAccumulator(start, end);
    this.windows.delete(start);
    this.nextWindow = end;

    const summary = window.summarise();
    let state = coverage.state;
    // Observed trades in a window without any proven coverage are a partial
    // observation, not "unavailable".
    if (state === "unavailable" && summary.tradeCount > 0) state = "incomplete";
    const reasons = [...new Set([...coverage.reasons, ...summary.reasons])].sort();
    if (state === "complete" && reasons.length > 0) state = "degraded";

    this.finalizedIds.set(start, window.sourceEventIds());
    for (const key of [...this.finalizedIds.keys()].sort((a, b) => a - b)) {
      if (this.finalizedIds.size <= this.retainedFinalizedWindows) break;
      this.finalizedIds.delete(key);
    }

    const unavailable = state === "unavailable";
    return {
      series: this.series,
      windowStartMs: start,
      windowEndMs: end,
      coverageState: state,
      coveredDurationMs: coverage.coveredDurationMs,
      openPrice: summary.openPrice,
      highPrice: summary.highPrice,
      lowPrice: summary.lowPrice,
      closePrice: summary.closePrice,
      baseQuantity: unavailable ? null : summary.baseQuantity,
      quoteTurnover: unavailable ? null : summary.quoteTurnover,
      tradeCount: unavailable ? null : summary.tradeCount,
      takerBuyQuoteTurnover: unavailable ? null : summary.takerBuyQuoteTurnover,
      takerSellQuoteTurnover: unavailable ? null : summary.takerSellQuoteTurnover,
      aggressorClassificationStatus: unavailable ? "not_reported" : summary.aggressorClassificationStatus,
      aggressorBuyQuoteTurnover: unavailable ? null : summary.aggressorBuyQuoteTurnover,
      aggressorSellQuoteTurnover: unavailable ? null : summary.aggressorSellQuoteTurnover,
      aggressorUnknownQuoteTurnover: unavailable ? null : summary.aggressorUnknownQuoteTurnover,
      aggressorBuyTradeCount: unavailable ? null : summary.aggressorBuyTradeCount,
      aggressorSellTradeCount: unavailable ? null : summary.aggressorSellTradeCount,
      aggressorUnknownTradeCount: unavailable ? null : summary.aggressorUnknownTradeCount,
      duplicateEventCount: summary.duplicateEventCount,
      rpiClassificationStatus: summary.rpiClassificationStatus,
      rpiQuoteTurnover: summary.rpiQuoteTurnover,
      nonRpiQuoteTurnover: summary.nonRpiQuoteTurnover,
      rpiUnclassifiedQuoteTurnover: summary.rpiUnclassifiedQuoteTurnover,
      blockTradeClassificationStatus: summary.blockTradeClassificationStatus,
      blockTradeQuoteTurnover: summary.blockTradeQuoteTurnover,
      nonBlockTradeQuoteTurnover: summary.nonBlockTradeQuoteTurnover,
      blockTradeUnclassifiedQuoteTurnover: summary.blockTradeUnclassifiedQuoteTurnover,
      firstSourceEventTimeMs: summary.firstSourceEventTimeMs,
      lastSourceEventTimeMs: summary.lastSourceEventTimeMs,
      firstSourceEventId: summary.firstSourceEventId,
      lastSourceEventId: summary.lastSourceEventId,
      lastReceivedAtMs: summary.lastReceivedAtMs,
      adapterVersions: summary.adapterVersions,
      aggregationVersion: AGGREGATION_VERSION,
      qualityReasons: reasons
    };
  }

  /** Skip windows without writing them (used only after a recorded long gap). */
  public skipTo(windowStartMs: number): void {
    if (this.nextWindow === null || windowStartMs <= this.nextWindow) return;
    if (windowStartMs % ONE_MINUTE_MS !== 0) throw new RangeError("Window start must be minute-aligned.");
    for (const key of [...this.windows.keys()]) if (key < windowStartMs) this.windows.delete(key);
    this.nextWindow = windowStartMs;
  }

  /** Discard open (unfinalized) state, e.g. when ingestion pauses. */
  public discardOpenWindows(): number {
    const count = this.windows.size;
    this.windows.clear();
    return count;
  }
}

/** Coverage ratio column: exact floor at 6 decimals; never overstated. */
export function coverageRatio(coveredDurationMs: number): string {
  return floorRatioDecimalString(BigInt(coveredDurationMs), BigInt(ONE_MINUTE_MS), 6);
}
