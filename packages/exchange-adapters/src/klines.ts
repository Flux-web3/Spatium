import type { NonNegativeDecimalString } from "@vie-mavi/domain";
import { asNonNegativeDecimal, asRecord, asSafeInteger } from "./parser-utils.js";
import { TradePayloadError } from "./trade-payload-error.js";

/**
 * Exchange one-minute kline used only as reconciliation evidence for the
 * quantity-unit approval gate. It is never stored as a VIE aggregate.
 */
export interface ExchangeKline {
  readonly openTimeMs: number;
  readonly baseVolume: NonNegativeDecimalString;
  readonly quoteTurnover: NonNegativeDecimalString;
  readonly tradeCount: number | null;
}

function integerText(source: "binance" | "bybit", value: unknown, field: string): number {
  if (typeof value === "number") return asSafeInteger(source, value, field);
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)$/u.test(value)) {
    throw new TradePayloadError(source, field, "Expected a non-negative integer.");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new TradePayloadError(source, field, "Integer exceeds the safe range.");
  return parsed;
}

/**
 * Binance Spot GET /api/v3/klines and USDⓈ-M GET /fapi/v1/klines rows:
 * [openTime, open, high, low, close, volume, closeTime, quoteAssetVolume, trades, ...].
 */
export function parseBinanceKlines(payload: unknown): readonly ExchangeKline[] {
  if (!Array.isArray(payload)) throw new TradePayloadError("binance", "klines", "Expected an array.");
  return payload.map((row, index) => {
    if (!Array.isArray(row) || row.length < 9) {
      throw new TradePayloadError("binance", "klines[" + index + "]", "Expected a kline array with at least 9 fields.");
    }
    return {
      openTimeMs: integerText("binance", row[0], "klines[" + index + "][0]"),
      baseVolume: asNonNegativeDecimal("binance", row[5], "klines[" + index + "][5]"),
      quoteTurnover: asNonNegativeDecimal("binance", row[7], "klines[" + index + "][7]"),
      tradeCount: integerText("binance", row[8], "klines[" + index + "][8]")
    };
  });
}

/**
 * Bybit GET /v5/market/kline: result.list rows
 * [startTime, open, high, low, close, volume, turnover] (newest first).
 */
export function parseBybitKlines(
  payload: unknown,
  category: "spot" | "linear",
  symbol: string
): readonly ExchangeKline[] {
  const envelope = asRecord("bybit", payload);
  if (envelope.retCode !== 0) throw new TradePayloadError("bybit", "retCode", "Kline request failed.");
  const result = asRecord("bybit", envelope.result, "result");
  if (result.category !== category || result.symbol !== symbol) {
    throw new TradePayloadError("bybit", "result", "Kline category/symbol mismatch.");
  }
  if (!Array.isArray(result.list)) throw new TradePayloadError("bybit", "result.list", "Expected an array.");
  return result.list.map((row, index) => {
    if (!Array.isArray(row) || row.length < 7) {
      throw new TradePayloadError("bybit", "result.list[" + index + "]", "Expected a kline array with 7 fields.");
    }
    return {
      openTimeMs: integerText("bybit", row[0], "result.list[" + index + "][0]"),
      baseVolume: asNonNegativeDecimal("bybit", row[5], "result.list[" + index + "][5]"),
      quoteTurnover: asNonNegativeDecimal("bybit", row[6], "result.list[" + index + "][6]"),
      tradeCount: null
    };
  });
}
