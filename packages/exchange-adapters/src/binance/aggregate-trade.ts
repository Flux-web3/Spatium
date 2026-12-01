import type { TradeObservation, VenueInstrumentIdentity } from "@vie-mavi/domain";
import {
  asRecord, asSafeInteger, asString, asPositiveDecimal,
  assertIdentity, buildObservation
} from "../parser-utils.js";
import { TradePayloadError } from "../trade-payload-error.js";

export interface BinanceAggregateTradeParseContext {
  readonly identity: VenueInstrumentIdentity;
  readonly receivedAtMs: number;
}

/**
 * Binance "m" is buyer-is-maker. true means the buyer was maker and the
 * seller was taker/aggressor. Quantity conversion follows the approved
 * instrument mapping rather than an assumption based on the symbol.
 */
export function parseBinanceAggregateTrade(
  payload: unknown,
  context: BinanceAggregateTradeParseContext
): TradeObservation {
  const record = asRecord("binance", payload);
  if (record.e !== "aggTrade") throw new TradePayloadError("binance", "e", "Expected aggTrade event.");

  const symbol = asString("binance", record.s, "s");
  assertIdentity("binance", context.identity, symbol);

  const aggregateTradeId = asSafeInteger("binance", record.a, "a");
  const eventTimeMs = asSafeInteger("binance", record.T, "T");
  const exchangeEventTimeMs = asSafeInteger("binance", record.E, "E");
  const price = asPositiveDecimal("binance", record.p, "p");
  const quantity = asPositiveDecimal("binance", record.q, "q");

  if (typeof record.m !== "boolean") throw new TradePayloadError("binance", "m", "Expected buyer-is-maker boolean.");

  const firstTradeId = asSafeInteger("binance", record.f, "f");
  const lastTradeId = asSafeInteger("binance", record.l, "l");
  if (firstTradeId > lastTradeId) throw new TradePayloadError("binance", "f/l", "First trade ID cannot exceed last trade ID.");

  return buildObservation({
    identity: context.identity,
    sourceEventId: String(aggregateTradeId),
    eventTimeMs,
    exchangeEventTimeMs,
    receivedAtMs: context.receivedAtMs,
    sourceQuantity: quantity,
    price,
    aggressor: {
      status: "known",
      side: record.m ? "seller" : "buyer",
      source: "reconstructed_from_buyer_is_maker"
    },
    sourceSequence: null,
    adapterVersion: "binance-aggtrade-v1"
  });
}
