import assert from "node:assert/strict";
import test from "node:test";

import {
  BinanceFundingHistoryClient,
  parseBinanceFundingHistory
} from "../../packages/exchange-adapters/dist/index.js";

const START = Date.UTC(2026, 0, 1);
const END = START + 24 * 60 * 60_000;
const NOW = END + 60_000;

const rows = [
  { symbol: "BTCUSDT", fundingTime: START + 8 * 60 * 60_000, fundingRate: "0.00010000", markPrice: "90000.00", rateType: "Regular" },
  { symbol: "BTCUSDT", fundingTime: START + 16 * 60 * 60_000, fundingRate: "-0.00005000", markPrice: "90100.00", rateType: "Regular" },
  { symbol: "BTCUSDT", fundingTime: END, fundingRate: "0.00002500", markPrice: "90200.00" }
];

test("Binance USD-M funding parser preserves ascending regular settlements and page hash", () => {
  const page = parseBinanceFundingHistory(rows, "BTCUSDT", START, END, NOW);
  assert.deepEqual(page.rates.map(rate => [rate.fundingTimeMs, rate.rate]), [
    [START + 8 * 60 * 60_000, "0.0001"],
    [START + 16 * 60 * 60_000, "-0.00005"],
    [END, "0.000025"]
  ]);
  assert.deepEqual(page.rates.map(rate => rate.markPrice), ["90000", "90100", "90200"]);
  assert.match(page.pageHash, /^[0-9a-f]{64}$/u);
  assert.equal(page.fetchedAtMs, NOW);
  assert.equal(page.startTimeMs, START);
  assert.equal(page.endTimeMs, END);
});

test("Binance USD-M funding parser rejects special rates, wrong symbols, invalid times and descending order", () => {
  assert.throws(() => parseBinanceFundingHistory([
    { ...rows[0], rateType: "Special" }
  ], "BTCUSDT", START, END, NOW), /Special rates/);
  assert.throws(() => parseBinanceFundingHistory([
    { ...rows[0], symbol: "ETHUSDT" }
  ], "BTCUSDT", START, END, NOW), /symbol mismatch/);
  assert.throws(() => parseBinanceFundingHistory([
    { ...rows[0], fundingTime: END + 1 }
  ], "BTCUSDT", START, END, NOW), /out-of-request/);
  assert.throws(() => parseBinanceFundingHistory([
    rows[1], rows[0]
  ], "BTCUSDT", START, END, NOW), /ascending timestamp order/);
  assert.throws(() => parseBinanceFundingHistory([
    { ...rows[0], fundingRate: "1e-4" }
  ], "BTCUSDT", START, END, NOW), /plain signed decimal/);
  assert.throws(() => parseBinanceFundingHistory([
    { ...rows[0], markPrice: "0" }
  ], "BTCUSDT", START, END, NOW), /markPrice must be positive/);
  assert.throws(() => parseBinanceFundingHistory([
    { ...rows[0], markPrice: "1e3" }
  ], "BTCUSDT", START, END, NOW), /plain non-negative decimal/);
});

test("Binance USD-M funding parser de-duplicates identical timestamp rows and refuses conflicting rates", () => {
  const identical = parseBinanceFundingHistory([rows[0], rows[0]], "BTCUSDT", START, END, NOW);
  assert.equal(identical.rates.length, 1);
  assert.throws(() => parseBinanceFundingHistory([
    rows[0], { ...rows[0], fundingRate: "-0.0001" }
  ], "BTCUSDT", START, END, NOW), /Conflicting Binance funding rate/);
});

test("Binance USD-M funding client uses the public fapi endpoint and bounded 1,000-row paging", async () => {
  const calls = [];
  let now = NOW;
  const client = new BinanceFundingHistoryClient({
    now: () => now,
    sleep: async milliseconds => { now += milliseconds; },
    minRequestIntervalMs: 3_100,
    httpClient: { getJson: async (...args) => { calls.push(args); return rows; } }
  });
  const page = await client.fetchPage("BTCUSDT", START, END, 1_000);
  assert.equal(page.rates.length, 3);
  assert.deepEqual(calls[0], [
    "https://fapi.binance.com", "/fapi/v1/fundingRate",
    { symbol: "BTCUSDT", startTime: String(START), endTime: String(END), limit: "1000" }
  ]);
  await client.fetchPage("BTCUSDT", START, END, 1_000);
  assert.equal(calls.length, 2);
  await assert.rejects(() => client.fetchPage("BTCUSDT", START, END, 1_001), /1\.\.1000/);
});
