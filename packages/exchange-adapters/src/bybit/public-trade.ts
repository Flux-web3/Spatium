import type {
  RpiClassification,
  TradeObservation,
  VenueInstrumentIdentity
} from "@vie-mavi/domain";
import {
  asOptionalBoolean,
  asPositiveDecimal,
  asRecord,
  asSafeInteger,
  asString,
  assertIdentity,
  buildObservation
} from "../parser-utils.js";
import { TradePayloadError } from "../trade-payload-error.js";

export const BYBIT_PUBLIC_TRADE_WS_ADAPTER_VERSION = "bybit-v5-publictrade-v2";
export const BYBIT_RECENT_TRADE_REST_ADAPTER_VERSION = "bybit-v5-recenttrade-rest-v1";

export interface BybitPublicTradeParseContext {
  readonly identity: VenueInstrumentIdentity;
  readonly receivedAtMs: number;
}

/**
 * A Bybit message can contain multiple trades. S is the exchange-reported
 * taker side, RPI is an optional per-trade retail-price-improvement flag,
 * and BT is an optional block-trade flag. Missing optional flags remain null.
 */
export function parseBybitPublicTrade(
  payload: unknown,
  context: BybitPublicTradeParseContext
): readonly TradeObservation[] {
  const envelope = asRecord("bybit", payload);
  if (typeof envelope.topic !== "string" || !envelope.topic.startsWith("publicTrade.")) {
    throw new TradePayloadError("bybit", "topic", "Expected publicTrade.{symbol} topic.");
  }
  if (envelope.type !== "snapshot") {
    throw new TradePayloadError("bybit", "type", "Expected snapshot trade message.");
  }

  const topicSymbol = envelope.topic.slice("publicTrade.".length);
  assertIdentity("bybit", context.identity, topicSymbol);
  const messageTimeMs = asSafeInteger("bybit", envelope.ts, "ts");

  if (!Array.isArray(envelope.data) || envelope.data.length === 0) {
    throw new TradePayloadError("bybit", "data", "Expected a non-empty trade array.");
  }
  if (envelope.data.length > 1024) {
    throw new TradePayloadError("bybit", "data", "Trade batch exceeds the documented maximum of 1024 items.");
  }

  return envelope.data.map((rawTrade, index) => {
    const prefix = "data[" + index + "]";
    const trade = asRecord("bybit", rawTrade, prefix);
    const symbol = asString("bybit", trade.s, prefix + ".s");
    if (symbol !== topicSymbol) {
      throw new TradePayloadError("bybit", prefix + ".s", "Trade symbol does not match topic symbol.");
    }

    const tradeTimeMs = asSafeInteger("bybit", trade.T, prefix + ".T");
    const tradeId = asString("bybit", trade.i, prefix + ".i");
    const price = asPositiveDecimal("bybit", trade.p, prefix + ".p");
    const quantity = asPositiveDecimal("bybit", trade.v, prefix + ".v");
    if (trade.S !== "Buy" && trade.S !== "Sell") {
      throw new TradePayloadError("bybit", prefix + ".S", "Expected Buy or Sell taker side.");
    }
    const sequence = asSafeInteger("bybit", trade.seq, prefix + ".seq");
    const rpi = asOptionalBoolean("bybit", trade, "RPI");
    const blockTrade = asOptionalBoolean("bybit", trade, "BT");

    const rpiClassification: RpiClassification = rpi === null
      ? { status: "not_reported", reason: "field_unavailable" }
      : { status: "per_trade_flag", isRpi: rpi };

    return buildObservation({
      identity: context.identity,
      sourceEventId: tradeId,
      eventTimeMs: tradeTimeMs,
      exchangeEventTimeMs: messageTimeMs,
      receivedAtMs: context.receivedAtMs,
      sourceQuantity: quantity,
      price,
      aggressor: {
        status: "known",
        side: trade.S === "Buy" ? "buyer" : "seller",
        source: "exchange_reported"
      },
      rpiClassification,
      isBlockTrade: blockTrade,
      sourceSequence: String(sequence),
      adapterVersion: BYBIT_PUBLIC_TRADE_WS_ADAPTER_VERSION
    });
  });
}

function optionalBooleanField(record: Record<string, unknown>, key: string, field: string): boolean | null {
  const value = record[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") {
    throw new TradePayloadError("bybit", field, "Expected a boolean when the field is present.");
  }
  return value;
}

function decimalIntegerText(value: unknown, field: string): number {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)$/u.test(value)) {
    throw new TradePayloadError("bybit", field, "Expected a non-negative integer string.");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new TradePayloadError("bybit", field, "Integer exceeds the safe range.");
  }
  return parsed;
}

/**
 * Parse GET /v5/market/recent-trade?category={spot|linear}&symbol=...
 *
 * This endpoint returns only the most recent trades (Spot max 60, linear max
 * 1000) and has no cursor or time range, so it can fill a gap only when the
 * oldest returned trade predates the gap. isRPITrade / seq are optional; an
 * absent RPI flag remains unclassified, never false.
 */
export function parseBybitRecentTrades(
  payload: unknown,
  category: "spot" | "linear",
  context: BybitPublicTradeParseContext
): readonly TradeObservation[] {
  const envelope = asRecord("bybit", payload);
  if (envelope.retCode !== 0) {
    const code = typeof envelope.retCode === "number" ? String(envelope.retCode) : "unknown";
    throw new TradePayloadError("bybit", "retCode", "API returned " + code + ".");
  }
  const result = asRecord("bybit", envelope.result, "result");
  if (result.category !== category) {
    throw new TradePayloadError("bybit", "result.category", "Expected " + category + ".");
  }
  if (!Array.isArray(result.list)) {
    throw new TradePayloadError("bybit", "result.list", "Expected a trade array.");
  }

  return result.list.map((raw, index) => {
    const prefix = "result.list[" + index + "]";
    const row = asRecord("bybit", raw, prefix);
    const symbol = asString("bybit", row.symbol, prefix + ".symbol");
    assertIdentity("bybit", context.identity, symbol);
    const tradeId = asString("bybit", row.execId, prefix + ".execId");
    const price = asPositiveDecimal("bybit", row.price, prefix + ".price");
    const quantity = asPositiveDecimal("bybit", row.size, prefix + ".size");
    const tradeTimeMs = decimalIntegerText(row.time, prefix + ".time");
    if (row.side !== "Buy" && row.side !== "Sell") {
      throw new TradePayloadError("bybit", prefix + ".side", "Expected Buy or Sell taker side.");
    }
    const rpi = optionalBooleanField(row, "isRPITrade", prefix + ".isRPITrade");
    const blockTrade = optionalBooleanField(row, "isBlockTrade", prefix + ".isBlockTrade");
    const sequence = row.seq === undefined || row.seq === null || row.seq === ""
      ? null
      : String(decimalIntegerText(row.seq, prefix + ".seq"));

    const rpiClassification: RpiClassification = rpi === null
      ? { status: "not_reported", reason: "field_unavailable" }
      : { status: "per_trade_flag", isRpi: rpi };

    return buildObservation({
      identity: context.identity,
      sourceEventId: tradeId,
      eventTimeMs: tradeTimeMs,
      exchangeEventTimeMs: null,
      receivedAtMs: context.receivedAtMs,
      sourceQuantity: quantity,
      price,
      aggressor: {
        status: "known",
        side: row.side === "Buy" ? "buyer" : "seller",
        source: "exchange_reported"
      },
      rpiClassification,
      isBlockTrade: blockTrade,
      sourceSequence: sequence,
      adapterVersion: BYBIT_RECENT_TRADE_REST_ADAPTER_VERSION
    });
  });
}
