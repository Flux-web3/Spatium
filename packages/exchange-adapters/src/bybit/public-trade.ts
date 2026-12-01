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
      adapterVersion: "bybit-v5-publictrade-v2"
    });
  });
}
