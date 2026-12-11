import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import {
  BybitTradeArchiveClient, parseBybitTradeArchiveCsv,
  BybitFundingHistoryClient, parseBybitFundingHistory
} from "../../packages/exchange-adapters/dist/index.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);
const spot = { venue: "bybit", productType: "spot", symbol: "BTCUSDT", timeframe: "1m" };
const linear = { venue: "bybit", productType: "linear_perpetual", symbol: "BTCUSDT", timeframe: "1m" };

test("Bybit Spot trade CSV deterministically aggregates exact OHLCV and RPI flags", () => {
  const csv = [
    "id,timestamp,price,volume,side,rpi",
    "1001," + (T0 + 1_000) + ",100,1,buy,0",
    "1002," + (T0 + 2_000) + ",101,2,sell,1",
    "1003," + (T0 + 61_000) + ",102,1,buy,0"
  ].join("\n");
  const report = parseBybitTradeArchiveCsv(csv, spot, "2026-01-01", T0 + DAY, "source:fixture");
  assert.equal(report.totalRows, 3);
  assert.equal(report.validTrades, 3);
  assert.equal(report.invalidRows, 0);
  assert.equal(report.rpiTrades, 1);
  assert.equal(report.rpiUnreportedTrades, 0);
  assert.equal(report.candles.length, 2);
  assert.deepEqual(
    { open: report.candles[0].open, high: report.candles[0].high, low: report.candles[0].low,
      close: report.candles[0].close, base: report.candles[0].baseVolume, quote: report.candles[0].quoteVolume,
      trades: report.candles[0].tradeCount },
    { open: "100", high: "101", low: "100", close: "101", base: "3", quote: "302", trades: 2 }
  );
});

test("Bybit linear archive uses fractional-second ordering and validates base/quote notionals", () => {
  const csv = [
    "timestamp,symbol,side,size,price,tickDirection,trdMatchID,grossValue,homeNotional,foreignNotional,RPI",
    "1767225600.100000000,BTCUSDT,Buy,1,100,PlusTick,id-a,100,1,100,0",
    "1767225600.200000000,BTCUSDT,Sell,2,101,MinusTick,id-b,202,2,202,1"
  ].join("\n");
  const report = parseBybitTradeArchiveCsv(csv, linear, "2026-01-01", T0 + DAY, "source:fixture");
  assert.equal(report.validTrades, 2);
  assert.equal(report.invalidRows, 0);
  assert.equal(report.candles.length, 1);
  assert.equal(report.candles[0].open, "100");
  assert.equal(report.candles[0].close, "101");
  assert.equal(report.candles[0].baseVolume, "3");
  assert.equal(report.candles[0].quoteVolume, "302");
  assert.equal(report.candles[0].tradeCount, 2);
  assert.equal(report.rpiTrades, 1);
});

test("Bybit Spot same-millisecond trades use daily sequential IDs for deterministic execution order", () => {
  // Deliberately reverse source rows: archive IDs provide the within-millisecond order.
  const csv = [
    "id,timestamp,price,volume,side,rpi",
    "1002," + (T0 + 1_000) + ",101,1,sell,0",
    "1001," + (T0 + 1_000) + ",100,1,buy,0",
    "1001," + (T0 + 1_000) + ",100,1,buy,0"
  ].join("\n");
  const report = parseBybitTradeArchiveCsv(csv, spot, "2026-01-01", T0 + DAY, "source:fixture");
  assert.equal(report.adjacentDuplicateRows, 1);
  assert.equal(report.boundaryTimestampAmbiguities, 0);
  assert.equal(report.candles.length, 1);
  assert.equal(report.candles[0].open, "100");
  assert.equal(report.candles[0].close, "101");
  assert.equal(report.candles[0].high, "101");
  assert.equal(report.candles[0].low, "100");
  assert.equal(report.candles[0].baseVolume, "2");
  assert.equal(report.candles[0].quoteVolume, "201");
});
test("Bybit linear trades with different prices at an identical nanosecond timestamp remain ambiguous", () => {
  const csv = [
    "timestamp,symbol,side,size,price,tickDirection,trdMatchID,grossValue,homeNotional,foreignNotional,RPI",
    "1767225600.100000000,BTCUSDT,Buy,1,100,PlusTick,id-a,100,1,100,0",
    "1767225600.100000000,BTCUSDT,Sell,1,101,MinusTick,id-b,101,1,101,0"
  ].join("\n");
  const report = parseBybitTradeArchiveCsv(csv, linear, "2026-01-01", T0 + DAY, "source:fixture");
  assert.equal(report.boundaryTimestampAmbiguities, 1);
  assert.equal(report.candles.length, 0);
});


test("Bybit trade archive client streams gzip, hashes compressed source and uses venue archive path", async () => {
  const csv = [
    "id,timestamp,price,volume,side,rpi",
    "1001," + (T0 + 1_000) + ",100,1,buy,0"
  ].join("\n");
  const compressed = gzipSync(Buffer.from(csv));
  const digest = createHash("sha256").update(compressed).digest("hex");
  const calls = [];
  const client = new BybitTradeArchiveClient({
    now: () => T0 + DAY,
    fetchImpl: async url => { calls.push(String(url)); return new Response(compressed, { status: 200 }); }
  });
  const report = await client.fetchDay(spot, "2026-01-01", T0 + DAY);
  assert.equal(report.archiveSha256, digest);
  assert.equal(report.compressedBytes, compressed.length);
  assert.equal(report.validTrades, 1);
  assert.equal(calls[0], "https://public.bybit.com/spot/BTCUSDT/BTCUSDT_2026-01-01.csv.gz");
});

test("Bybit funding parser validates scope, preserves signed rates and sorts timestamps", () => {
  const end = T0 + DAY;
  const payload = { retCode: 0, result: { category: "linear", list: [
    { symbol: "BTCUSDT", fundingRate: "-0.0002", fundingRateTimestamp: String(T0 + 16_000) },
    { symbol: "BTCUSDT", fundingRate: "0.0001", fundingRateTimestamp: String(T0 + 8_000) }
  ] } };
  const page = parseBybitFundingHistory(payload, "BTCUSDT", end, end);
  assert.deepEqual(page.rates.map(x => x.fundingTimeMs), [T0 + 8_000, T0 + 16_000]);
  assert.deepEqual(page.rates.map(x => x.rate), ["0.0001", "-0.0002"]);
  assert.match(page.pageHash, /^[a-f0-9]{64}$/u);
  assert.throws(() => parseBybitFundingHistory(payload, "ETHUSDT", end, end), /symbol mismatch/);
  assert.throws(() => parseBybitFundingHistory({ retCode: 10001, result: { category: "linear", list: [] } }, "BTCUSDT", end, end), /retCode/);
});
test("Bybit gzip archive retries with a fresh abort signal after a network failure", async () => {
  const csv = [
    "id,timestamp,price,volume,side,rpi",
    "1001," + (T0 + 1_000) + ",100,1,buy,0"
  ].join("\n");
  const compressed = gzipSync(Buffer.from(csv));
  const signals = [];
  let attempts = 0;
  const client = new BybitTradeArchiveClient({
    now: () => T0 + DAY,
    minRequestIntervalMs: 0,
    sleep: async () => undefined,
    maxAttempts: 2,
    fetchImpl: async (_url, init) => {
      signals.push(init.signal);
      attempts += 1;
      if (attempts === 1) throw new TypeError("temporary network failure");
      return new Response(compressed, { status: 200 });
    }
  });
  const result = await client.fetchDay(spot, "2026-01-01", T0 + DAY);
  assert.equal(result.validTrades, 1);
  assert.equal(attempts, 2);
  assert.notEqual(signals[0], signals[1], "each attempt must have its own AbortController");
});


test("Bybit funding client paginates with endTime only and enforces the 200-row maximum", async () => {
  const end = T0 + DAY;
  const calls = [];
  const payload = { retCode: 0, result: { category: "linear", list: [
    { symbol: "BTCUSDT", fundingRate: "0.0001", fundingRateTimestamp: String(T0) }
  ] } };
  const httpClient = { getJson: async (...args) => { calls.push(args); return payload; } };
  const client = new BybitFundingHistoryClient({ httpClient, now: () => end });
  const page = await client.fetchPage("BTCUSDT", end, 200);
  assert.equal(page.rates.length, 1);
  assert.deepEqual(calls[0], [
    "https://api.bybit.com", "/v5/market/funding/history",
    { category: "linear", symbol: "BTCUSDT", endTime: String(end), limit: "200" }
  ]);
  await assert.rejects(() => client.fetchPage("BTCUSDT", end, 201), /1\.\.200/);
});
