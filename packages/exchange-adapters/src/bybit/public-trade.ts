import type { TradeObservation, VenueInstrumentIdentity } from "@vie-mavi/domain";
import {
  asRecord, asSafeInteger, asString, asPositiveDecimal,
  assertIdentity, buildObservation
} from "../parser-utils.js";
import { TradePayloadError } from "../trade-payload-error.js";

export interface BybitPublicTradeParseContext {
  readonly identity: VenueInstrumentIdentity;
  readonly receivedAtMs: number;
}

/**
 * A Bybit message can contain multiple trades. Emit each data[] item.
 * S is the exchange-reported taker side. seq is metadata, not a trade ID:
 * multiple messages may share the same seq value.
 */
export function parseBybitPublicTrade(
  payload: unknown,
  context: BybitPublicTradeParseContext
): readonly TradeObservation[] {
  const envelope = asRecord("bybit", payload);
  if (typeof envelope.topic !== "string" || !envelope.topic.startsWith("publicTrade.")) {
    throw new TradePayloadError("bybit", "topic", "Expected publicTrade.{symbol} topic.");
  }
  if (envelope.type !== "snapshot") throw new TradePayloadError("bybit", "type", "Expected snapshot trade message.");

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
      sourceSequence: String(sequence),
      adapterVersion: "bybit-v5-publictrade-v1"
    });
  });
}
