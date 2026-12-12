import assert from "node:assert/strict";
import test from "node:test";

import { CandleRepository } from "../../packages/persistence/dist/index.js";

function repoWithQueryCounter() {
  let calls = 0;
  const repository = new CandleRepository({
    query: async () => {
      calls += 1;
      throw new Error("database should not be reached");
    }
  });
  return { repository, calls: () => calls };
}

test("schema-disallowed trade intervals cannot create persisted candle series", async () => {
  for (const timeframe of ["10m", "30m", "45m"]) {
    const { repository, calls } = repoWithQueryCounter();
    await assert.rejects(
      () => repository.ensureSeries({
        venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe
      }, "exchange_rest", "binance", "https://api.binance.com/api/v3/klines"),
      /current production schema does not allow this interval/u
    );
    assert.equal(calls(), 0, timeframe + " must be rejected before SQL");
  }
});

test("schema-disallowed trade intervals cannot be inserted into a persisted candle series", async () => {
  for (const timeframe of ["10m", "30m", "45m"]) {
    const { repository, calls } = repoWithQueryCounter();
    const series = {
      seriesId: "not-persisted",
      key: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe },
      sourceKind: "exchange_rest",
      provider: "binance",
      sourceEndpoint: "https://api.binance.com/api/v3/klines",
      entitlementId: null,
      purpose: "private_historical_research",
      collectionEnabled: false,
      forwardEvaluationEnabled: false,
      lastSuccessAtMs: null,
      lastError: null,
      lastErrorAtMs: null
    };
    await assert.rejects(
      () => repository.insertCandles(series, [], "fixture", Date.UTC(2026, 0, 1)),
      /current production schema does not allow this interval/u
    );
    assert.equal(calls(), 0, timeframe + " must be rejected before SQL");
  }
});
