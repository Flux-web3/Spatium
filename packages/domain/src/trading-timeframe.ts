import type { CandleTimeframe } from "./candle.js";

/**
 * SPATIUM intraday trade contract.
 *
 * Five-minute candles are the smallest permitted trading input and the
 * canonical raw collection interval. Fifteen minutes is the default signal
 * decision cadence. Five minutes remains the execution/confirmation cadence.
 * One-minute candles may exist in legacy archives, but cannot enter new trade
 * analysis, evaluation, signal issuance or replay.
 */
export const TRADE_TIMEFRAME_POLICY_VERSION = "spatium-intraday-trade-timeframes-v2";
export const TRADE_BASE_TIMEFRAME = "5m" as const;
export const PRIMARY_DECISION_TIMEFRAME = "15m" as const;
export const EXECUTION_TIMEFRAME = "5m" as const;

export const TRADE_TIMEFRAMES = Object.freeze([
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

/** Parse an interval for a trade decision; rejects 1m, 4h, daily and all others. */
export function assertTradeTimeframe(value: unknown): TradeTimeframe {
  if (!isTradeTimeframe(value)) {
    throw new RangeError(
      "Trade timeframe must be one of: " + TRADE_TIMEFRAMES.join(", ") +
      ". The minimum is 5m and the maximum is 1h."
    );
  }
  return value;
}
