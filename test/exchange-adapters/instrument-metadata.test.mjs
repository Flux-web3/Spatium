import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  approveInstrumentMapping,
  InstrumentMetadataError,
  parseBinanceSpotInstrument,
  parseBinanceUsdMPerpetualInstrument,
  parseBybitInstrument,
  PublicInstrumentMetadataClient
} from "../../packages/exchange-adapters/dist/index.js";

function binanceFilters() {
  return [
    { filterType: "PRICE_FILTER", minPrice: "0.01", maxPrice: "1000000", tickSize: "0.01" },
    { filterType: "LOT_SIZE", minQty: "0.00001", maxQty: "9000", stepSize: "0.00001" }
  ];
}

function bybitLinearFilters() {
  return {
    priceFilter: { minPrice: "0.01", maxPrice: "1000000", tickSize: "0.1" },
    lotSizeFilter: {
      minOrderQty: "0.001",
      maxOrderQty: "100",
      maxMktOrderQty: "50",
      qtyStep: "0.001",
      minNotionalValue: "5"
    }
  };
}

function bybitSpotFilters() {
  return {
    priceFilter: { tickSize: "0.1" },
    lotSizeFilter: {
      basePrecision: "0.000001",
      quotePrecision: "0.0000001",
      minOrderQty: "0.000011",
      maxOrderQty: "83",
      minOrderAmt: "5",
      maxLimitOrderQty: "83",
      maxMarketOrderQty: "41.5"
    }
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
        launchTime: "1585094400000",
        fundingInterval: 480,
        ...bybitLinearFilters()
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
  assert.equal(candidate.launchTimeMs, Date.UTC(2020, 2, 25));
  assert.equal(candidate.fundingIntervalMinutes, 480);

  const identity = approveInstrumentMapping(candidate, reconciliationEvidence);
  assert.equal(identity.sourceQuantityUnit, "base_asset");
  assert.equal(identity.contractSizeInBaseAsset, null);
});

test("Bybit metadata snapshot client binds symbol, launch/funding interval and response hash", async () => {
  const payload = {
    retCode: 0, retMsg: "OK",
    result: {
      category: "linear",
      list: [{
        symbol: "BTCUSDT", contractType: "LinearPerpetual", status: "Trading",
        baseCoin: "BTC", quoteCoin: "USDT", settleCoin: "USDT",
        launchTime: "1585094400000", fundingInterval: 480,
        ...bybitLinearFilters()
      }]
    }
  };
  const calls = [];
  const client = new PublicInstrumentMetadataClient({
    bybitBaseUrl: "https://api.bybit.com",
    httpClient: { getJson: async (...args) => { calls.push(args); return payload; } }
  });
  const snapshot = await client.getBybitLinearPerpetualSnapshot("BTCUSDT");
  assert.equal(snapshot.candidate.venueInstrumentId, "BTCUSDT");
  assert.equal(snapshot.candidate.launchTimeMs, Date.UTC(2020, 2, 25));
  assert.equal(snapshot.candidate.fundingIntervalMinutes, 480);
  assert.equal(snapshot.sourceEndpoint, "https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=BTCUSDT");
  assert.equal(snapshot.payloadSha256, createHash("sha256").update(JSON.stringify(payload)).digest("hex"));
  assert.deepEqual(calls[0], [
    "https://api.bybit.com", "/v5/market/instruments-info", { category: "linear", symbol: "BTCUSDT" }
  ]);
  await assert.rejects(() => client.getBybitLinearPerpetualSnapshot("bad symbol"), /symbol/i);
});

test("Bybit Spot metadata uses precision and amount limits, not deprecated quantity fields", () => {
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
        launchTime: "1626307200000",
        ...bybitSpotFilters()
      }]
    }
  }, "spot", "ETHUSDT");

  assert.equal(candidate.productType, "spot");
  assert.equal(candidate.settlementAsset, null);
  assert.equal(candidate.canonicalInstrumentId, "ETH/USDT");
  assert.equal(candidate.quantityStep, null);
  assert.equal(candidate.minSourceQuantity, null);
  assert.equal(candidate.maxSourceQuantity, "83");
  assert.equal(candidate.maxMarketSourceQuantity, "41.5");
  assert.equal(candidate.basePrecision, "0.000001");
  assert.equal(candidate.quotePrecision, "0.0000001");
  assert.equal(candidate.minQuoteOrderAmount, "5");
  assert.equal(candidate.launchTimeMs, Date.UTC(2021, 6, 15));
  assert.equal(candidate.fundingIntervalMinutes, null);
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
        ...bybitLinearFilters()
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
        lotSizeFilter: {
          basePrecision: "0.000001",
          quotePrecision: "0.0000001",
          minOrderAmt: "5"
        }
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
        ...bybitLinearFilters()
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
