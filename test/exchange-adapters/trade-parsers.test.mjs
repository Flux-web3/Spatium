import assert from "node:assert/strict";
import test from "node:test";

import {
  parseBinanceAggregateTrade,
  parseBybitPublicTrade,
  TradePayloadError
} from "../../packages/exchange-adapters/dist/index.js";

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

test("Binance aggregate trade maps buyer-is-maker=true to seller aggression", () => {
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
  assert.equal(trade.aggressor.status === "known" ? trade.aggressor.side : null, "seller");
});

test("Binance aggregate trade maps buyer-is-maker=false to buyer aggression", () => {
  const trade = parseBinanceAggregateTrade({
    e: "aggTrade", E: 1672515782136, s: "BTCUSDT", a: 12346,
    p: "100", q: "2", f: 106, l: 106, T: 1672515782136, m: false, M: true
  }, { identity: identity(), receivedAtMs: 1672515782200 });

  assert.equal(trade.aggressor.status === "known" ? trade.aggressor.side : null, "buyer");
});

test("Bybit parser emits all trades in a batch and preserves exchange taker side", () => {
  const trades = parseBybitPublicTrade({
    topic: "publicTrade.BTCUSDT",
    type: "snapshot",
    ts: 1672304486868,
    data: [
      { T: 1672304486865, s: "BTCUSDT", S: "Buy", v: "0.001", p: "16578.50", L: "PlusTick", i: "trade-id-1", BT: false, seq: 1783284617 },
      { T: 1672304486866, s: "BTCUSDT", S: "Sell", v: "0.002", p: "16580", L: "MinusTick", i: "trade-id-2", BT: false, seq: 1783284617 }
    ]
  }, { identity: identity({ venue: "bybit" }), receivedAtMs: 1672304486900 });

  assert.equal(trades.length, 2);
  assert.equal(trades[0]?.sourceEventId, "trade-id-1");
  assert.equal(trades[0]?.quoteTurnover, "16.5785");
  assert.equal(trades[0]?.aggressor.status === "known" ? trades[0].aggressor.side : null, "buyer");
  assert.equal(trades[1]?.aggressor.status === "known" ? trades[1].aggressor.side : null, "seller");
  assert.equal(trades[0]?.sourceSequence, "1783284617");
});

test("contract quantities remain unconverted without a verified contract size", () => {
  const trade = parseBybitPublicTrade({
    topic: "publicTrade.BTCUSDT", type: "snapshot", ts: 1672304486868,
    data: [{ T: 1672304486865, s: "BTCUSDT", S: "Buy", v: "2", p: "100", i: "contract-trade-1", seq: 1783284617 }]
  }, {
    identity: identity({
      venue: "bybit",
      productType: "linear_perpetual",
      sourceQuantityUnit: "contracts",
      contractSizeInBaseAsset: null
    }),
    receivedAtMs: 1672304486900
  })[0];

  assert.equal(trade?.baseQuantity, null);
  assert.equal(trade?.quoteTurnover, null);
});

test("parsers reject symbol mismatches and malformed aggressor fields", () => {
  assert.throws(() => parseBinanceAggregateTrade({
    e: "aggTrade", E: 1672515782136, s: "ETHUSDT", a: 12345,
    p: "16578.50", q: "0.001", f: 100, l: 105, T: 1672515782120, m: true, M: true
  }, { identity: identity(), receivedAtMs: 1672515782200 }), TradePayloadError);

  assert.throws(() => parseBybitPublicTrade({
    topic: "publicTrade.BTCUSDT", type: "snapshot", ts: 1672304486868,
    data: [{ T: 1672304486865, s: "BTCUSDT", S: "Unknown", v: "1", p: "100", i: "bad-side", seq: 1783284617 }]
  }, { identity: identity({ venue: "bybit" }), receivedAtMs: 1672304486900 }), TradePayloadError);
});

test("contract quantities convert only with an explicit base-asset contract size", () => {
  const trade = parseBybitPublicTrade({
    topic: "publicTrade.BTCUSDT",
    type: "snapshot",
    ts: 1672304486868,
    data: [{
      T: 1672304486865,
      s: "BTCUSDT",
      S: "Buy",
      v: "2",
      p: "100",
      i: "contract-trade-2",
      seq: 1783284618
    }]
  }, {
    identity: identity({
      venue: "bybit",
      productType: "linear_perpetual",
      sourceQuantityUnit: "contracts",
      contractSizeInBaseAsset: "0.001"
    }),
    receivedAtMs: 1672304486900
  })[0];

  assert.equal(trade?.sourceQuantity, "2");
  assert.equal(trade?.baseQuantity, "0.002");
  assert.equal(trade?.quoteTurnover, "0.2");
});
