import assert from "node:assert/strict";
import test from "node:test";

import {
  parseBinanceAggregateTrade,
  parseBybitPublicTrade,
  TradePayloadError
} from "../../packages/exchange-adapters/dist/index.js";
import { normaliseSourceQuantity } from "../../packages/exchange-adapters/dist/parser-utils.js";

function identity(overrides = {}) {
  return {
    venue: "binance",
    productType: "spot",
    venueInstrumentId: "BTCUSDT",
    canonicalInstrumentId: "BTC/USDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    settlementAsset: null,
    sourceQuantityUnit: "base_asset",
    contractSizeInBaseAsset: null,
    mappingVersion: "fixture-map-v1",
    ...overrides
  };
}

test("Binance Spot aggregate trade maps buyer-is-maker=true to seller aggression", () => {
  const trade = parseBinanceAggregateTrade({
    e: "aggTrade", E: 1672515782136, s: "BTCUSDT", a: 12345,
    p: "16578.50", q: "0.001", f: 100, l: 105, T: 1672515782120,
    m: true, M: true
  }, { identity: identity(), receivedAtMs: 1672515782200 });

  assert.equal(trade.sourceEventId, "12345");
  assert.equal(trade.eventTimeMs, 1672515782120);
  assert.equal(trade.exchangeEventTimeMs, 1672515782136);
  assert.equal(trade.sourceQuantity, "0.001");
  assert.equal(trade.baseQuantity, "0.001");
  assert.equal(trade.quoteTurnover, "16.5785");
  assert.deepEqual(trade.rpiClassification, {
    status: "not_reported",
    reason: "field_unavailable"
  });
  assert.equal(trade.aggressor.status === "known" ? trade.aggressor.side : null, "seller");
});

test("Binance USD-M aggregate trade preserves total q and RPI-excluded nq", () => {
  const trade = parseBinanceAggregateTrade({
    e: "aggTrade", E: 1672515782136, s: "BTCUSDT", a: 12347,
    p: "100", q: "0.012", nq: "0.009", f: 200, l: 210,
    T: 1672515782136, m: false, st: 1
  }, {
    identity: identity({
      productType: "linear_perpetual",
      mappingVersion: "binance-usdm-btc-v1"
    }),
    receivedAtMs: 1672515782200
  });

  assert.equal(trade.quoteTurnover, "1.2");
  assert.deepEqual(trade.rpiClassification, {
    status: "aggregate_quantity_breakdown",
    sourceField: "nq",
    sourceQuantityExcludingRpi: "0.009",
    rpiSourceQuantity: "0.003",
    baseQuantityExcludingRpi: "0.009",
    rpiBaseQuantity: "0.003",
    quoteTurnoverExcludingRpi: "0.9",
    rpiQuoteTurnover: "0.3"
  });
  assert.equal(trade.aggressor.status === "known" ? trade.aggressor.side : null, "buyer");
});

test("Binance parser rejects impossible RPI quantity and COIN-M symbol type", () => {
  const common = {
    e: "aggTrade", E: 1672515782136, s: "BTCUSDT", a: 12348,
    p: "100", q: "0.012", f: 211, l: 212, T: 1672515782136, m: true
  };

  assert.throws(() => parseBinanceAggregateTrade({
    ...common, nq: "0.013", st: 1
  }, {
    identity: identity({ productType: "linear_perpetual" }),
    receivedAtMs: 1672515782200
  }), TradePayloadError);

  assert.throws(() => parseBinanceAggregateTrade({
    ...common, st: 2
  }, {
    identity: identity({ productType: "linear_perpetual" }),
    receivedAtMs: 1672515782200
  }), TradePayloadError);
});

test("Bybit parser emits all trades and preserves taker, RPI and block-trade flags", () => {
  const trades = parseBybitPublicTrade({
    topic: "publicTrade.BTCUSDT",
    type: "snapshot",
    ts: 1672304486868,
    data: [
      {
        T: 1672304486865, s: "BTCUSDT", S: "Buy", v: "0.001",
        p: "16578.50", L: "PlusTick", i: "trade-id-1",
        BT: true, RPI: true, seq: 1783284617
      },
      {
        T: 1672304486866, s: "BTCUSDT", S: "Sell", v: "0.002",
        p: "16580", L: "MinusTick", i: "trade-id-2",
        BT: false, RPI: false, seq: 1783284617
      }
    ]
  }, {
    identity: identity({ venue: "bybit" }),
    receivedAtMs: 1672304486900
  });

  assert.equal(trades.length, 2);
  assert.equal(trades[0]?.sourceEventId, "trade-id-1");
  assert.equal(trades[0]?.quoteTurnover, "16.5785");
  assert.deepEqual(trades[0]?.rpiClassification, { status: "per_trade_flag", isRpi: true });
  assert.deepEqual(trades[1]?.rpiClassification, { status: "per_trade_flag", isRpi: false });
  assert.equal(trades[0]?.isBlockTrade, true);
  assert.equal(trades[1]?.isBlockTrade, false);
  assert.equal(trades[0]?.aggressor.status === "known" ? trades[0].aggressor.side : null, "buyer");
  assert.equal(trades[1]?.aggressor.status === "known" ? trades[1].aggressor.side : null, "seller");
  assert.equal(trades[0]?.sourceSequence, "1783284617");
});

test("Bybit parser leaves absent optional flags unclassified", () => {
  const trade = parseBybitPublicTrade({
    topic: "publicTrade.BTCUSDT",
    type: "snapshot",
    ts: 1672304486868,
    data: [{
      T: 1672304486865, s: "BTCUSDT", S: "Buy", v: "0.001",
      p: "16578.50", i: "trade-id-no-flags", seq: 1783284617
    }]
  }, {
    identity: identity({ venue: "bybit" }),
    receivedAtMs: 1672304486900
  })[0];

  assert.deepEqual(trade?.rpiClassification, {
    status: "not_reported",
    reason: "field_unavailable"
  });
  assert.equal(trade?.isBlockTrade, null);
});

test("parsers reject mapping mismatches and malformed optional flags", () => {
  assert.throws(() => parseBinanceAggregateTrade({
    e: "aggTrade", E: 1672515782136, s: "ETHUSDT", a: 12345,
    p: "16578.50", q: "0.001", f: 100, l: 105, T: 1672515782120, m: true
  }, { identity: identity(), receivedAtMs: 1672515782200 }), TradePayloadError);

  assert.throws(() => parseBybitPublicTrade({
    topic: "publicTrade.BTCUSDT", type: "snapshot", ts: 1672304486868,
    data: [{
      T: 1672304486865, s: "BTCUSDT", S: "Unknown", v: "1",
      p: "100", i: "bad-side", seq: 1783284617
    }]
  }, { identity: identity({ venue: "bybit" }), receivedAtMs: 1672304486900 }), TradePayloadError);

  assert.throws(() => parseBybitPublicTrade({
    topic: "publicTrade.BTCUSDT", type: "snapshot", ts: 1672304486868,
    data: [{
      T: 1672304486865, s: "BTCUSDT", S: "Buy", v: "1", p: "100",
      i: "bad-rpi", RPI: "false", seq: 1783284617
    }]
  }, { identity: identity({ venue: "bybit" }), receivedAtMs: 1672304486900 }), TradePayloadError);
});

test("contract quantity conversion requires verified contract metadata", () => {
  const result = normaliseSourceQuantity(
    identity({
      productType: "linear_perpetual",
      sourceQuantityUnit: "contracts",
      contractSizeInBaseAsset: "0.001",
      mappingVersion: "verified-contract-fixture-v1"
    }),
    "100",
    "2"
  );

  assert.deepEqual(result, { baseQuantity: "0.002", quoteTurnover: "0.2" });
});

test("contract quantity without contract size remains unconverted", () => {
  const result = normaliseSourceQuantity(
    identity({
      productType: "linear_perpetual",
      sourceQuantityUnit: "contracts",
      contractSizeInBaseAsset: null,
      mappingVersion: "unverified-contract-fixture-v1"
    }),
    "100",
    "2"
  );

  assert.deepEqual(result, { baseQuantity: null, quoteTurnover: null });
});
