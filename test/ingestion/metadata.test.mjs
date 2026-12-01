import assert from "node:assert/strict";
import test from "node:test";

import { InstrumentMetadataError, PublicRestError, parseBybitInstrument } from "../../packages/exchange-adapters/dist/index.js";
import { InstrumentMetadataService, RequestWeightGovernor, compareMetadata, candidateFingerprint } from "../../packages/ingestion/dist/index.js";
import { FakeClock } from "../helpers/fakes.mjs";

function binanceSymbol(symbol, overrides = {}) {
  return {
    symbol, status: "TRADING", baseAsset: symbol.replace(/USDT$/u, ""), quoteAsset: "USDT", marginAsset: "USDT", contractType: "PERPETUAL",
    filters: [
      { filterType: "PRICE_FILTER", tickSize: "0.1" },
      { filterType: "LOT_SIZE", minQty: "0.001", maxQty: "1000", stepSize: "0.001" }
    ],
    ...overrides
  };
}

function bybitPayload(category, symbol, overrides = {}) {
  return {
    retCode: 0, retMsg: "OK",
    result: { category, list: [{
      symbol, status: "Trading", baseCoin: symbol.replace(/USDT$/u, ""), quoteCoin: "USDT", settleCoin: "USDT", contractType: "LinearPerpetual",
      priceFilter: { tickSize: "0.10" },
      lotSizeFilter: { qtyStep: "0.001", minOrderQty: "0.001", maxOrderQty: "100", maxMktOrderQty: "50", minNotionalValue: "5" },
      ...overrides
    }] }
  };
}

function fetcher(counts) {
  return {
    getBinanceSpotSymbols: async symbols => { counts.spot += 1; counts.spotSymbols.push(symbols); return { symbols: symbols.map(s => binanceSymbol(s)) }; },
    getBinanceUsdMCatalogue: async () => { counts.usdm += 1; return { symbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"].map(s => binanceSymbol(s)) }; },
    getBybitSpotCandidate: async () => { throw new Error("unused"); },
    getBybitLinearPerpetualCandidate: async symbol => { counts.bybit += 1; return parseBybitInstrument(bybitPayload("linear", symbol), "linear", symbol); }
  };
}

test("one USD-M catalogue fetch serves all symbols; Spot symbols are batched; cache honours TTL", async () => {
  const counts = { spot: 0, usdm: 0, bybit: 0, spotSymbols: [] };
  const clock = new FakeClock();
  const service = new InstrumentMetadataService({ fetcher: fetcher(counts), clock, cacheTtlMs: 60_000 });
  const requests = [
    { venue: "binance", productType: "linear_perpetual", symbol: "BTCUSDT" },
    { venue: "binance", productType: "linear_perpetual", symbol: "ETHUSDT" },
    { venue: "binance", productType: "linear_perpetual", symbol: "SOLUSDT" },
    { venue: "binance", productType: "spot", symbol: "BTCUSDT" },
    { venue: "binance", productType: "spot", symbol: "ETHUSDT" },
    { venue: "bybit", productType: "linear_perpetual", symbol: "BTCUSDT" }
  ];
  const first = await service.getCandidates(requests);
  assert.equal(counts.usdm, 1, "single-flight catalogue fetch for concurrent symbols");
  assert.equal(counts.spot, 1);
  assert.deepEqual(counts.spotSymbols[0], ["BTCUSDT", "ETHUSDT"]);
  assert.equal(counts.bybit, 1);
  for (const result of first.values()) assert.equal(result.status, "ok");

  clock.advance(30_000);
  const cached = await service.getCandidates(requests);
  assert.equal(counts.usdm + counts.spot + counts.bybit, 3, "no refetch within TTL");
  assert.ok([...cached.values()].every(result => result.status === "ok" && result.fromCache));

  clock.advance(31_000);
  await service.getCandidates(requests);
  assert.equal(counts.usdm, 2);
});

test("errors are explicit and classified; delisted symbols are 'not_listed'", async () => {
  const clock = new FakeClock();
  const service = new InstrumentMetadataService({
    clock,
    fetcher: {
      getBinanceSpotSymbols: async () => { throw new PublicRestError({ kind: "access_blocked", url: "x", status: 418, message: "banned" }); },
      getBinanceUsdMCatalogue: async () => ({ symbols: [binanceSymbol("ETHUSDT")] }),
      getBybitSpotCandidate: async () => { throw new PublicRestError({ kind: "network", url: "x", message: "timeout" }); },
      getBybitLinearPerpetualCandidate: async () => { throw new InstrumentMetadataError("bybit", "contractType", "bad"); }
    }
  });
  const results = await service.getCandidates([
    { venue: "binance", productType: "spot", symbol: "BTCUSDT" },
    { venue: "binance", productType: "linear_perpetual", symbol: "BTCUSDT" },
    { venue: "bybit", productType: "spot", symbol: "BTCUSDT" },
    { venue: "bybit", productType: "linear_perpetual", symbol: "BTCUSDT" }
  ]);
  assert.equal(results.get("binance:spot:BTCUSDT").errorKind, "rate_limited_or_blocked");
  assert.equal(results.get("binance:linear_perpetual:BTCUSDT").errorKind, "not_listed");
  assert.equal(results.get("bybit:spot:BTCUSDT").errorKind, "network");
  assert.equal(results.get("bybit:linear_perpetual:BTCUSDT").errorKind, "invalid_metadata");
});

test("metadata comparison distinguishes contract, status and limit changes", () => {
  const base = parseBybitInstrument(bybitPayload("linear", "BTCUSDT"), "linear", "BTCUSDT");
  assert.deepEqual(compareMetadata(base, base), { kind: "unchanged" });
  const limits = parseBybitInstrument(bybitPayload("linear", "BTCUSDT", { lotSizeFilter: { qtyStep: "0.001", minOrderQty: "0.001", maxOrderQty: "200", maxMktOrderQty: "50", minNotionalValue: "5" } }), "linear", "BTCUSDT");
  assert.deepEqual(compareMetadata(base, limits), { kind: "limits_changed", fields: ["maxSourceQuantity"] });
  const halted = parseBybitInstrument(bybitPayload("linear", "BTCUSDT", { status: "Closed" }), "linear", "BTCUSDT");
  assert.deepEqual(compareMetadata(base, halted), { kind: "status_changed", from: "Trading", to: "Closed" });
  const settlement = parseBybitInstrument(bybitPayload("linear", "BTCUSDT", { settleCoin: "USDC" }), "linear", "BTCUSDT");
  assert.deepEqual(compareMetadata(base, settlement), { kind: "contract_changed", fields: ["settlementAsset"] });
  assert.notEqual(candidateFingerprint(base), candidateFingerprint(limits));
  assert.equal(candidateFingerprint(base), candidateFingerprint(JSON.parse(JSON.stringify(base))));
});

test("Binance weight governor pauses when the used-weight header crosses the safety fraction", () => {
  const governor = new RequestWeightGovernor(new Map([["https://api.binance.com", 6000]]), 0.5);
  const minute = 1_767_225_600_000;
  governor.observe("https://api.binance.com", new Headers({ "x-mbx-used-weight-1m": "1000" }), minute + 10_000);
  assert.equal(governor.delayMs("https://api.binance.com", minute + 10_001), 0);
  governor.observe("https://api.binance.com", new Headers({ "x-mbx-used-weight-1m": "3100" }), minute + 20_000);
  assert.equal(governor.delayMs("https://api.binance.com", minute + 20_000), 40_000);
  assert.equal(governor.delayMs("https://api.binance.com", minute + 60_000), 0);
});
