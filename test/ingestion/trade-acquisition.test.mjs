import assert from "node:assert/strict";
import test from "node:test";
import { TradeCandleAcquirer } from "../../packages/ingestion/dist/index.js";

const baseSeries = timeframe => ({
  seriesId: "series-1",
  key: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe },
  sourceKind: "exchange_rest",
  collectionEnabled: true
});

test("trade acquirer rejects 1m and pre-aggregated candle collection before delegation", async () => {
  let calls = 0;
  const acquirer = new TradeCandleAcquirer({ collect: async () => { calls += 1; return { status: "completed" }; } });
  for (const timeframe of ["1m", "10m", "15m", "30m", "45m", "1h"]) {
    await assert.rejects(() => acquirer.collectBaseSeries(baseSeries(timeframe)), /only the 5m canonical source/u);
  }
  assert.equal(calls, 0);
});

test("trade acquirer delegates only 5m collection to the rights-gated collector", async () => {
  const calls = [];
  const acquirer = new TradeCandleAcquirer({ collect: async (series, range) => {
    calls.push({ series, range });
    return {
      seriesId: series.seriesId, status: "refused_rights", pages: 0, received: 0,
      inserted: 0, identicalDuplicates: 0, conflicts: 0, rejected: 0,
      invalidInResponse: 0, openCandlesSkipped: 0, fromMs: null,
      lastClosedOpenTimeMs: null, error: "provider permission not approved"
    };
  } });
  const result = await acquirer.collectBaseSeries(baseSeries("5m"), { mode: "historical" });
  assert.equal(result.status, "refused_rights");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].series.key.timeframe, "5m");
  assert.equal(calls[0].range.mode, "historical");
});
