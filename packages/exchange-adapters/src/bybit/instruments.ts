import type { ProductType } from "@vie-mavi/domain";
import type { InstrumentMetadataCandidate } from "../metadata/types.js";
import { InstrumentMetadataError } from "../metadata/instrument-metadata-error.js";
import {
  metadataArray,
  metadataDecimal,
  metadataRecord,
  metadataString,
  requestedSymbolMatches,
  toCandidate
} from "../metadata/parser-utils.js";

export type BybitInstrumentCategory = "spot" | "linear";

/**
 * Parse one Bybit V5 instrument response requested by symbol:
 * GET /v5/market/instruments-info?category={spot|linear}&symbol={symbol}
 */
export function parseBybitInstrument(
  payload: unknown,
  category: BybitInstrumentCategory,
  requestedSymbol: string
): InstrumentMetadataCandidate {
  const envelope = metadataRecord("bybit", payload, "response");
  if (envelope.retCode !== 0) {
    const code = typeof envelope.retCode === "number" ? String(envelope.retCode) : "unknown";
    const message = typeof envelope.retMsg === "string" ? envelope.retMsg : "No error message.";
    throw new InstrumentMetadataError("bybit", "retCode", "API returned " + code + ": " + message);
  }

  const result = metadataRecord("bybit", envelope.result, "result");
  if (result.category !== category) {
    throw new InstrumentMetadataError(
      "bybit",
      "result.category",
      "Expected " + category + "; received " + String(result.category) + "."
    );
  }

  const rows = metadataArray("bybit", result.list, "result.list")
    .map((raw, index) => metadataRecord("bybit", raw, "result.list[" + index + "]"));
  const matches = rows.filter(row => row.symbol === requestedSymbol);

  if (matches.length !== 1) {
    throw new InstrumentMetadataError(
      "bybit",
      "result.list.symbol",
      "Expected exactly one entry for " + requestedSymbol + "; found " + matches.length + "."
    );
  }

  const row = matches[0];
  if (row === undefined) {
    throw new InstrumentMetadataError("bybit", "result.list", "Requested instrument entry is missing.");
  }

  requestedSymbolMatches(
    "bybit",
    metadataString("bybit", row.symbol, "symbol"),
    requestedSymbol
  );

  const baseAsset = metadataString("bybit", row.baseCoin, "baseCoin");
  const quoteAsset = metadataString("bybit", row.quoteCoin, "quoteCoin");
  const exchangeStatus = metadataString("bybit", row.status, "status");

  let productType: ProductType;
  let settlementAsset: string | null;
  let contractType: string | null;

  if (category === "spot") {
    productType = "spot";
    settlementAsset = null;
    contractType = null;
  } else {
    productType = "linear_perpetual";
    settlementAsset = metadataString("bybit", row.settleCoin, "settleCoin");
    contractType = metadataString("bybit", row.contractType, "contractType");
    if (contractType !== "LinearPerpetual") {
      throw new InstrumentMetadataError(
        "bybit",
        "contractType",
        "VIE linear-perpetual mapping accepts LinearPerpetual only; received " + contractType + "."
      );
    }
  }

  const priceFilter = metadataRecord("bybit", row.priceFilter, "priceFilter");
  const lotSizeFilter = metadataRecord("bybit", row.lotSizeFilter, "lotSizeFilter");
  const maxOrderQty = lotSizeFilter.maxOrderQty === undefined
    ? null
    : metadataDecimal("bybit", lotSizeFilter.maxOrderQty, "lotSizeFilter.maxOrderQty", true);

  return toCandidate({
    venue: "bybit",
    productType,
    venueInstrumentId: requestedSymbol,
    baseAsset,
    quoteAsset,
    settlementAsset,
    exchangeStatus,
    isTrading: exchangeStatus === "Trading",
    contractType,
    priceTickSize: metadataDecimal("bybit", priceFilter.tickSize, "priceFilter.tickSize", false),
    quantityStep: metadataDecimal("bybit", lotSizeFilter.qtyStep, "lotSizeFilter.qtyStep", false),
    minSourceQuantity: metadataDecimal("bybit", lotSizeFilter.minOrderQty, "lotSizeFilter.minOrderQty", true),
    maxSourceQuantity: maxOrderQty,
    quantityUnitAssessment: "cross_check_required",
    quantityUnitEvidence: "Bybit publicTrade.v is documented as trade size; verify its unit against same-product closed-kline volume and turnover before approving the mapping."
  });
}
