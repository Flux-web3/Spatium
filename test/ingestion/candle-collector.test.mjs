import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import test from "node:test";

import { PublicRestError, CryptoDataDownloadApiClient, parseBinanceCandlePage, parseBinanceKlineCsv, parseCryptoDataDownloadApiResponse, parseCryptoDataDownloadCsv, parseBybitCandlePage, BinanceVisionArchiveClient } from "../../packages/exchange-adapters/dist/index.js";
import { CandleCollector, assessCandleFreshness, lastClosedOpenTime } from "../../packages/ingestion/dist/index.js";
import { FakeClock } from "../helpers/fakes.mjs";

const H = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);
const key = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };

function binanceRow(openTime, close = "100", extra = {}) {
  return [openTime, "99", extra.high ?? "101", "98", close, "10", openTime + H - 1, "1000", 5, "1", "1", "0"];
}


function zipCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function makeZip(filename, content) {
  const name = Buffer.from(filename), raw = Buffer.from(content), compressed = deflateRawSync(raw), crc = zipCrc32(raw);
  const local = Buffer.alloc(30 + name.length + compressed.length);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(name.length, 26); name.copy(local, 30); compressed.copy(local, 30 + name.length);
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(name.length, 28); name.copy(central, 46);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(central.length, 12); eocd.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, eocd]);
}
test("Binance Vision archive client verifies SHA-256 and extracts the single CSV", async () => {
  const filename = "BTCUSDT-1d-2026-01.zip";
  const csv = "1767225600000,100,101,99,100,5,1767311999999,500,10,2,200,0\\n";
  const zip = makeZip("BTCUSDT-1d-2026-01.csv", csv);
  const digest = createHash("sha256").update(zip).digest("hex"), calls = [];
  const client = new BinanceVisionArchiveClient({ fetchImpl: async url => {
    calls.push(String(url));
    return String(url).endsWith(".CHECKSUM") ? new Response(digest + "  " + filename, { status: 200 }) : new Response(zip, { status: 200 });
  }});
  const archive = await client.fetchMonthlyKlines({ venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1d" }, 2026, 1);
  assert.equal(archive.csv, csv); assert.equal(archive.archiveSha256, digest);
  assert.equal(calls[0], "https://data.binance.vision/data/spot/monthly/klines/BTCUSDT/1d/" + filename);
  assert.equal(calls[1], calls[0] + ".CHECKSUM");
});
test("Binance Vision archive client rejects checksum mismatch and non-Binance series", async () => {
  const zip = makeZip("BTCUSDT-1d-2026-01.csv", "x\\n");
  const client = new BinanceVisionArchiveClient({ fetchImpl: async url =>
    String(url).endsWith(".CHECKSUM") ? new Response("0".repeat(64) + "  BTCUSDT-1d-2026-01.zip", { status: 200 }) : new Response(zip, { status: 200 })
  });
  await assert.rejects(() => client.fetchMonthlyKlines({ venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1d" }, 2026, 1), /checksum mismatch/);
  await assert.rejects(() => client.fetchMonthlyKlines({ venue: "bybit", productType: "spot", symbol: "BTCUSDT", timeframe: "1d" }, 2026, 1), /requires a Binance series/);
});

test("Binance kline page: closed candles only, malformed rows rejected, sorted and de-duplicated", () => {
  const rows = [binanceRow(T0 + H), binanceRow(T0), binanceRow(T0), binanceRow(T0 + 2 * H, "100", { high: "50" }),
    [T0 + 3 * H, "1", "1", "1", "1", "1", T0 + 3 * H + 5, "1", 1], binanceRow(T0 + 4 * H)];
  const page = parseBinanceCandlePage(rows, key, T0 + 4 * H + 10, "test");
  assert.deepEqual(page.closed.map(c => c.openTimeMs), [T0, T0 + H]);
  assert.equal(page.duplicatesInResponse, 1);
  assert.equal(page.openCandlesSkipped, 1, "the still-open current candle is never final");
  assert.deepEqual(page.invalid.map(i => i.reason.split(":")[0]).sort(), ["invalid", "unexpected_close_time"]);
  const conflicting = parseBinanceCandlePage([binanceRow(T0), binanceRow(T0, "100.5")], key, T0 + 10 * H, "t");
  assert.deepEqual(conflicting.invalid.map(i => i.reason), ["conflicting_duplicate_in_response"]);
  assert.throws(() => parseBinanceCandlePage([], { ...key, venue: "bybit" }, 0, "t"), RangeError);
});

test("Bybit kline page: newest-first rows normalised, no trade count invented", () => {
  const bybit = { ...key, venue: "bybit", productType: "linear_perpetual" };
  const page = parseBybitCandlePage({ retCode: 0, result: { category: "linear", symbol: "BTCUSDT", list: [
    [String(T0 + H), "100", "102", "99", "101", "3", "300"], [String(T0), "99", "101", "98", "100", "2", "200"]
  ] } }, bybit, T0 + 5 * H, "test");
  assert.deepEqual(page.closed.map(c => c.openTimeMs), [T0, T0 + H]);
  assert.equal(page.closed[0].tradeCount, null);
  assert.equal(page.closed[0].quoteVolume, "200");
  assert.throws(() => parseBybitCandlePage({ retCode: 0, result: { category: "spot", symbol: "BTCUSDT", list: [] } }, bybit, 0, "t"), TypeError);
});

test("CryptoDataDownload CSV validates symbol, UTC time and base/quote volume fields", () => {
  const csv = [
    "Unix Timestamp,Date,Symbol,Open,High,Low,Close,Volume (Crypto),Volume Base Ccy,Trade Count",
    `${T0 / 1000},2026-01-01 00:00:00,BTC/USDT,99,101,98,100,10,1000,5`,
    `${(T0 + H) / 1000},2026-01-01 01:00:00,BTCUSDT,100,102,99,101,3,301.5,7`
  ].join("\n");
  const page = parseCryptoDataDownloadCsv(csv, key, T0 + 3 * H, "cryptodatadownload:test");
  assert.deepEqual(page.closed.map(c => c.openTimeMs), [T0, T0 + H]);
  assert.equal(page.closed[0].baseVolume, "10");
  assert.equal(page.closed[0].quoteVolume, "1000");
  assert.equal(page.closed[0].tradeCount, 5);

  const wrongSymbol = parseCryptoDataDownloadCsv(
    "Unix Timestamp,Date,Symbol,Open,High,Low,Close,Volume (Crypto),Volume Base Ccy,Trade Count\n" +
    `${T0 / 1000},2026-01-01 00:00:00,ETH/USDT,99,101,98,100,10,1000,5`,
    key, T0 + 2 * H, "cryptodatadownload:test"
  );
  assert.deepEqual(wrongSymbol.invalid.map(row => row.reason), ["symbol_mismatch"]);

  const wrongDate = parseCryptoDataDownloadCsv(
    "Unix Timestamp,Date,Symbol,Open,High,Low,Close,Volume (Crypto),Volume Base Ccy,Trade Count\n" +
    `${T0 / 1000},2026-01-02 00:00:00,BTCUSDT,99,101,98,100,10,1000,5`,
    key, T0 + 2 * H, "cryptodatadownload:test"
  );
  assert.deepEqual(wrongDate.invalid.map(row => row.reason), ["date_timestamp_mismatch"]);

  const micro = "Unix Timestamp,Date,Symbol,Open,High,Low,Close,Volume (Crypto),Volume Base Ccy,Trade Count\n" +
    `${T0 * 1_000_000},2026-01-01 00:00:00,BTCUSDT,99,101,98,100,10,1000,5`;
  assert.equal(parseCryptoDataDownloadCsv(micro, key, T0 + 2 * H, "cryptodatadownload:test").closed[0].openTimeMs, T0);
  assert.throws(() => parseCryptoDataDownloadCsv(csv, { ...key, venue: "bybit" }, T0 + 3 * H, "x"), RangeError);
  assert.throws(() => parseCryptoDataDownloadCsv(csv, { ...key, productType: "linear_perpetual", symbol: "BTCUSD" }, T0 + 3 * H, "x"), RangeError);
});

test("CryptoDataDownload legacy URL preamble and unix/asset-volume headers are supported", () => {
  const legacy = [
    "https://www.cryptodatadownload.com/cdd/Binance_BTCUSDT_d.csv",
    "unix,date,symbol,open,high,low,close,Volume BTC,Volume USDT,tradecount",
    `${T0 / 1000},2026-01-01 00:00:00,BTC/USDT,99,101,98,100,10,1000,5`,
    `${(T0 + H) / 1000},2026-01-01 01:00:00,BTCUSDT,100,102,99,101,3,301.5,7`
  ].join("\n");
  const page = parseCryptoDataDownloadCsv(legacy, key, T0 + 3 * H, "cryptodatadownload:legacy");
  assert.deepEqual(page.closed.map(c => c.openTimeMs), [T0, T0 + H]);
  assert.equal(page.closed[0].baseVolume, "10");
  assert.equal(page.closed[0].quoteVolume, "1000");
  assert.equal(page.closed[1].tradeCount, 7);
  const missingBase = [
    "https://www.cryptodatadownload.com/cdd/Binance_BTCUSDT_d.csv",
    "unix,date,symbol,open,high,low,close,Volume BTC,Volume USDT,tradecount",
    `${T0 / 1000},2026-01-01 00:00:00,BTCUSDT,99,101,98,100,,1000,5`
  ].join("\n");
  assert.deepEqual(
    parseCryptoDataDownloadCsv(missingBase, key, T0 + 2 * H, "x").invalid.map(row => row.reason),
    ["missing_field"]
  );
  assert.throws(() => parseCryptoDataDownloadCsv(
    "https://example.invalid/file.csv\nnot,a,valid,schema\n1,2,3", key, T0 + 2 * H, "x"
  ), /schema header not found/);
});

test("CryptoDataDownload API JSON maps unix/volume_from into canonical Binance candles", () => {
  const body = JSON.stringify({ result: [
    { unix: String(T0 + DAY), date: "2026-01-02", symbol: "BTCUSDT", open: "100", high: "102", low: "99", close: "101",
      volume: "3", volume_from: "301.5", marketorder_volume: "1.5", marketorder_volume_from: "150", tradecount: "7" },
    { unix: String(T0), date: "2026-01-01", symbol: "BTCUSDT", open: "99", high: "101", low: "98", close: "100",
      volume: "10", volume_from: "1000", marketorder_volume: "5", marketorder_volume_from: "500", tradecount: "5" }
  ] });
  const dailyKey = { ...key, timeframe: "1d" };
  const page = parseCryptoDataDownloadApiResponse(body, dailyKey, T0 + 3 * DAY, "cryptodatadownload-api:test");
  assert.deepEqual(page.closed.map(c => c.openTimeMs), [T0, T0 + DAY]);
  assert.equal(page.closed[0].baseVolume, "10");
  assert.equal(page.closed[0].quoteVolume, "1000");
  assert.equal(page.closed[0].tradeCount, 5);
  assert.throws(() => parseCryptoDataDownloadApiResponse(JSON.stringify({ result: "Unable to pull data" }), dailyKey, T0 + 3 * DAY, "x"), /row array/);
});

test("CryptoDataDownload API client uses Token header, endpoint-scoped requests and bounded 429 retry", async () => {
  const keyValue = "test-cdd-secret";
  const calls = [];
  const sleeps = [];
  let attempt = 0;
  const client = new CryptoDataDownloadApiClient({
    apiToken: keyValue, minRequestIntervalMs: 0, maxAttempts: 2,
    sleep: async ms => { sleeps.push(ms); },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), headers: new Headers(init.headers), redirect: init.redirect });
      attempt += 1;
      if (attempt === 1) return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
      return new Response(JSON.stringify({ result: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  const result = await client.fetchHistoricalCandlesPage({ ...key, timeframe: "1d" }, { endDate: "2026-11-30", limit: 2000 });
  assert.equal(result.status, 200);
  assert.equal(result.attempts, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers.get("authorization"), "Token " + keyValue);
  assert.match(calls[1].url, /\/v1\/data\/ohlc\/binance\/spot\//u);
  assert.match(calls[1].url, /enddate=2026-11-30/u);
  assert.match(calls[1].url, /limit=2000/u);
  assert.match(calls[1].url, /return=JSON/u);
  assert.equal(calls[1].url.includes(keyValue), false, "API token must never be placed in URL");
  assert.equal(calls[1].redirect, "error");
  assert.deepEqual(sleeps, [0]);
  await assert.rejects(() => client.fetchHistoricalCandlesPage({ ...key, timeframe: "5m" }), RangeError);
  await assert.rejects(() => client.fetchHistoricalCandlesPage({ ...key, timeframe: "1d" }, { endDate: "2026-02-30" }), TypeError);
  assert.throws(() => new CryptoDataDownloadApiClient({ apiToken: " " }), TypeError);

  const bounded = new CryptoDataDownloadApiClient({
    apiToken: "test-key", minRequestIntervalMs: 0, maxResponseBytes: 10,
    fetchImpl: async () => new Response(JSON.stringify({ result: [] }), { status: 200, headers: { "content-type": "application/json" } })
  });
  await assert.rejects(
    () => bounded.fetchHistoricalCandlesPage({ ...key, timeframe: "1d" }),
    error => error instanceof PublicRestError && error.kind === "response_too_large"
  );
});

test("CryptoDataDownload 1-minute endpoint is paced to the 100-requests/hour limit", async () => {
  const sleeps = [];
  let now = 0;
  const client = new CryptoDataDownloadApiClient({
    apiToken: "test-key",
    minRequestIntervalMs: 0,
    now: () => now,
    sleep: async ms => { sleeps.push(ms); now += ms; },
    fetchImpl: async () => new Response(JSON.stringify({ result: [] }), {
      status: 200, headers: { "content-type": "application/json" }
    })
  });
  const minuteKey = { ...key, timeframe: "1m" };
  await client.fetchHistoricalCandlesPage(minuteKey);
  await client.fetchHistoricalCandlesPage(minuteKey);
  assert.deepEqual(sleeps, [36_000]);
});

test("CryptoDataDownload API UM endpoint is distinct from Spot and COIN-M remains unsupported", async () => {
  let requested = "";
  const client = new CryptoDataDownloadApiClient({
    apiToken: "test-key", minRequestIntervalMs: 0,
    fetchImpl: async url => {
      requested = String(url);
      return new Response(JSON.stringify({ result: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  await client.fetchHistoricalCandlesPage({ ...key, productType: "linear_perpetual", timeframe: "1d" });
  assert.match(requested, /\/futures\/um\//u);
  await assert.rejects(() => client.fetchHistoricalCandlesPage({ ...key, productType: "inverse_perpetual" }), RangeError);
});

test("CryptoDataDownload date-only UTC field is valid for intraday candles on the same UTC day", () => {
  const csv = [
    "Unix Timestamp,Date,Symbol,Open,High,Low,Close,Volume (Crypto),Volume Base Ccy,Trade Count",
    `${(T0 + H) / 1000},2026-01-01,BTCUSDT,99,101,98,100,10,1000,5`
  ].join("\n");
  const page = parseCryptoDataDownloadCsv(csv, key, T0 + 3 * H, "cryptodatadownload:date-only");
  assert.equal(page.closed.length, 1);
  assert.equal(page.closed[0].openTimeMs, T0 + H);
  const wrongDay = csv.replace("2026-01-01", "2026-01-02");
  assert.deepEqual(parseCryptoDataDownloadCsv(wrongDay, key, T0 + 3 * H, "x").invalid.map(x => x.reason), ["date_timestamp_mismatch"]);
});

test("Binance archive CSV import handles millisecond and microsecond timestamps", () => {
  const ms = parseBinanceKlineCsv(`${T0},99,101,98,100,10,${T0 + H - 1},1000,5,1,1,0\n`, key, T0 + 2 * H, "file");
  assert.equal(ms.closed.length, 1);
  const us = parseBinanceKlineCsv(`open_time,o\n${T0 * 1000},99,101,98,100,10,${(T0 + H) * 1000 - 1},1000,5,1,1,0`, key, T0 + 2 * H, "file");
  assert.equal(us.closed[0].openTimeMs, T0);
  const bad = parseBinanceKlineCsv(`${T0},99,101,98,100,10,${T0 + 5},1000,5,1,1,0`, key, T0 + 2 * H, "file");
  assert.deepEqual(bad.invalid.map(i => i.reason), ["unexpected_close_time"]);
});

class MemoryStore {
  constructor() { this.candles = new Map(); this.outcomes = []; }
  async latestOpenTime() { return this.candles.size === 0 ? null : Math.max(...this.candles.keys()); }
  async insertCandles(series, candles, endpoint, fetchedAt) {
    let inserted = 0; let dup = 0;
    const rejected = [];
    for (const c of candles) {
      if (c.closeTimeMs > fetchedAt) { rejected.push({ openTimeMs: c.openTimeMs, reason: "not_closed_at_fetch" }); continue; }
      if (this.candles.has(c.openTimeMs)) dup += 1; else { this.candles.set(c.openTimeMs, c); inserted += 1; }
    }
    return { inserted, identicalDuplicates: dup, conflicts: 0, rejected };
  }
  async recordCollectionOutcome(id, outcome) { this.outcomes.push(outcome); }
}

function source(clock, { failAt = null } = {}) {
  const calls = [];
  return {
    calls,
    endpointFor: () => "https://api.binance.com/api/v3/klines",
    async fetchPage(series, startMs, limit) {
      calls.push([startMs, limit]);
      if (failAt !== null && calls.length === failAt) throw new PublicRestError({ kind: "http_status", url: "x", status: 503, message: "busy" });
      const rows = [];
      for (let i = 0; i < limit; i += 1) {
        const t = startMs + i * H;
        if (t > clock.now()) break;
        rows.push(binanceRow(t));
      }
      return parseBinanceCandlePage(rows, series, clock.now(), "test");
    }
  };
}

const series = { seriesId: "s1", key, sourceKind: "exchange_rest", collectionEnabled: true };

test("collector refuses unless the exchange series is collection-enabled (no network calls)", async () => {
  const clock = new FakeClock(T0 + 10 * H);
  const src = source(clock);
  const collector = new CandleCollector({ source: src, store: new MemoryStore(), clock });
  assert.equal((await collector.collect({ ...series, collectionEnabled: false }, { fromMs: T0 })).status, "refused_not_enabled");
  assert.equal((await collector.collect({ ...series, sourceKind: "fixture" }, { fromMs: T0 })).status, "refused_not_enabled");
  assert.equal(src.calls.length, 0);
});

test("backfill paginates, stores only closed candles, then incremental continues from the latest", async () => {
  const clock = new FakeClock(T0 + 25 * H + 30 * 60_000);
  const src = source(clock);
  const store = new MemoryStore();
  const collector = new CandleCollector({ source: src, store, clock, pageLimit: 10 });
  const report = await collector.collect(series, { fromMs: T0 + 1234 });
  assert.equal(report.status, "completed");
  assert.equal(report.inserted, 25, "candles 0..24 are closed; the 25th is still open");
  assert.equal(report.openCandlesSkipped, 1);
  assert.deepEqual(src.calls.map(c => c[0]), [T0, T0 + 10 * H, T0 + 20 * H]);
  assert.equal(lastClosedOpenTime("1h", clock.now()), T0 + 24 * H);
  clock.advance(3 * H);
  const incremental = await collector.collect(series);
  assert.equal(incremental.fromMs, T0 + 25 * H);
  assert.equal(incremental.inserted, 3);
  assert.equal((await collector.collect(series)).status, "nothing_to_fetch");
  assert.equal((await new CandleCollector({ source: src, store: new MemoryStore(), clock }).collect(series)).status, "no_start_point");
});

test("provider failure is surfaced and recorded; page budget bounds a run", async () => {
  const clock = new FakeClock(T0 + 50 * H);
  const store = new MemoryStore();
  const failing = new CandleCollector({ source: source(clock, { failAt: 2 }), store, clock, pageLimit: 10 });
  const report = await failing.collect(series, { fromMs: T0 });
  assert.equal(report.status, "failed");
  assert.match(report.error, /busy/);
  assert.equal(report.inserted, 10, "work before the failure stays persisted");
  assert.deepEqual(store.outcomes.at(-1), { ok: false, error: "busy" });
  const budget = await new CandleCollector({ source: source(clock), store: new MemoryStore(), clock, pageLimit: 5, maxPagesPerRun: 2 }).collect(series, { fromMs: T0 });
  assert.equal(budget.status, "page_budget_exhausted");
  assert.equal(budget.pages, 2);
});

test("freshness distinguishes fresh, stale and no data", () => {
  const now = T0 + 10 * H + 5 * 60_000;
  assert.deepEqual(assessCandleFreshness(T0 + 9 * H, "1h", now, 0), { state: "fresh", lagCandles: 0 });
  assert.deepEqual(assessCandleFreshness(T0 + 6 * H, "1h", now, 0), { state: "stale", lagCandles: 3 });
  assert.deepEqual(assessCandleFreshness(null, "1h", now, 0), { state: "no_data", lagCandles: null });
});
