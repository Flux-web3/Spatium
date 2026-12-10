import {
  asNonNegativeDecimalString,
  decAdd,
  decCmp,
  decDiv,
  decMul,
  decSub,
  type NonNegativeDecimalString
} from "@vie-mavi/domain";

export type LiquidityMarketType = "spot" | "linear_perpetual";
export type LiquidityTier = "A" | "B" | "C";
export type BaselineQualityFlag = "LOW_BASELINE_ANOMALY" | "SPARSE_HISTORY" | "BASELINE_UNAVAILABLE";

export interface OrderBookLevel {
  readonly price: string;
  readonly quantity: string;
}

export interface LiquidityOrderBook {
  readonly timestampMs: number;
  /** Best bid first; descending price. */
  readonly bids: readonly OrderBookLevel[];
  /** Best ask first; ascending price. */
  readonly asks: readonly OrderBookLevel[];
}

export interface LiquidityPolicy {
  readonly marketType: LiquidityMarketType;
  readonly minTurnover24hUsdt: string;
  readonly preferredTurnover24hUsdt: string;
  readonly minTurnover30mUsdt: string;
  readonly preferredTurnover30mUsdt: string;
  readonly minDepthPerSide1PctUsdt: string;
  readonly preferredDepthPerSide1PctUsdt: string;
  readonly maxSpreadPct: string;
  readonly preferredSpreadPct: string;
  readonly maxBookAgeMs: number;
  readonly depthBandPct: string;
  readonly referenceTradeSizesUsdt: readonly string[];
  readonly version: string;
}

export interface SlippageEstimate {
  readonly notionalUsdt: string;
  readonly filledNotionalUsdt: string;
  readonly status: "filled" | "insufficient_depth";
  readonly averageFillPrice: string | null;
  /** Positive cost in percent relative to mid; includes the spread. Null if not fully filled. */
  readonly slippagePctVsMid: string | null;
}

export interface LiquidityAssessment {
  readonly status: "assessed" | "unverified";
  readonly liquidityTier: LiquidityTier | null;
  readonly tradeabilityStatus: "qualified" | "restricted" | "unverified";
  readonly spreadPct: string | null;
  readonly midPrice: string | null;
  readonly bidDepth1PctUsdt: string | null;
  readonly askDepth1PctUsdt: string | null;
  readonly bookAgeMs: number | null;
  readonly buySlippage: readonly SlippageEstimate[];
  readonly sellSlippage: readonly SlippageEstimate[];
  readonly flags: readonly string[];
  readonly baselineQualityFlags: readonly BaselineQualityFlag[];
  readonly policyVersion: string;
}

export const DEFAULT_LIQUIDITY_POLICIES: Readonly<Record<LiquidityMarketType, LiquidityPolicy>> = {
  spot: {
    marketType: "spot",
    minTurnover24hUsdt: "5000000",
    preferredTurnover24hUsdt: "20000000",
    minTurnover30mUsdt: "100000",
    preferredTurnover30mUsdt: "250000",
    minDepthPerSide1PctUsdt: "10000",
    preferredDepthPerSide1PctUsdt: "25000",
    maxSpreadPct: "0.20",
    preferredSpreadPct: "0.10",
    maxBookAgeMs: 5000,
    depthBandPct: "1",
    referenceTradeSizesUsdt: ["500", "1000", "5000", "10000"],
    version: "spatium-liquidity-v1-provisional"
  },
  linear_perpetual: {
    marketType: "linear_perpetual",
    minTurnover24hUsdt: "10000000",
    preferredTurnover24hUsdt: "30000000",
    minTurnover30mUsdt: "150000",
    preferredTurnover30mUsdt: "500000",
    minDepthPerSide1PctUsdt: "10000",
    preferredDepthPerSide1PctUsdt: "25000",
    maxSpreadPct: "0.15",
    preferredSpreadPct: "0.08",
    maxBookAgeMs: 5000,
    depthBandPct: "1",
    referenceTradeSizesUsdt: ["500", "1000", "5000", "10000"],
    version: "spatium-liquidity-v1-provisional"
  }
};

export interface LiquidityQualificationInput {
  readonly marketType: LiquidityMarketType;
  readonly turnover24hUsdt: string;
  readonly turnover30mUsdt: string;
  readonly alertWindowMinutes: number;
  readonly orderBook: LiquidityOrderBook;
  readonly assessedAtMs: number;
  readonly baselineQualityFlags?: readonly BaselineQualityFlag[];
  readonly policy?: LiquidityPolicy;
}

interface ParsedBook {
  readonly bids: readonly { readonly price: NonNegativeDecimalString; readonly quantity: NonNegativeDecimalString }[];
  readonly asks: readonly { readonly price: NonNegativeDecimalString; readonly quantity: NonNegativeDecimalString }[];
}

function positive(value: string, field: string): NonNegativeDecimalString {
  const parsed = asNonNegativeDecimalString(value);
  if (decCmp(parsed, "0") <= 0) throw new RangeError(field + " must be greater than zero.");
  return parsed;
}

function nonNegative(value: string, field: string): NonNegativeDecimalString {
  return asNonNegativeDecimalString(value);
}

function parseBook(book: LiquidityOrderBook): ParsedBook {
  if (!Number.isSafeInteger(book.timestampMs) || book.timestampMs <= 0) throw new RangeError("orderBook.timestampMs must be a positive integer.");
  const parseLevels = (items: readonly OrderBookLevel[], side: "bid" | "ask") => {
    if (items.length === 0) throw new RangeError("order book has no " + side + " levels.");
    const levels = items.map((level, index) => ({
      price: positive(level.price, side + "[" + index + "].price"),
      quantity: positive(level.quantity, side + "[" + index + "].quantity")
    }));
    for (let i = 1; i < levels.length; i++) {
      const comparison = decCmp(levels[i - 1]!.price, levels[i]!.price);
      if (side === "bid" ? comparison < 0 : comparison > 0) {
        throw new RangeError(side + " levels are not correctly price-sorted.");
      }
    }
    return levels;
  };
  return { bids: parseLevels(book.bids, "bid"), asks: parseLevels(book.asks, "ask") };
}

function sumDepth(
  levels: ParsedBook["bids"] | ParsedBook["asks"],
  boundary: NonNegativeDecimalString,
  side: "bid" | "ask"
): NonNegativeDecimalString {
  let total: NonNegativeDecimalString = asNonNegativeDecimalString("0");
  for (const level of levels) {
    const inside = side === "bid"
      ? decCmp(level.price, boundary) >= 0
      : decCmp(level.price, boundary) <= 0;
    if (inside) total = asNonNegativeDecimalString(decAdd(total, decMul(level.price, level.quantity)));
  }
  return total;
}

function walkBook(
  levels: ParsedBook["bids"] | ParsedBook["asks"],
  notional: string,
  mid: NonNegativeDecimalString,
  boundary: NonNegativeDecimalString,
  side: "buy" | "sell"
): SlippageEstimate {
  const target = positive(notional, "reference trade size");
  let remaining = target;
  let baseQuantity: NonNegativeDecimalString = asNonNegativeDecimalString("0");
  let filled: NonNegativeDecimalString = asNonNegativeDecimalString("0");

  for (const level of levels) {
    const inside = side === "buy"
      ? decCmp(level.price, boundary) <= 0
      : decCmp(level.price, boundary) >= 0;
    if (!inside || decCmp(remaining, "0") <= 0) break;
    const levelCapacity = asNonNegativeDecimalString(decMul(level.price, level.quantity));
    const allocation = decCmp(levelCapacity, remaining) >= 0 ? remaining : levelCapacity;
    const quantity = decDiv(allocation, level.price, 24, "half_even");
    baseQuantity = asNonNegativeDecimalString(decAdd(baseQuantity, quantity));
    filled = asNonNegativeDecimalString(decAdd(filled, allocation));
    remaining = asNonNegativeDecimalString(decSub(remaining, allocation));
  }

  if (decCmp(remaining, "0") > 0 || decCmp(baseQuantity, "0") <= 0) {
    return {
      notionalUsdt: target,
      filledNotionalUsdt: filled,
      status: "insufficient_depth",
      averageFillPrice: null,
      slippagePctVsMid: null
    };
  }

  const averageFillPrice = decDiv(filled, baseQuantity, 18, "half_even");
  const priceCost = side === "buy" ? decSub(averageFillPrice, mid) : decSub(mid, averageFillPrice);
  const slippagePctVsMid = decMul(decDiv(priceCost, mid, 12, "half_even"), "100");
  return {
    notionalUsdt: target,
    filledNotionalUsdt: filled,
    status: "filled",
    averageFillPrice,
    slippagePctVsMid
  };
}

/**
 * Deterministic liquidity qualification. Exact decimal arithmetic is used for
 * all price, turnover, depth and fill calculations; numeric values are limited
 * to timestamps and interval lengths. A tier describes market liquidity only.
 * Baseline quality is kept separate so a liquid market is not mislabeled
 * illiquid merely because its historical anomaly denominator is unreliable.
 */
export function qualifyLiquidity(input: LiquidityQualificationInput): LiquidityAssessment {
  const policy = input.policy ?? DEFAULT_LIQUIDITY_POLICIES[input.marketType];
  if (policy.marketType !== input.marketType) throw new TypeError("Liquidity policy market type does not match the input.");
  if (!Number.isSafeInteger(input.assessedAtMs) || input.assessedAtMs <= 0) throw new RangeError("assessedAtMs must be a positive integer.");
  if (!Number.isSafeInteger(input.alertWindowMinutes) || input.alertWindowMinutes < 30) throw new RangeError("alertWindowMinutes must be >= 30.");
  const turnover24h = nonNegative(input.turnover24hUsdt, "turnover24hUsdt");
  const turnover30m = nonNegative(input.turnover30mUsdt, "turnover30mUsdt");
  const bookAgeMs = input.assessedAtMs - input.orderBook.timestampMs;
  const baselineFlags = [...new Set(input.baselineQualityFlags ?? [])];
  const flags: string[] = [];
  const unverified = (): LiquidityAssessment => ({
    status: "unverified", liquidityTier: null, tradeabilityStatus: "unverified",
    spreadPct: null, midPrice: null, bidDepth1PctUsdt: null, askDepth1PctUsdt: null,
    bookAgeMs: bookAgeMs >= 0 ? bookAgeMs : null, buySlippage: [], sellSlippage: [],
    flags, baselineQualityFlags: baselineFlags, policyVersion: policy.version
  });

  if (bookAgeMs < 0) { flags.push("FUTURE_BOOK_TIMESTAMP"); return unverified(); }
  if (bookAgeMs > policy.maxBookAgeMs) { flags.push("STALE_BOOK"); return unverified(); }

  let book: ParsedBook;
  try {
    book = parseBook(input.orderBook);
  } catch {
    flags.push("INVALID_OR_INCOMPLETE_BOOK");
    return unverified();
  }

  const bestBid = book.bids[0]!.price;
  const bestAsk = book.asks[0]!.price;
  if (decCmp(bestBid, bestAsk) >= 0) { flags.push("CROSSED_OR_LOCKED_BOOK"); return unverified(); }

  const mid = asNonNegativeDecimalString(decDiv(decAdd(bestBid, bestAsk), "2", 18, "half_even"));
  const band = policy.depthBandPct;
  const oneMinus = decSub("1", decDiv(band, "100", 12, "half_even"));
  const onePlus = decAdd("1", decDiv(band, "100", 12, "half_even"));
  const bidBoundary = asNonNegativeDecimalString(decMul(mid, oneMinus));
  const askBoundary = asNonNegativeDecimalString(decMul(mid, onePlus));
  if (decCmp(book.bids[book.bids.length - 1]!.price, bidBoundary) > 0 ||
      decCmp(book.asks[book.asks.length - 1]!.price, askBoundary) < 0) {
    flags.push("BOOK_DEPTH_COVERAGE_INCOMPLETE");
    return unverified();
  }
  const spreadPct = decMul(decDiv(decSub(bestAsk, bestBid), mid, 12, "half_even"), "100");
  const bidDepth = sumDepth(book.bids, bidBoundary, "bid");
  const askDepth = sumDepth(book.asks, askBoundary, "ask");

  if (decCmp(turnover24h, policy.minTurnover24hUsdt) < 0) flags.push("LOW_24H_TURNOVER");
  // Current 30m activity is an independent Stage 2 gate for every alert interval.
  if (decCmp(turnover30m, policy.minTurnover30mUsdt) < 0) flags.push("LOW_30M_TURNOVER");
  if (decCmp(bidDepth, policy.minDepthPerSide1PctUsdt) < 0) flags.push("THIN_BID_DEPTH");
  if (decCmp(askDepth, policy.minDepthPerSide1PctUsdt) < 0) flags.push("THIN_ASK_DEPTH");
  if (decCmp(spreadPct, policy.maxSpreadPct) > 0) flags.push("WIDE_SPREAD");

  const isB = flags.length === 0;
  const isA = isB && baselineFlags.length === 0 &&
    decCmp(turnover24h, policy.preferredTurnover24hUsdt) >= 0 &&
    decCmp(turnover30m, policy.preferredTurnover30mUsdt) >= 0 &&
    decCmp(bidDepth, policy.preferredDepthPerSide1PctUsdt) >= 0 &&
    decCmp(askDepth, policy.preferredDepthPerSide1PctUsdt) >= 0 &&
    decCmp(spreadPct, policy.preferredSpreadPct) <= 0;
  const liquidityTier: LiquidityTier = isA ? "A" : isB ? "B" : "C";

  const buySlippage = policy.referenceTradeSizesUsdt.map(size => walkBook(book.asks, size, mid, askBoundary, "buy"));
  const sellSlippage = policy.referenceTradeSizesUsdt.map(size => walkBook(book.bids, size, mid, bidBoundary, "sell"));
  const baselineRestricted = baselineFlags.length > 0;
  const tradeabilityStatus = liquidityTier === "C" || baselineRestricted ? "restricted" : "qualified";

  return {
    status: "assessed",
    liquidityTier,
    tradeabilityStatus,
    spreadPct,
    midPrice: mid,
    bidDepth1PctUsdt: bidDepth,
    askDepth1PctUsdt: askDepth,
    bookAgeMs,
    buySlippage,
    sellSlippage,
    flags,
    baselineQualityFlags: baselineFlags,
    policyVersion: policy.version
  };
}

/** Explicit result for a candidate that cannot be checked because order-book rights are not approved. */
export function unverifiedLiquidityAssessment(
  reason: "ORDERBOOK_ENTITLEMENT_NOT_APPROVED" | "ORDERBOOK_SOURCE_DISABLED" | "ORDERBOOK_REQUEST_DEFERRED",
  policyVersion = "spatium-liquidity-v1-provisional",
  baselineQualityFlags: readonly BaselineQualityFlag[] = []
): LiquidityAssessment {
  return {
    status: "unverified",
    liquidityTier: null,
    tradeabilityStatus: "unverified",
    spreadPct: null,
    midPrice: null,
    bidDepth1PctUsdt: null,
    askDepth1PctUsdt: null,
    bookAgeMs: null,
    buySlippage: [],
    sellSlippage: [],
    flags: [reason],
    baselineQualityFlags: [...new Set(baselineQualityFlags)],
    policyVersion
  };
}
