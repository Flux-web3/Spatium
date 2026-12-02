import {
  addNonNegativeDecimalStrings,
  compareNonNegativeDecimalStrings,
  type ClassificationStatus,
  type NonNegativeDecimalString,
  type TradeObservation
} from "@vie-mavi/domain";

const DIGITS = /^\d+$/u;

/**
 * Deterministic total order of trades inside one mapping:
 * event time, then numeric source ID when both IDs are numeric (Binance
 * aggregate IDs, Bybit Spot IDs), then source sequence, then lexical ID.
 * Bybit linear trade IDs are UUIDs; same-millisecond ties are then ordered by
 * seq and lexical ID, which is deterministic but not proven exchange order.
 */
export function compareTradeOrder(a: TradeObservation, b: TradeObservation): number {
  if (a.eventTimeMs !== b.eventTimeMs) return a.eventTimeMs < b.eventTimeMs ? -1 : 1;
  if (DIGITS.test(a.sourceEventId) && DIGITS.test(b.sourceEventId)) {
    const left = BigInt(a.sourceEventId);
    const right = BigInt(b.sourceEventId);
    if (left !== right) return left < right ? -1 : 1;
    return 0;
  }
  if (a.sourceSequence !== null && b.sourceSequence !== null && a.sourceSequence !== b.sourceSequence) {
    const left = BigInt(a.sourceSequence);
    const right = BigInt(b.sourceSequence);
    return left < right ? -1 : 1;
  }
  if (a.sourceEventId === b.sourceEventId) return 0;
  return a.sourceEventId < b.sourceEventId ? -1 : 1;
}

function add(left: NonNegativeDecimalString | null, right: NonNegativeDecimalString): NonNegativeDecimalString {
  return left === null ? right : addNonNegativeDecimalStrings(left, right);
}

interface Buckets {
  classified: number;
  unclassified: number;
  positive: NonNegativeDecimalString | null;
  negative: NonNegativeDecimalString | null;
  unknown: NonNegativeDecimalString | null;
}

function emptyBuckets(): Buckets {
  return { classified: 0, unclassified: 0, positive: null, negative: null, unknown: null };
}

export interface WindowSummary {
  readonly tradeCount: number;
  readonly openPrice: NonNegativeDecimalString | null;
  readonly highPrice: NonNegativeDecimalString | null;
  readonly lowPrice: NonNegativeDecimalString | null;
  readonly closePrice: NonNegativeDecimalString | null;
  readonly baseQuantity: NonNegativeDecimalString | null;
  readonly quoteTurnover: NonNegativeDecimalString | null;
  readonly takerBuyQuoteTurnover: NonNegativeDecimalString | null;
  readonly takerSellQuoteTurnover: NonNegativeDecimalString | null;
  readonly aggressorClassificationStatus: ClassificationStatus;
  readonly aggressorBuyQuoteTurnover: NonNegativeDecimalString | null;
  readonly aggressorSellQuoteTurnover: NonNegativeDecimalString | null;
  readonly aggressorUnknownQuoteTurnover: NonNegativeDecimalString | null;
  readonly aggressorBuyTradeCount: number | null;
  readonly aggressorSellTradeCount: number | null;
  readonly aggressorUnknownTradeCount: number | null;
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
  readonly reasons: readonly string[];
}

/**
 * Exact, order-independent accumulator for one event-time window. The result
 * does not depend on arrival order: OHLC uses the deterministic trade order
 * and every sum is exact decimal addition.
 */
export class WindowAccumulator {
  public readonly windowStartMs: number;
  public readonly windowEndMs: number;
  private readonly eventIds = new Set<string>();
  private openTrade: TradeObservation | null = null;
  private closeTrade: TradeObservation | null = null;
  private high: NonNegativeDecimalString | null = null;
  private low: NonNegativeDecimalString | null = null;
  private baseQuantity: NonNegativeDecimalString | null = null;
  private baseUnknown = false;
  private quoteTurnover: NonNegativeDecimalString | null = null;
  private quoteUnknown = false;
  private takerBuy: NonNegativeDecimalString | null = null;
  private takerSell: NonNegativeDecimalString | null = null;
  private aggressorUnknown = false;
  private aggressorUnknownTurnover: NonNegativeDecimalString | null = null;
  private readonly sideCounts = { buy: 0, sell: 0, unknown: 0 };
  private duplicates = 0;
  private readonly rpi = emptyBuckets();
  private readonly block = emptyBuckets();
  private minEventTime: number | null = null;
  private maxEventTime: number | null = null;
  private maxReceivedAt: number | null = null;
  private readonly adapterVersions = new Set<string>();

  public constructor(windowStartMs: number, windowEndMs: number) {
    this.windowStartMs = windowStartMs;
    this.windowEndMs = windowEndMs;
  }

  public get tradeCount(): number {
    return this.eventIds.size;
  }

  public has(sourceEventId: string): boolean {
    return this.eventIds.has(sourceEventId);
  }

  public sourceEventIds(): ReadonlySet<string> {
    return this.eventIds;
  }

  /** Returns false (and changes nothing) for a duplicate source event ID. */
  public add(trade: TradeObservation): boolean {
    if (trade.eventTimeMs < this.windowStartMs || trade.eventTimeMs >= this.windowEndMs) {
      throw new RangeError("Trade event time is outside this window.");
    }
    if (this.eventIds.has(trade.sourceEventId)) {
      this.duplicates += 1;
      return false;
    }
    this.eventIds.add(trade.sourceEventId);

    if (this.openTrade === null || compareTradeOrder(trade, this.openTrade) < 0) this.openTrade = trade;
    if (this.closeTrade === null || compareTradeOrder(trade, this.closeTrade) > 0) this.closeTrade = trade;
    if (this.high === null || compareNonNegativeDecimalStrings(trade.price, this.high) > 0) this.high = trade.price;
    if (this.low === null || compareNonNegativeDecimalStrings(trade.price, this.low) < 0) this.low = trade.price;

    if (trade.aggressor.status === "known") this.sideCounts[trade.aggressor.side === "buyer" ? "buy" : "sell"] += 1;
    else this.sideCounts.unknown += 1;

    if (trade.baseQuantity === null) this.baseUnknown = true;
    else this.baseQuantity = add(this.baseQuantity, trade.baseQuantity);

    const quote = trade.quoteTurnover;
    if (quote === null) {
      this.quoteUnknown = true;
    } else {
      this.quoteTurnover = add(this.quoteTurnover, quote);
      if (trade.aggressor.status === "known") {
        if (trade.aggressor.side === "buyer") this.takerBuy = add(this.takerBuy, quote);
        else this.takerSell = add(this.takerSell, quote);
      } else {
        this.aggressorUnknown = true;
        this.aggressorUnknownTurnover = add(this.aggressorUnknownTurnover, quote);
      }
      this.classifyRpi(trade, quote);
      if (trade.isBlockTrade === null) {
        this.block.unclassified += 1;
        this.block.unknown = add(this.block.unknown, quote);
      } else {
        this.block.classified += 1;
        if (trade.isBlockTrade) this.block.positive = add(this.block.positive, quote);
        else this.block.negative = add(this.block.negative, quote);
      }
    }

    this.minEventTime = this.minEventTime === null ? trade.eventTimeMs : Math.min(this.minEventTime, trade.eventTimeMs);
    this.maxEventTime = this.maxEventTime === null ? trade.eventTimeMs : Math.max(this.maxEventTime, trade.eventTimeMs);
    this.maxReceivedAt = this.maxReceivedAt === null ? trade.receivedAtMs : Math.max(this.maxReceivedAt, trade.receivedAtMs);
    this.adapterVersions.add(trade.adapterVersion);
    return true;
  }

  private classifyRpi(trade: TradeObservation, quote: NonNegativeDecimalString): void {
    const rpi = trade.rpiClassification;
    if (rpi.status === "per_trade_flag") {
      this.rpi.classified += 1;
      if (rpi.isRpi) this.rpi.positive = add(this.rpi.positive, quote);
      else this.rpi.negative = add(this.rpi.negative, quote);
    } else if (
      rpi.status === "aggregate_quantity_breakdown" &&
      rpi.rpiQuoteTurnover !== null &&
      rpi.quoteTurnoverExcludingRpi !== null
    ) {
      this.rpi.classified += 1;
      this.rpi.positive = add(this.rpi.positive, rpi.rpiQuoteTurnover);
      this.rpi.negative = add(this.rpi.negative, rpi.quoteTurnoverExcludingRpi);
    } else {
      this.rpi.unclassified += 1;
      this.rpi.unknown = add(this.rpi.unknown, quote);
    }
  }

  public summarise(): WindowSummary {
    const zero = "0" as NonNegativeDecimalString;
    const count = this.eventIds.size;
    const quote = this.quoteUnknown ? null : (this.quoteTurnover ?? (count === 0 ? zero : null));
    const reasons: string[] = [];
    if (this.baseUnknown) reasons.push("base_quantity_unconverted");
    if (this.quoteUnknown) reasons.push("quote_turnover_unconverted");
    if (this.aggressorUnknown) reasons.push("aggressor_partially_unknown");

    const rpiSummary = classification(this.rpi, quote, count);
    const blockSummary = classification(this.block, quote, count);
    const sideKnown = quote !== null && !this.aggressorUnknown;
    // Breakdown keeps the known part; reported only when total quote turnover is known.
    const breakdown = quote !== null;

    return {
      tradeCount: count,
      openPrice: this.openTrade?.price ?? null,
      highPrice: this.high,
      lowPrice: this.low,
      closePrice: this.closeTrade?.price ?? null,
      baseQuantity: this.baseUnknown ? null : (this.baseQuantity ?? zero),
      quoteTurnover: quote,
      takerBuyQuoteTurnover: sideKnown ? (this.takerBuy ?? zero) : null,
      takerSellQuoteTurnover: sideKnown ? (this.takerSell ?? zero) : null,
      aggressorClassificationStatus: !breakdown ? "not_reported" : (this.aggressorUnknown ? "partial" : "complete"),
      aggressorBuyQuoteTurnover: breakdown ? (this.takerBuy ?? zero) : null,
      aggressorSellQuoteTurnover: breakdown ? (this.takerSell ?? zero) : null,
      aggressorUnknownQuoteTurnover: breakdown ? (this.aggressorUnknownTurnover ?? zero) : null,
      aggressorBuyTradeCount: breakdown ? this.sideCounts.buy : null,
      aggressorSellTradeCount: breakdown ? this.sideCounts.sell : null,
      aggressorUnknownTradeCount: breakdown ? this.sideCounts.unknown : null,
      duplicateEventCount: this.duplicates,
      rpiClassificationStatus: rpiSummary.status,
      rpiQuoteTurnover: rpiSummary.positive,
      nonRpiQuoteTurnover: rpiSummary.negative,
      rpiUnclassifiedQuoteTurnover: rpiSummary.unknown,
      blockTradeClassificationStatus: blockSummary.status,
      blockTradeQuoteTurnover: blockSummary.positive,
      nonBlockTradeQuoteTurnover: blockSummary.negative,
      blockTradeUnclassifiedQuoteTurnover: blockSummary.unknown,
      firstSourceEventTimeMs: this.minEventTime,
      lastSourceEventTimeMs: this.maxEventTime,
      firstSourceEventId: this.openTrade?.sourceEventId ?? null,
      lastSourceEventId: this.closeTrade?.sourceEventId ?? null,
      lastReceivedAtMs: this.maxReceivedAt,
      adapterVersions: [...this.adapterVersions].sort(),
      reasons
    };
  }
}

/**
 * Partial or complete classification requires a known total. When nothing was
 * classified (or the window is empty), the buckets stay null: "not reported"
 * is never written as zero.
 */
function classification(
  buckets: Buckets,
  quote: NonNegativeDecimalString | null,
  tradeCount: number
): {
  status: ClassificationStatus;
  positive: NonNegativeDecimalString | null;
  negative: NonNegativeDecimalString | null;
  unknown: NonNegativeDecimalString | null;
} {
  const zero = "0" as NonNegativeDecimalString;
  if (quote === null || tradeCount === 0 || buckets.classified === 0) {
    return { status: "not_reported", positive: null, negative: null, unknown: null };
  }
  return {
    status: buckets.unclassified === 0 ? "complete" : "partial",
    positive: buckets.positive ?? zero,
    negative: buckets.negative ?? zero,
    unknown: buckets.unknown ?? zero
  };
}
