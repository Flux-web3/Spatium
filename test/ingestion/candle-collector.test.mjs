import assert from "node:assert/strict";
import test from "node:test";

import { PublicRestError, parseBinanceCandlePage, parseBinanceKlineCsv, parseCryptoDataDownloadCsv, parseBybitCandlePage } from "../../packages/exchange-adapters/dist/index.js";
import { CandleCollector, assessCandleFreshness, lastClosedOpenTime } from "../../packages/ingestion/dist/index.js";
import { FakeClock } from "../helpers/fakes.mjs";

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);
const key = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };

function binanceRow(openTime, close = "100", extra = {}) {
  return [openTime, "99", extra.high ?? "101", "98", close, "10", openTime + H - 1, "1000", 5, "1", "1", "0"];
}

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
