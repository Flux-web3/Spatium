import type { InstrumentMetadataCandidate } from "../metadata/types.js";
import { InstrumentMetadataError } from "../metadata/instrument-metadata-error.js";
import {
  findExactlyOne,
  metadataArray,
  metadataDecimal,
  metadataRecord,
  metadataString,
  requestedSymbolMatches,
  toCandidate,
  type MetadataRecord
} from "../metadata/parser-utils.js";

function parseBinanceFilters(
  rawFilters: unknown,
  requestedSymbol: string,
  venue: "binance"
): {
  priceTickSize: ReturnType<typeof metadataDecimal>;
  quantityStep: ReturnType<typeof metadataDecimal>;
  minSourceQuantity: ReturnType<typeof metadataDecimal>;
  maxSourceQuantity: ReturnType<typeof metadataDecimal> | null;
} {
  const filters = metadataArray(venue, rawFilters, requestedSymbol + ".filters")
    .map((raw, index) => metadataRecord(venue, raw, requestedSymbol + ".filters[" + index + "]"));

  const priceFilter = findExactlyOne(
    venue,
    filters,
    filter => filter.filterType === "PRICE_FILTER",
    requestedSymbol + ".PRICE_FILTER"
  );
  const lotSizeFilter = findExactlyOne(
    venue,
    filters,
    filter => filter.filterType === "LOT_SIZE",
    requestedSymbol + ".LOT_SIZE"
  );

  return {
    priceTickSize: metadataDecimal(venue, priceFilter.tickSize, "PRICE_FILTER.tickSize", false),
    quantityStep: metadataDecimal(venue, lotSizeFilter.stepSize, "LOT_SIZE.stepSize", false),
    minSourceQuantity: metadataDecimal(venue, lotSizeFilter.minQty, "LOT_SIZE.minQty", true),
    maxSourceQuantity: metadataDecimal(venue, lotSizeFilter.maxQty, "LOT_SIZE.maxQty", true)
  };
}

function selectBinanceSymbol(
  payload: unknown,
  requestedSymbol: string,
  venue: "binance"
): MetadataRecord {
  const envelope = metadataRecord(venue, payload, "response");
  const symbols = metadataArray(venue, envelope.symbols, "symbols")
    .map((raw, index) => metadataRecord(venue, raw, "symbols[" + index + "]"));
  const symbol = findExactlyOne(
    venue,
    symbols,
    row => row.symbol === requestedSymbol,
    "symbols." + requestedSymbol
  );
  requestedSymbolMatches(
    venue,
    metadataString(venue, symbol.symbol, "symbol"),
    requestedSymbol
  );
  return symbol;
}

/** Parse one requested Binance Spot symbol from GET /api/v3/exchangeInfo. */
export function parseBinanceSpotInstrument(
  payload: unknown,
  requestedSymbol: string
): InstrumentMetadataCandidate {
  const symbol = selectBinanceSymbol(payload, requestedSymbol, "binance");
  const baseAsset = metadataString("binance", symbol.baseAsset, "baseAsset");
  const quoteAsset = metadataString("binance", symbol.quoteAsset, "quoteAsset");
  const exchangeStatus = metadataString("binance", symbol.status, "status");
  const filters = parseBinanceFilters(symbol.filters, requestedSymbol, "binance");

  return toCandidate({
    venue: "binance",
    productType: "spot",
    venueInstrumentId: requestedSymbol,
    baseAsset,
    quoteAsset,
    settlementAsset: null,
    exchangeStatus,
    isTrading: exchangeStatus === "TRADING",
    contractType: null,
    ...filters,
    quantityUnitAssessment: "documented_base_asset",
    quantityUnitEvidence: "Binance Spot glossary defines trade quantity as an amount of the base asset."
  });
}

/** Parse one Binance USDⓈ-M perpetual symbol from GET /fapi/v1/exchangeInfo. */
export function parseBinanceUsdMPerpetualInstrument(
  payload: unknown,
  requestedSymbol: string
): InstrumentMetadataCandidate {
  const symbol = selectBinanceSymbol(payload, requestedSymbol, "binance");
  const baseAsset = metadataString("binance", symbol.baseAsset, "baseAsset");
  const quoteAsset = metadataString("binance", symbol.quoteAsset, "quoteAsset");
  const settlementAsset = metadataString("binance", symbol.marginAsset, "marginAsset");
  const exchangeStatus = metadataString("binance", symbol.status, "status");
  const contractType = metadataString("binance", symbol.contractType, "contractType");

  if (contractType !== "PERPETUAL") {
    throw new InstrumentMetadataError(
      "binance",
      "contractType",
      "VIE linear-perpetual mapping accepts PERPETUAL only; received " + contractType + "."
    );
  }

  const filters = parseBinanceFilters(symbol.filters, requestedSymbol, "binance");

  return toCandidate({
    venue: "binance",
    productType: "linear_perpetual",
    venueInstrumentId: requestedSymbol,
    baseAsset,
    quoteAsset,
    settlementAsset,
    exchangeStatus,
    isTrading: exchangeStatus === "TRADING",
    contractType,
    ...filters,
    quantityUnitAssessment: "cross_check_required",
    quantityUnitEvidence: "Futures LOT_SIZE defines quantity precision/step, but VIE requires trade-to-kline unit reconciliation before approving this mapping."
  });
}
