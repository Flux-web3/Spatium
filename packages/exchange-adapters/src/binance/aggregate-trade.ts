import {
  asNonNegativeDecimal,
  asPositiveDecimal,
  asRecord,
  asSafeInteger,
  asString,
  assertIdentity,
  buildObservation,
  normaliseSourceQuantity
} from "../parser-utils.js";
import { subtractNonNegativeDecimalStrings } from "@vie-mavi/domain";
import type {
  RpiClassification,
  TradeObservation,
  VenueInstrumentIdentity
} from "@vie-mavi/domain";
import { TradePayloadError } from "../trade-payload-error.js";

export interface BinanceAggregateTradeParseContext {
  readonly identity: VenueInstrumentIdentity;
  readonly receivedAtMs: number;
}

function parseRpiBreakdown(
  record: Record<string, unknown>,
  identity: VenueInstrumentIdentity,
  price: TradeObservation["price"],
  totalQuantity: TradeObservation["sourceQuantity"]
): RpiClassification {
  if (record.nq === undefined) {
    return { status: "not_reported", reason: "field_unavailable" };
  }

  if (identity.productType !== "linear_perpetual") {
    throw new TradePayloadError("binance", "nq", "The nq aggregate quantity field is expected only on USDⓈ-M futures.");
  }

  const quantityExcludingRpi = asNonNegativeDecimal("binance", record.nq, "nq");
  let rpiSourceQuantity: TradeObservation["sourceQuantity"];

  try {
    rpiSourceQuantity = subtractNonNegativeDecimalStrings(totalQuantity, quantityExcludingRpi);
  } catch (error) {
    throw new TradePayloadError(
      "binance",
      "nq",
      error instanceof Error ? error.message : "nq cannot exceed total aggregate quantity."
    );
  }

  const nonRpi = normaliseSourceQuantity(identity, price, quantityExcludingRpi);
  const rpi = normaliseSourceQuantity(identity, price, rpiSourceQuantity);

  return {
    status: "aggregate_quantity_breakdown",
    sourceField: "nq",
    sourceQuantityExcludingRpi: quantityExcludingRpi,
    rpiSourceQuantity,
    baseQuantityExcludingRpi: nonRpi.baseQuantity,
    rpiBaseQuantity: rpi.baseQuantity,
    quoteTurnoverExcludingRpi: nonRpi.quoteTurnover,
    rpiQuoteTurnover: rpi.quoteTurnover
  };
}

export const BINANCE_AGGTRADE_WS_ADAPTER_VERSION = "binance-aggtrade-v2";
export const BINANCE_AGGTRADE_REST_ADAPTER_VERSION = "binance-aggtrade-rest-v1";

function parseAggregateTradeFields(
  record: Record<string, unknown>,
  identity: VenueInstrumentIdentity,
  receivedAtMs: number,
  exchangeEventTimeMs: number | null,
  adapterVersion: string
): TradeObservation {
  const aggregateTradeId = asSafeInteger("binance", record.a, "a");
  const eventTimeMs = asSafeInteger("binance", record.T, "T");
  const price = asPositiveDecimal("binance", record.p, "p");
  const quantity = asPositiveDecimal("binance", record.q, "q");

  if (typeof record.m !== "boolean") {
    throw new TradePayloadError("binance", "m", "Expected buyer-is-maker boolean.");
  }

  const firstTradeId = asSafeInteger("binance", record.f, "f");
  const lastTradeId = asSafeInteger("binance", record.l, "l");
  if (firstTradeId > lastTradeId) {
    throw new TradePayloadError("binance", "f/l", "First trade ID cannot exceed last trade ID.");
  }

  const rpiClassification = parseRpiBreakdown(record, identity, price, quantity);

  return buildObservation({
    identity,
    sourceEventId: String(aggregateTradeId),
    eventTimeMs,
    exchangeEventTimeMs,
    receivedAtMs,
    sourceQuantity: quantity,
    price,
    aggressor: {
      status: "known",
      side: record.m ? "seller" : "buyer",
      source: "reconstructed_from_buyer_is_maker"
    },
    rpiClassification,
    isBlockTrade: null,
    sourceSequence: null,
    adapterVersion
  });
}

/**
 * Binance "m" is buyer-is-maker: true means seller aggression.
 * USDⓈ-M "q" includes RPI quantity; "nq" excludes it. Spot does not
 * document "nq". A missing "nq" is not interpreted as zero RPI activity.
 */
export function parseBinanceAggregateTrade(
  payload: unknown,
  context: BinanceAggregateTradeParseContext
): TradeObservation {
  const record = asRecord("binance", payload);
  if (record.e !== "aggTrade") {
    throw new TradePayloadError("binance", "e", "Expected aggTrade event.");
  }

  const symbol = asString("binance", record.s, "s");
  assertIdentity("binance", context.identity, symbol);

  if (record.st !== undefined) {
    const symbolType = asSafeInteger("binance", record.st, "st");
    if (context.identity.productType !== "linear_perpetual" || symbolType !== 1) {
      throw new TradePayloadError(
        "binance",
        "st",
        "This adapter accepts Spot or USDⓈ-M only; coin-margined symbol type 2 is excluded."
      );
    }
  }

  const exchangeEventTimeMs = asSafeInteger("binance", record.E, "E");
  return parseAggregateTradeFields(
    record,
    context.identity,
    context.receivedAtMs,
    exchangeEventTimeMs,
    BINANCE_AGGTRADE_WS_ADAPTER_VERSION
  );
}

/**
 * Parse GET /api/v3/aggTrades (Spot) or GET /fapi/v1/aggTrades (USDⓈ-M).
 * REST rows carry no symbol or event time, so the caller's requested symbol
 * must equal the mapping, and exchangeEventTimeMs is null. Rows must be in
 * strictly increasing aggregate-trade ID order.
 */
export function parseBinanceRestAggregateTrades(
  payload: unknown,
  context: BinanceAggregateTradeParseContext & { readonly requestedSymbol: string }
): readonly TradeObservation[] {
  assertIdentity("binance", context.identity, context.requestedSymbol);
  if (!Array.isArray(payload)) {
    throw new TradePayloadError("binance", "aggTrades", "Expected a JSON array of aggregate trades.");
  }
  let previousId = -1;
  return payload.map((row, index) => {
    const record = asRecord("binance", row, "aggTrades[" + index + "]");
    const observation = parseAggregateTradeFields(
      record,
      context.identity,
      context.receivedAtMs,
      null,
      BINANCE_AGGTRADE_REST_ADAPTER_VERSION
    );
    const id = Number(observation.sourceEventId);
    if (id <= previousId) {
      throw new TradePayloadError("binance", "aggTrades[" + index + "].a", "Aggregate trade IDs must be strictly increasing.");
    }
    previousId = id;
    return observation;
  });
}
