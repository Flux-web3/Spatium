import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LIQUIDITY_POLICIES,
  qualifyLiquidity,
  unverifiedLiquidityAssessment
} from "../../packages/research/dist/index.js";

const NOW = 1_800_000_000_000;
const deepBook = {
  timestampMs: NOW - 250,
  bids: [{ price: "99.98", quantity: "600" }, { price: "98.90", quantity: "0.01" }],
  asks: [{ price: "100.02", quantity: "600" }, { price: "101.10", quantity: "0.01" }]
};
const basic = {
  marketType: "spot",
  turnover24hUsdt: "30000000",
  turnover30mUsdt: "600000",
  alertWindowMinutes: 30,
  orderBook: deepBook,
  assessedAtMs: NOW
};

test("[LQ-01] spot Tier A requires preferred turnover, preferred spread and two-sided preferred depth", () => {
  const result = qualifyLiquidity(basic);
  assert.equal(result.status, "assessed");
  assert.equal(result.liquidityTier, "A");
  assert.equal(result.tradeabilityStatus, "qualified");
  assert.equal(result.midPrice, "100");
  assert.equal(result.spreadPct, "0.04");
  assert.ok(Number(result.bidDepth1PctUsdt) >= 25_000);
  assert.ok(Number(result.askDepth1PctUsdt) >= 25_000);
  assert.deepEqual(result.flags, []);
});

test("[LQ-02] a market meeting minimums but not preferred thresholds is Tier B", () => {
  const result = qualifyLiquidity({
    ...basic,
    turnover24hUsdt: "6000000",
    turnover30mUsdt: "150000",
    orderBook: {
      timestampMs: NOW - 100,
      bids: [{ price: "99.93", quantity: "150" }, { price: "98.90", quantity: "0.01" }],
      asks: [{ price: "100.07", quantity: "150" }, { price: "101.10", quantity: "0.01" }]
    }
  });
  assert.equal(result.liquidityTier, "B");
  assert.equal(result.tradeabilityStatus, "qualified");
  assert.ok(Number(result.spreadPct) > 0.1);
  assert.ok(Number(result.spreadPct) <= 0.2);
});

test("[LQ-03] a thin ask side caps the tier at C despite strong turnover and bid depth", () => {
  const result = qualifyLiquidity({
    ...basic,
    orderBook: {
      timestampMs: NOW - 100,
      bids: [{ price: "99.98", quantity: "600" }, { price: "98.90", quantity: "0.01" }],
      asks: [{ price: "100.02", quantity: "20" }, { price: "101.10", quantity: "0.01" }]
    }
  });
  assert.equal(result.liquidityTier, "C");
  assert.ok(result.flags.includes("THIN_ASK_DEPTH"));
  assert.ok(!result.flags.includes("THIN_BID_DEPTH"));
});

test("[LQ-04] spot and linear perpetual apply distinct turnover and spread policy", () => {
  const spot = qualifyLiquidity({
    ...basic,
    turnover24hUsdt: "8000000",
    turnover30mUsdt: "100000",
    orderBook: {
      timestampMs: NOW - 100,
      bids: [{ price: "99.90", quantity: "500" }, { price: "98.90", quantity: "0.01" }],
      asks: [{ price: "100.10", quantity: "500" }, { price: "101.10", quantity: "0.01" }]
    }
  });
  const perpetual = qualifyLiquidity({
    ...basic,
    marketType: "linear_perpetual",
    turnover24hUsdt: "8000000",
    turnover30mUsdt: "200000",
    orderBook: {
      timestampMs: NOW - 100,
      bids: [{ price: "99.90", quantity: "500" }, { price: "98.90", quantity: "0.01" }],
      asks: [{ price: "100.10", quantity: "500" }, { price: "101.10", quantity: "0.01" }]
    }
  });
  assert.equal(spot.liquidityTier, "B");
  assert.equal(perpetual.liquidityTier, "C");
  assert.ok(perpetual.flags.includes("LOW_24H_TURNOVER"));
  assert.ok(!perpetual.flags.includes("LOW_30M_TURNOVER"));
  assert.equal(DEFAULT_LIQUIDITY_POLICIES.spot.maxSpreadPct, "0.20");
  assert.equal(DEFAULT_LIQUIDITY_POLICIES.linear_perpetual.maxSpreadPct, "0.15");
});

test("[LQ-05] current 30m activity floor applies independently of the alert comparison interval", () => {
  const result = qualifyLiquidity({
    ...basic,
    turnover24hUsdt: "8000000",
    turnover30mUsdt: "0",
    alertWindowMinutes: 60
  });
  assert.equal(result.liquidityTier, "C");
  assert.ok(result.flags.includes("LOW_30M_TURNOVER"));
});

test("[LQ-06] baseline anomalies remain separate from liquidity tier and restrict tradeability qualification", () => {
  const result = qualifyLiquidity({
    ...basic,
    baselineQualityFlags: ["SPARSE_HISTORY", "LOW_BASELINE_ANOMALY"]
  });
  assert.equal(result.liquidityTier, "B", "baseline anomalies prevent a highest tier classification");
  assert.equal(result.tradeabilityStatus, "restricted");
  assert.deepEqual(result.baselineQualityFlags, ["SPARSE_HISTORY", "LOW_BASELINE_ANOMALY"]);
});

test("[LQ-07] stale or future-dated books fail closed as unverified", () => {
  const stale = qualifyLiquidity({
    ...basic,
    orderBook: { ...deepBook, timestampMs: NOW - 5001 }
  });
  assert.equal(stale.status, "unverified");
  assert.equal(stale.liquidityTier, null);
  assert.ok(stale.flags.includes("STALE_BOOK"));
  const future = qualifyLiquidity({
    ...basic,
    orderBook: { ...deepBook, timestampMs: NOW + 1 }
  });
  assert.equal(future.status, "unverified");
  assert.ok(future.flags.includes("FUTURE_BOOK_TIMESTAMP"));
});

test("[LQ-08] slippage walks both sides and reports incomplete fills instead of extrapolating", () => {
  const book = {
    timestampMs: NOW - 100,
    bids: [{ price: "99.98", quantity: "50" }, { price: "98.90", quantity: "0.01" }],
    asks: [{ price: "100.02", quantity: "50" }, { price: "101.10", quantity: "0.01" }]
  };
  const result = qualifyLiquidity({ ...basic, orderBook: book });
  assert.equal(result.buySlippage[0].status, "filled", "$500 buy fills");
  assert.equal(result.sellSlippage[0].status, "filled", "$500 sell fills");
  assert.equal(result.buySlippage[0].averageFillPrice, "100.02");
  assert.equal(result.sellSlippage[0].averageFillPrice, "99.98");
  assert.equal(result.buySlippage[0].slippagePctVsMid, "0.02");
  assert.equal(result.sellSlippage[0].slippagePctVsMid, "0.02");
  assert.equal(result.buySlippage[3].status, "insufficient_depth");
  assert.equal(result.sellSlippage[3].status, "insufficient_depth");
  assert.equal(result.buySlippage[3].averageFillPrice, null);
  assert.equal(result.buySlippage[3].slippagePctVsMid, null);
});

test("[LQ-09] absent entitlement is explicit and cannot produce an assumed Tier A/B", () => {
  const result = unverifiedLiquidityAssessment("ORDERBOOK_ENTITLEMENT_NOT_APPROVED", undefined, ["SPARSE_HISTORY"]);
  assert.equal(result.status, "unverified");
  assert.equal(result.tradeabilityStatus, "unverified");
  assert.equal(result.liquidityTier, null);
  assert.deepEqual(result.flags, ["ORDERBOOK_ENTITLEMENT_NOT_APPROVED"]);
});

test("[LQ-10] malformed or unsorted books do not generate a liquidity tier", () => {
  const result = qualifyLiquidity({
    ...basic,
    orderBook: {
      timestampMs: NOW - 100,
      bids: [{ price: "99.90", quantity: "10" }, { price: "99.95", quantity: "10" }, { price: "98.90", quantity: "0.01" }],
      asks: [{ price: "100.02", quantity: "10" }, { price: "101.10", quantity: "0.01" }]
    }
  });
  assert.equal(result.status, "unverified");
  assert.equal(result.liquidityTier, null);
  assert.ok(result.flags.includes("INVALID_OR_INCOMPLETE_BOOK"));
});
