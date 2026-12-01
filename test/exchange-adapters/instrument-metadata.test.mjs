import assert from "node:assert/strict";
import test from "node:test";

import {
  approveInstrumentMapping,
  InstrumentMetadataError,
  parseBinanceSpotInstrument,
  parseBinanceUsdMPerpetualInstrument,
  parseBybitInstrument
} from "../../packages/exchange-adapters/dist/index.js";

function binanceFilters() {
  return [
    { filterType: "PRICE_FILTER", minPrice: "0.01", maxPrice: "1000000", tickSize: "0.01" },
    { filterType: "LOT_SIZE", minQty: "0.00001", maxQty: "9000", stepSize: "0.00001" }
  ];
}

function bybitFilters() {
  return {
    priceFilter: { minPrice: "0.01", maxPrice: "1000000", tickSize: "0.1" },
    lotSizeFilter: { minOrderQty: "0.001", maxOrderQty: "100", qtyStep: "0.001" }
  };
}

const spotEvidence = {
  sourceQuantityUnit: "base_asset",
  contractSizeInBaseAsset: null,
  evidenceKind: "official_documentation",
  evidenceUri: "https://developers.binance.com/en/docs/products/spot/faqs/spot_glossary",
  reviewedAtMs: 1796100000000,
  mappingVersion: "binance-spot-btcusdt-v1"
};

const reconciliationEvidence = {
  sourceQuantityUnit: "base_asset",
  contractSizeInBaseAsset: null,
  evidenceKind: "trade_kline_reconciliation",
  evidenceUri: "https://example.invalid/vie/evidence/bybit-btcusdt-volume-reconciliation",
  reviewedAtMs: 1796100000000,
  mappingVersion: "bybit-linear-btcusdt-v1"
};

test("Binance Spot metadata parses exact trading rules and documents base quantity", () => {
  const candidate = parseBinanceSpotInstrument({
    timezone: "UTC",
    serverTime: 1796100000000,
    symbols: [{
      symbol: "BTCUSDT",
      status: "TRADING",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      filters: binanceFilters()
    }]
  }, "BTCUSDT");

  assert.equal(candidate.venue, "binance");
  assert.equal(candidate.productType, "spot");
  assert.equal(candidate.canonicalInstrumentId, "BTC/USDT");
  assert.equal(candidate.isTrading, true);
  assert.equal(candidate.priceTickSize, "0.01");
  assert.equal(candidate.quantityStep, "0.00001");
  assert.equal(candidate.minSourceQuantity, "0.00001");
  assert.equal(candidate.maxSourceQuantity, "9000");
  assert.equal(candidate.quantityUnitAssessment, "documented_base_asset");

  const identity = approveInstrumentMapping(candidate, spotEvidence);
  assert.equal(identity.venueInstrumentId, "BTCUSDT");
  assert.equal(identity.sourceQuantityUnit, "base_asset");
  assert.equal(identity.contractSizeInBaseAsset, null);
  assert.equal(identity.mappingVersion, "binance-spot-btcusdt-v1");
});

test("Binance USD-M perpetual remains unapproved until quantity-unit reconciliation", () => {
  const candidate = parseBinanceUsdMPerpetualInstrument({
    symbols: [{
      symbol: "BTCUSDT",
      status: "TRADING",
      contractType: "PERPETUAL",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      marginAsset: "USDT",
      filters: binanceFilters()
    }]
  }, "BTCUSDT");

  assert.equal(candidate.productType, "linear_perpetual");
  assert.equal(candidate.settlementAsset, "USDT");
  assert.equal(candidate.quantityUnitAssessment, "cross_check_required");

  assert.throws(() => approveInstrumentMapping(candidate, {
    ...reconciliationEvidence,
    evidenceKind: "official_documentation"
  }), InstrumentMetadataError);

  const identity = approveInstrumentMapping(candidate, reconciliationEvidence);
  assert.equal(identity.productType, "linear_perpetual");
  assert.equal(identity.sourceQuantityUnit, "base_asset");
});

test("Binance USD-M parser rejects non-perpetual and COIN-M products", () => {
  const currentQuarter = {
    symbols: [{
      symbol: "BTCUSDT",
      status: "TRADING",
      contractType: "CURRENT_QUARTER",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      marginAsset: "USDT",
      filters: binanceFilters()
    }]
  };
  assert.throws(
    () => parseBinanceUsdMPerpetualInstrument(currentQuarter, "BTCUSDT"),
    InstrumentMetadataError
  );
});

test("Bybit linear metadata preserves settlement and requires quantity reconciliation", () => {
  const candidate = parseBybitInstrument({
    retCode: 0,
    retMsg: "OK",
    result: {
      category: "linear",
      nextPageCursor: "",
      list: [{
        symbol: "BTCUSDT",
        contractType: "LinearPerpetual",
        status: "Trading",
        baseCoin: "BTC",
        quoteCoin: "USDT",
        settleCoin: "USDT",
        ...bybitFilters()
      }]
    }
  }, "linear", "BTCUSDT");

  assert.equal(candidate.venue, "bybit");
  assert.equal(candidate.productType, "linear_perpetual");
  assert.equal(candidate.canonicalInstrumentId, "BTC/USDT");
  assert.equal(candidate.settlementAsset, "USDT");
  assert.equal(candidate.isTrading, true);
  assert.equal(candidate.quantityUnitAssessment, "cross_check_required");
  assert.equal(candidate.priceTickSize, "0.1");
  assert.equal(candidate.quantityStep, "0.001");

  const identity = approveInstrumentMapping(candidate, reconciliationEvidence);
  assert.equal(identity.sourceQuantityUnit, "base_asset");
  assert.equal(identity.contractSizeInBaseAsset, null);
});

test("Bybit Spot metadata is parsed separately from linear products", () => {
  const candidate = parseBybitInstrument({
    retCode: 0,
    retMsg: "OK",
    result: {
      category: "spot",
      list: [{
        symbol: "ETHUSDT",
        status: "Trading",
        baseCoin: "ETH",
        quoteCoin: "USDT",
        ...bybitFilters()
      }]
    }
  }, "spot", "ETHUSDT");

  assert.equal(candidate.productType, "spot");
  assert.equal(candidate.settlementAsset, null);
  assert.equal(candidate.canonicalInstrumentId, "ETH/USDT");
});

test("Bybit rejects category mismatches, inverse contracts and API errors", () => {
  const body = {
    retCode: 0,
    retMsg: "OK",
    result: {
      category: "linear",
      list: [{
        symbol: "BTCUSDT",
        contractType: "InversePerpetual",
        status: "Trading",
        baseCoin: "BTC",
        quoteCoin: "USDT",
        settleCoin: "BTC",
        ...bybitFilters()
      }]
    }
  };

  assert.throws(
    () => parseBybitInstrument(body, "spot", "BTCUSDT"),
    InstrumentMetadataError
  );
  assert.throws(
    () => parseBybitInstrument(body, "linear", "BTCUSDT"),
    InstrumentMetadataError
  );
  assert.throws(
    () => parseBybitInstrument({
      retCode: 10001,
      retMsg: "Invalid request",
      result: {}
    }, "linear", "BTCUSDT"),
    InstrumentMetadataError
  );
});

test("metadata candidates are not approvable when inactive or missing evidence", () => {
  const candidate = parseBinanceSpotInstrument({
    symbols: [{
      symbol: "BTCUSDT",
      status: "BREAK",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      filters: binanceFilters()
    }]
  }, "BTCUSDT");

  assert.equal(candidate.isTrading, false);
  assert.throws(
    () => approveInstrumentMapping(candidate, spotEvidence),
    InstrumentMetadataError
  );

  const activeCandidate = parseBinanceSpotInstrument({
    symbols: [{
      symbol: "BTCUSDT",
      status: "TRADING",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      filters: binanceFilters()
    }]
  }, "BTCUSDT");

  assert.throws(
    () => approveInstrumentMapping(activeCandidate, {
      ...spotEvidence,
      evidenceUri: " "
    }),
    InstrumentMetadataError
  );
});

test("metadata parsers reject missing filters and zero step/tick sizes", () => {
  assert.throws(() => parseBinanceSpotInstrument({
    symbols: [{
      symbol: "BTCUSDT",
      status: "TRADING",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }]
    }]
  }, "BTCUSDT"), InstrumentMetadataError);

  assert.throws(() => parseBybitInstrument({
    retCode: 0,
    retMsg: "OK",
    result: {
      category: "spot",
      list: [{
        symbol: "BTCUSDT",
        status: "Trading",
        baseCoin: "BTC",
        quoteCoin: "USDT",
        priceFilter: { tickSize: "0" },
        lotSizeFilter: { minOrderQty: "0.001", qtyStep: "0.001" }
      }]
    }
  }, "spot", "BTCUSDT"), InstrumentMetadataError);
});

test("contract-count approval requires a positive conversion multiplier", () => {
  const candidate = parseBybitInstrument({
    retCode: 0,
    retMsg: "OK",
    result: {
      category: "linear",
      list: [{
        symbol: "BTCUSDT",
        contractType: "LinearPerpetual",
        status: "Trading",
        baseCoin: "BTC",
        quoteCoin: "USDT",
        settleCoin: "USDT",
        ...bybitFilters()
      }]
    }
  }, "linear", "BTCUSDT");

  assert.throws(() => approveInstrumentMapping(candidate, {
    ...reconciliationEvidence,
    sourceQuantityUnit: "contracts",
    contractSizeInBaseAsset: null
  }), InstrumentMetadataError);

  const identity = approveInstrumentMapping(candidate, {
    ...reconciliationEvidence,
    sourceQuantityUnit: "contracts",
    contractSizeInBaseAsset: "0.001"
  });
  assert.equal(identity.sourceQuantityUnit, "contracts");
  assert.equal(identity.contractSizeInBaseAsset, "0.001");
});
