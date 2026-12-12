import type { CandleTimeframe } from "./candle.js";

/**
 * Owner-approved SPATIUM trade timeframe boundary.
 *
 * Historical/legacy CandleTimeframe values remain representable so old
 * records can be read and audited. They are not eligible for new trade
 * analysis, evaluation or execution decisions.
 */
export const TRADE_TIMEFRAME_POLICY_VERSION = "spatium-intraday-trade-timeframes-v1";

export const TRADE_TIMEFRAMES = Object.freeze([
  "1m",
  "5m",
  "10m",
  "15m",
  "30m",
  "45m",
  "1h"
] as const satisfies readonly CandleTimeframe[]);

export type TradeTimeframe = (typeof TRADE_TIMEFRAMES)[number];

export const MAX_TRADE_TIMEFRAME: TradeTimeframe = "1h";

export function isTradeTimeframe(value: unknown): value is TradeTimeframe {
  return typeof value === "string" && (TRADE_TIMEFRAMES as readonly string[]).includes(value);
}

/** Parse a timeframe for a trade decision; rejects 4h, daily and all other values. */
export function assertTradeTimeframe(value: unknown): TradeTimeframe {
  if (!isTradeTimeframe(value)) {
    throw new RangeError(
      "Trade timeframe must be one of: " + TRADE_TIMEFRAMES.join(", ") + ". Higher and unsupported timeframes are prohibited."
    );
  }
  return value;
}
