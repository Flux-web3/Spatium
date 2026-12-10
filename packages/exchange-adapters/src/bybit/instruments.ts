import type { ProductType } from "@vie-mavi/domain";
import type { InstrumentMetadataCandidate } from "../metadata/types.js";
import { InstrumentMetadataError } from "../metadata/instrument-metadata-error.js";
import {
  metadataArray,
  metadataDecimal,
  metadataOptionalDecimal,
  metadataOptionalSafeInteger,
  metadataRecord,
  metadataString,
  requestedSymbolMatches,
  toCandidate
} from "../metadata/parser-utils.js";

export type BybitInstrumentCategory = "spot" | "linear";

/**
 * Parse one Bybit V5 instrument response requested by symbol:
 * GET /v5/market/instruments-info?category={spot|linear}&symbol={symbol}
 *
 * Spot and linear have different lot-size schemas. Spot exposes base/quote
 * precision and amount-based minimums; linear exposes quantity steps/limits.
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
  requestedSymbolMatches("bybit", metadataString("bybit", row.symbol, "symbol"), requestedSymbol);

  const baseAsset = metadataString("bybit", row.baseCoin, "baseCoin");
  const quoteAsset = metadataString("bybit", row.quoteCoin, "quoteCoin");
  const exchangeStatus = metadataString("bybit", row.status, "status");
  const launchTimeMs = metadataOptionalSafeInteger("bybit", row, "launchTime", "launchTime");
  const fundingIntervalMinutes = category === "linear"
    ? metadataOptionalSafeInteger("bybit", row, "fundingInterval", "fundingInterval")
    : null;
  if (fundingIntervalMinutes !== null && fundingIntervalMinutes <= 0) {
    throw new InstrumentMetadataError("bybit", "fundingInterval", "Funding interval must be a positive number of minutes.");
  }
  const priceFilter = metadataRecord("bybit", row.priceFilter, "priceFilter");
  const lotSizeFilter = metadataRecord("bybit", row.lotSizeFilter, "lotSizeFilter");
  const priceTickSize = metadataDecimal("bybit", priceFilter.tickSize, "priceFilter.tickSize", false);

  let productType: ProductType;
  let settlementAsset: string | null;
  let contractType: string | null;
  let quantityStep: InstrumentMetadataCandidate["quantityStep"];
  let minSourceQuantity: InstrumentMetadataCandidate["minSourceQuantity"];
  let maxSourceQuantity: InstrumentMetadataCandidate["maxSourceQuantity"];
  let maxMarketSourceQuantity: InstrumentMetadataCandidate["maxMarketSourceQuantity"];
  let minQuoteOrderAmount: InstrumentMetadataCandidate["minQuoteOrderAmount"];
  let basePrecision: InstrumentMetadataCandidate["basePrecision"];
  let quotePrecision: InstrumentMetadataCandidate["quotePrecision"];
  let quantityUnitEvidence: string;

  if (category === "spot") {
    productType = "spot";
    settlementAsset = null;
    contractType = null;

    // Bybit Spot minOrderQty/maxOrderQty are deprecated. Do not treat these
    // as current quantity constraints or invent a qtyStep from precision.
    quantityStep = null;
    minSourceQuantity = null;
    maxSourceQuantity = metadataOptionalDecimal(
      "bybit",
      lotSizeFilter,
      "maxLimitOrderQty",
      "lotSizeFilter.maxLimitOrderQty"
    );
    maxMarketSourceQuantity = metadataOptionalDecimal(
      "bybit",
      lotSizeFilter,
      "maxMarketOrderQty",
      "lotSizeFilter.maxMarketOrderQty"
    );
    minQuoteOrderAmount = metadataDecimal(
      "bybit",
      lotSizeFilter.minOrderAmt,
      "lotSizeFilter.minOrderAmt",
      false
    );
    basePrecision = metadataDecimal(
      "bybit",
      lotSizeFilter.basePrecision,
      "lotSizeFilter.basePrecision",
      false
    );
    quotePrecision = metadataDecimal(
      "bybit",
      lotSizeFilter.quotePrecision,
      "lotSizeFilter.quotePrecision",
      false
    );
    quantityUnitEvidence = "Bybit Spot exposes basePrecision/quotePrecision and amount-based limits. VIE does not infer a discrete quantity step from precision; trade quantity unit remains pending trade-to-kline reconciliation.";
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

    quantityStep = metadataDecimal("bybit", lotSizeFilter.qtyStep, "lotSizeFilter.qtyStep", false);
    minSourceQuantity = metadataDecimal("bybit", lotSizeFilter.minOrderQty, "lotSizeFilter.minOrderQty", true);
    maxSourceQuantity = metadataOptionalDecimal("bybit", lotSizeFilter, "maxOrderQty", "lotSizeFilter.maxOrderQty");
    maxMarketSourceQuantity = metadataOptionalDecimal("bybit", lotSizeFilter, "maxMktOrderQty", "lotSizeFilter.maxMktOrderQty");
    minQuoteOrderAmount = metadataOptionalDecimal("bybit", lotSizeFilter, "minNotionalValue", "lotSizeFilter.minNotionalValue");
    basePrecision = null;
    quotePrecision = null;
    quantityUnitEvidence = "Bybit linear publicTrade.v is documented as trade size; verify its unit against same-product closed-kline volume/turnover before approving the mapping.";
  }

  return toCandidate({
    venue: "bybit",
    productType,
    venueInstrumentId: requestedSymbol,
    baseAsset,
    quoteAsset,
    settlementAsset,
    exchangeStatus,
    launchTimeMs,
    fundingIntervalMinutes,
    isTrading: exchangeStatus === "Trading",
    contractType,
    priceTickSize,
    quantityStep,
    minSourceQuantity,
    maxSourceQuantity,
    maxMarketSourceQuantity,
    minQuoteOrderAmount,
    basePrecision,
    quotePrecision,
    quantityUnitAssessment: "cross_check_required",
    quantityUnitEvidence
  });
}
