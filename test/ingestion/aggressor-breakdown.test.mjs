// Stage 7 market-data audit regression (gap G1/G2): the one-minute aggregate
// keeps the exact known aggressor sides when some trades are unclassified,
// retains the unknown part separately, and counts discarded duplicates.
import assert from "node:assert/strict";
import test from "node:test";

import { MappingAggregator, WindowAccumulator } from "../../packages/ingestion/dist/index.js";
import { parseBinanceAggregateTrade } from "../../packages/exchange-adapters/dist/index.js";
import { binanceAggTrade, identity } from "../helpers/fakes.mjs";

const W0 = 1_767_225_600_000;
const id = identity();
const series = { mappingId: "m-1", venue: id.venue, productType: id.productType, venueInstrumentId: id.venueInstrumentId,
  canonicalInstrumentId: id.canonicalInstrumentId, quoteAsset: id.quoteAsset, mappingVersion: id.mappingVersion };

const binance = t => parseBinanceAggregateTrade(binanceAggTrade(t), { identity: id, receivedAtMs: t.T + 10 });
const unknownSide = t => ({ ...binance(t), aggressor: { status: "unknown", reason: "semantics_unverified" } });

test("Binance buyer-is-maker: m=true is SELL aggression, m=false is BUY aggression (never inverted)", () => {
  assert.deepEqual(binance({ a: 1, T: W0, p: "100", q: "1", m: true }).aggressor, { status: "known", side: "seller", source: "reconstructed_from_buyer_is_maker" });
  assert.deepEqual(binance({ a: 2, T: W0, p: "100", q: "1", m: false }).aggressor, { status: "known", side: "buyer", source: "reconstructed_from_buyer_is_maker" });
});

test("partial aggressor classification keeps known sides and the unknown remainder exactly; legacy taker columns stay complete-only", () => {
  const agg = new MappingAggregator(series);
  agg.initialise(W0);
  agg.addTrade(binance({ a: 1, T: W0 + 1_000, p: "100", q: "2", m: false }));   // buy 200
  agg.addTrade(binance({ a: 2, T: W0 + 2_000, p: "101", q: "1", m: true }));    // sell 101
  agg.addTrade(unknownSide({ a: 3, T: W0 + 3_000, p: "99.5", q: "0.5", m: false })); // unknown 49.75
  const r = agg.finalizeNext({ state: "complete", coveredDurationMs: 60_000, reasons: [] });
  assert.equal(r.quoteTurnover, "350.75");
  assert.equal(r.aggressorClassificationStatus, "partial");
  assert.deepEqual([r.aggressorBuyQuoteTurnover, r.aggressorSellQuoteTurnover, r.aggressorUnknownQuoteTurnover], ["200", "101", "49.75"]);
  assert.deepEqual([r.aggressorBuyTradeCount, r.aggressorSellTradeCount, r.aggressorUnknownTradeCount], [1, 1, 1]);
  assert.equal(r.takerBuyQuoteTurnover, null, "legacy complete-only column");
  assert.equal(r.takerSellQuoteTurnover, null);
  assert.ok(r.qualityReasons.includes("aggressor_partially_unknown"));
  assert.equal(r.coverageState, "degraded", "a partially unknown window is never 'complete'");
});

test("complete classification: breakdown equals the legacy taker columns; empty covered window is a measured zero", () => {
  const agg = new MappingAggregator(series);
  agg.initialise(W0);
  agg.addTrade(binance({ a: 1, T: W0 + 1_000, p: "10", q: "3", m: false }));
  const r = agg.finalizeNext({ state: "complete", coveredDurationMs: 60_000, reasons: [] });
  assert.equal(r.aggressorClassificationStatus, "complete");
  assert.equal(r.aggressorBuyQuoteTurnover, r.takerBuyQuoteTurnover);
  assert.equal(r.aggressorSellQuoteTurnover, "0");
  assert.equal(r.aggressorUnknownQuoteTurnover, "0");
  const empty = agg.finalizeNext({ state: "complete", coveredDurationMs: 60_000, reasons: [] });
  assert.deepEqual([empty.aggressorClassificationStatus, empty.aggressorBuyQuoteTurnover, empty.aggressorUnknownTradeCount], ["complete", "0", 0]);
});

test("unavailable window reports no breakdown (never zero); duplicates are counted, never double-counted", () => {
  const agg = new MappingAggregator(series);
  agg.initialise(W0);
  const none = agg.finalizeNext({ state: "unavailable", coveredDurationMs: 0, reasons: ["feed_down"] });
  assert.deepEqual([none.aggressorClassificationStatus, none.aggressorBuyQuoteTurnover, none.aggressorBuyTradeCount], ["not_reported", null, null]);
  const w = new WindowAccumulator(W0, W0 + 60_000);
  const t = binance({ a: 9, T: W0 + 5, p: "2", q: "1", m: false });
  assert.equal(w.add(t), true);
  assert.equal(w.add(t), false);
  assert.equal(w.add(t), false);
  const s = w.summarise();
  assert.equal(s.duplicateEventCount, 2);
  assert.equal(s.tradeCount, 1);
  assert.equal(s.aggressorBuyQuoteTurnover, "2");
});

test("all-unknown window: entire turnover is unknown, buy and sell are zero (not allocated)", () => {
  const w = new WindowAccumulator(W0, W0 + 60_000);
  w.add(unknownSide({ a: 1, T: W0 + 1, p: "5", q: "2", m: false }));
  w.add(unknownSide({ a: 2, T: W0 + 2, p: "5", q: "1", m: true }));
  const s = w.summarise();
  assert.deepEqual([s.aggressorClassificationStatus, s.aggressorBuyQuoteTurnover, s.aggressorSellQuoteTurnover, s.aggressorUnknownQuoteTurnover], ["partial", "0", "0", "15"]);
});
