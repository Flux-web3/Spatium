import assert from "node:assert/strict";
import test from "node:test";

import { addNonNegativeDecimalStrings } from "../../packages/domain/dist/index.js";
import { parseBinanceAggregateTrade, parseBybitPublicTrade } from "../../packages/exchange-adapters/dist/index.js";
import { MappingAggregator, WindowAccumulator, coverageRatio } from "../../packages/ingestion/dist/index.js";
import { binanceAggTrade, bybitTradeMessage, identity } from "../helpers/fakes.mjs";

const W0 = 1_767_225_600_000; // minute-aligned

function series(id = identity(), mappingId = "m-1") {
  return {
    mappingId, venue: id.venue, productType: id.productType, venueInstrumentId: id.venueInstrumentId,
    canonicalInstrumentId: id.canonicalInstrumentId, quoteAsset: id.quoteAsset, mappingVersion: id.mappingVersion
  };
}

function binance(trade, id = identity()) {
  return parseBinanceAggregateTrade(binanceAggTrade(trade), { identity: id, receivedAtMs: trade.T + 10 });
}

const FIXTURE = [
  { a: 1, T: W0 + 1_000, p: "100.5", q: "0.25", m: false },
  { a: 2, T: W0 + 1_000, p: "101", q: "0.5", m: true },    // same ms as a=1: ordered by ID
  { a: 3, T: W0 + 30_000, p: "99.75", q: "1.2", m: false },
  { a: 4, T: W0 + 59_999, p: "100", q: "0.05", m: true }
];

test("one-minute aggregate matches a deterministic fixture exactly", () => {
  const aggregator = new MappingAggregator(series());
  aggregator.initialise(W0);
  for (const trade of FIXTURE) assert.equal(aggregator.addTrade(binance(trade)).status, "accepted");
  const result = aggregator.finalizeNext({ state: "complete", coveredDurationMs: 60_000, reasons: [] });

  assert.equal(result.coverageState, "complete");
  assert.equal(result.openPrice, "100.5");
  assert.equal(result.highPrice, "101");
  assert.equal(result.lowPrice, "99.75");
  assert.equal(result.closePrice, "100");
  assert.equal(result.tradeCount, 4);
  assert.equal(result.baseQuantity, "2");
  // 25.125 + 50.5 + 119.7 + 5 = 200.325
  assert.equal(result.quoteTurnover, "200.325");
  assert.equal(result.takerBuyQuoteTurnover, "144.825");
  assert.equal(result.takerSellQuoteTurnover, "55.5");
  assert.equal(addNonNegativeDecimalStrings(result.takerBuyQuoteTurnover, result.takerSellQuoteTurnover), result.quoteTurnover);
  assert.equal(result.firstSourceEventId, "1");
  assert.equal(result.lastSourceEventId, "4");
  assert.equal(result.firstSourceEventTimeMs, W0 + 1_000);
  assert.equal(result.lastSourceEventTimeMs, W0 + 59_999);
  assert.equal(result.rpiClassificationStatus, "not_reported");
  assert.equal(result.rpiQuoteTurnover, null, "Spot RPI not reported must stay null, never zero");
  assert.deepEqual(result.adapterVersions, ["binance-aggtrade-v2"]);
});

test("aggregation is independent of arrival order (all permutations)", () => {
  const permutations = (items) => items.length <= 1 ? [items] :
    items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));
  const results = permutations(FIXTURE).map(order => {
    const aggregator = new MappingAggregator(series());
    aggregator.initialise(W0);
    for (const trade of order) aggregator.addTrade(binance(trade));
    const { lastReceivedAtMs, ...rest } = aggregator.finalizeNext({ state: "complete", coveredDurationMs: 60_000, reasons: [] });
    return JSON.stringify(rest);
  });
  assert.equal(new Set(results).size, 1);
});

test("duplicate trades never double-count", () => {
  const aggregator = new MappingAggregator(series());
  aggregator.initialise(W0);
  for (const trade of FIXTURE) aggregator.addTrade(binance(trade));
  for (const trade of FIXTURE) assert.equal(aggregator.addTrade(binance(trade)).status, "duplicate");
  const result = aggregator.finalizeNext({ state: "complete", coveredDurationMs: 60_000, reasons: [] });
  assert.equal(result.tradeCount, 4);
  assert.equal(result.quoteTurnover, "200.325");
});

test("Binance USD-M RPI breakdown reconciles exactly and stays complete", () => {
  const id = identity({ productType: "linear_perpetual", settlementAsset: "USDT" });
  const aggregator = new MappingAggregator(series(id));
  aggregator.initialise(W0);
  const trades = [
    { a: 10, T: W0 + 1, p: "100", q: "0.012", nq: "0.009", st: 1 },
    { a: 11, T: W0 + 2, p: "101.5", q: "0.4", nq: "0.4", st: 1 }
  ];
  for (const trade of trades) {
    aggregator.addTrade(parseBinanceAggregateTrade(binanceAggTrade(trade), { identity: id, receivedAtMs: W0 + 100 }));
  }
  const result = aggregator.finalizeNext({ state: "complete", coveredDurationMs: 60_000, reasons: [] });
  assert.equal(result.rpiClassificationStatus, "complete");
  assert.equal(result.rpiQuoteTurnover, "0.3");
  assert.equal(result.nonRpiQuoteTurnover, "41.5");
  assert.equal(result.rpiUnclassifiedQuoteTurnover, "0");
  assert.equal(result.quoteTurnover, "41.8");
  assert.equal(addNonNegativeDecimalStrings(result.rpiQuoteTurnover, result.nonRpiQuoteTurnover), result.quoteTurnover);
});

test("Bybit per-trade RPI and block flags with partial coverage reconcile exactly", () => {
  const id = identity({ venue: "bybit", productType: "linear_perpetual", settlementAsset: "USDT" });
  const aggregator = new MappingAggregator(series(id));
  aggregator.initialise(W0);
  const message = JSON.parse(bybitTradeMessage("BTCUSDT", W0 + 50, [
    { T: W0 + 10, i: "aaa", p: "100", v: "1", RPI: true, BT: false, S: "Buy" },
    { T: W0 + 11, i: "bbb", p: "100", v: "2", RPI: false, BT: true, S: "Sell" },
    { T: W0 + 12, i: "ccc", p: "100", v: "3", S: "Buy" } // RPI absent: unclassified
  ]));
  for (const trade of parseBybitPublicTrade(message, { identity: id, receivedAtMs: W0 + 60 })) aggregator.addTrade(trade);
  const result = aggregator.finalizeNext({ state: "complete", coveredDurationMs: 60_000, reasons: [] });
  assert.equal(result.rpiClassificationStatus, "partial");
  assert.equal(result.rpiQuoteTurnover, "100");
  assert.equal(result.nonRpiQuoteTurnover, "200");
  assert.equal(result.rpiUnclassifiedQuoteTurnover, "300");
  assert.equal(result.blockTradeClassificationStatus, "complete");
  assert.equal(result.blockTradeQuoteTurnover, "200");
  assert.equal(result.nonBlockTradeQuoteTurnover, "400");
  assert.equal(result.takerBuyQuoteTurnover, "400");
  assert.equal(result.takerSellQuoteTurnover, "200");
});

test("missing data is never a zero-activity interval", () => {
  const aggregator = new MappingAggregator(series());
  aggregator.initialise(W0);
  const missing = aggregator.finalizeNext({ state: "unavailable", coveredDurationMs: 0, reasons: ["feed_not_connected"] });
  assert.equal(missing.coverageState, "unavailable");
  assert.equal(missing.tradeCount, null);
  assert.equal(missing.quoteTurnover, null);
  assert.equal(missing.baseQuantity, null);

  const provenEmpty = aggregator.finalizeNext({ state: "complete", coveredDurationMs: 60_000, reasons: [] });
  assert.equal(provenEmpty.coverageState, "complete");
  assert.equal(provenEmpty.tradeCount, 0, "a measured zero requires proven coverage");
  assert.equal(provenEmpty.quoteTurnover, "0");
  assert.equal(provenEmpty.openPrice, null);
});

test("an 'unavailable' window with observed trades becomes incomplete, not unavailable", () => {
  const aggregator = new MappingAggregator(series());
  aggregator.initialise(W0);
  aggregator.addTrade(binance(FIXTURE[0]));
  const result = aggregator.finalizeNext({ state: "unavailable", coveredDurationMs: 0, reasons: [] });
  assert.equal(result.coverageState, "incomplete");
  assert.equal(result.tradeCount, 1);
});

test("aggregator rejects other venues, products, quote assets and mapping versions", () => {
  const aggregator = new MappingAggregator(series());
  aggregator.initialise(W0);
  const other = [
    identity({ venue: "bybit" }),
    identity({ productType: "linear_perpetual" }),
    identity({ quoteAsset: "USDC", canonicalInstrumentId: "BTC/USDC" }),
    identity({ mappingVersion: "fixture-v2" })
  ];
  for (const id of other) {
    const trade = { ...binance(FIXTURE[0]), identity: id };
    assert.deepEqual(aggregator.addTrade(trade), { status: "rejected", reason: "series_mismatch" });
  }
});

test("late events are classified as late or duplicate after finalization", () => {
  const aggregator = new MappingAggregator(series());
  aggregator.initialise(W0);
  aggregator.addTrade(binance(FIXTURE[0]));
  aggregator.finalizeNext({ state: "complete", coveredDurationMs: 60_000, reasons: [] });
  assert.equal(aggregator.addTrade(binance(FIXTURE[0])).status, "duplicate");
  assert.equal(aggregator.addTrade(binance(FIXTURE[2])).status, "late");
});

test("windows finalize strictly in order and complete requires full coverage", () => {
  const aggregator = new MappingAggregator(series());
  aggregator.initialise(W0);
  assert.throws(() => aggregator.finalizeNext({ state: "complete", coveredDurationMs: 59_999, reasons: [] }), RangeError);
  const first = aggregator.finalizeNext({ state: "incomplete", coveredDurationMs: 30_000, reasons: ["coverage_started_mid_window"] });
  assert.equal(first.windowStartMs, W0);
  assert.equal(aggregator.nextWindowStartMs, W0 + 60_000);
  assert.equal(coverageRatio(30_000), "0.5");
  assert.equal(coverageRatio(1), "0.000016");
});

test("open-window growth is bounded", () => {
  const aggregator = new MappingAggregator(series(), { maxOpenWindows: 2 });
  aggregator.initialise(W0);
  aggregator.addTrade(binance({ a: 1, T: W0 + 1 }));
  aggregator.addTrade(binance({ a: 2, T: W0 + 60_001 }));
  assert.throws(() => aggregator.addTrade(binance({ a: 3, T: W0 + 120_001 })), /Open-window limit/);
});

test("window accumulator rejects trades outside its window", () => {
  const window = new WindowAccumulator(W0, W0 + 60_000);
  assert.throws(() => window.add(binance({ a: 1, T: W0 + 60_000 })), RangeError);
});
