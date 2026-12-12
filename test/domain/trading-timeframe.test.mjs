import assert from "node:assert/strict";
import test from "node:test";
import {
  assertTradeTimeframe,
  isTradeTimeframe,
  resampleOneMinuteCandles,
  TRADE_TIMEFRAMES,
  TIMEFRAME_MS
} from "../../packages/domain/dist/index.js";

const MINUTE = 60_000;
const T0 = Date.UTC(2025, 0, 1);

function minuteCandles(count, { omit = new Set(), nullQuoteAt = new Set(), nullTradesAt = new Set() } = {}) {
  const rows = [];
  for (let index = 0; index < count; index += 1) {
    if (omit.has(index)) continue;
    const openTimeMs = T0 + index * MINUTE;
    rows.push({
      series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1m" },
      openTimeMs,
      closeTimeMs: openTimeMs + MINUTE,
      open: String(100 + index),
      high: String(101 + index),
      low: String(99 + index),
      close: String(100.5 + index),
      baseVolume: String(index + 1),
      quoteVolume: nullQuoteAt.has(index) ? null : String((index + 1) * 10),
      tradeCount: nullTradesAt.has(index) ? null : index + 1,
      isFinal: true,
      source: "fixture:one-minute"
    });
  }
  return rows;
}

test("trade timeframe allowlist is exactly 1m through 1h", () => {
  assert.deepEqual(TRADE_TIMEFRAMES, ["1m", "5m", "10m", "15m", "30m", "45m", "1h"]);
  for (const timeframe of TRADE_TIMEFRAMES) {
    assert.equal(isTradeTimeframe(timeframe), true);
    assert.equal(assertTradeTimeframe(timeframe), timeframe);
  }
  for (const timeframe of ["3m", "2h", "4h", "1d", "1w", "D", "60"]) {
    assert.equal(isTradeTimeframe(timeframe), false);
    assert.throws(() => assertTradeTimeframe(timeframe), /must be one of/u);
  }
});

test("10m and 45m are represented as fixed UTC candle timeframes", () => {
  assert.equal(TIMEFRAME_MS["10m"], 10 * MINUTE);
  assert.equal(TIMEFRAME_MS["45m"], 45 * MINUTE);
});

test("10m aggregation preserves exact OHLCV, quote turnover and trade count", () => {
  const result = resampleOneMinuteCandles(minuteCandles(10), "10m");
  assert.equal(result.candles.length, 1);
  assert.deepEqual(result.incompleteBuckets, []);
  assert.deepEqual(result.candles[0], {
    series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "10m" },
    openTimeMs: T0,
    closeTimeMs: T0 + 10 * MINUTE,
    open: "100",
    high: "110",
    low: "99",
    close: "109.5",
    baseVolume: "55",
    quoteVolume: "550",
    tradeCount: 55,
    isFinal: true,
    source: "derived:one-minute-ohlcv-resampler-v1"
  });
});

test("45m aggregation creates two UTC-aligned buckets from 90 contiguous minutes", () => {
  const result = resampleOneMinuteCandles(minuteCandles(90), "45m");
  assert.equal(result.candles.length, 2);
  assert.equal(result.candles[0].openTimeMs, T0);
  assert.equal(result.candles[0].closeTimeMs, T0 + 45 * MINUTE);
  assert.equal(result.candles[0].baseVolume, "1035");
  assert.equal(result.candles[1].openTimeMs, T0 + 45 * MINUTE);
  assert.equal(result.candles[1].closeTimeMs, T0 + 90 * MINUTE);
  assert.equal(result.candles[1].open, "145");
  assert.equal(result.candles[1].close, "189.5");
});

test("one missing minute invalidates the affected bucket but not later complete buckets", () => {
  const result = resampleOneMinuteCandles(minuteCandles(10, { omit: new Set([3]) }), "5m");
  assert.equal(result.candles.length, 1);
  assert.equal(result.candles[0].openTimeMs, T0 + 5 * MINUTE);
  assert.equal(result.incompleteBuckets.length, 1);
  assert.equal(result.incompleteBuckets[0].bucketOpenTimeMs, T0);
  assert.deepEqual(result.incompleteBuckets[0].missingMinuteOpenTimesMs, [T0 + 3 * MINUTE]);
  assert.equal(result.incompleteBuckets[0].observedMinuteCount, 4);
});

test("explicit coverage ranges report fully empty internal buckets", () => {
  const rows = [...minuteCandles(5), ...minuteCandles(5).map(row => ({
    ...row,
    openTimeMs: row.openTimeMs + 10 * MINUTE,
    closeTimeMs: row.closeTimeMs + 10 * MINUTE
  }))];
  const result = resampleOneMinuteCandles(rows, "5m", {
    fromOpenTimeMs: T0,
    untilOpenTimeMs: T0 + 15 * MINUTE
  });
  assert.equal(result.candles.length, 2);
  assert.equal(result.incompleteBuckets.length, 1);
  assert.equal(result.incompleteBuckets[0].bucketOpenTimeMs, T0 + 5 * MINUTE);
  assert.equal(result.incompleteBuckets[0].observedMinuteCount, 0);
});

test("unknown quote turnover and trade counts remain null through aggregation", () => {
  const result = resampleOneMinuteCandles(minuteCandles(5, {
    nullQuoteAt: new Set([2]),
    nullTradesAt: new Set([4])
  }), "5m");
  assert.equal(result.candles.length, 1);
  assert.equal(result.candles[0].quoteVolume, null);
  assert.equal(result.candles[0].tradeCount, null);
});

test("resampler rejects non-1m sources, duplicates, out-of-order and mixed venue rows", () => {
  const source = minuteCandles(5);
  assert.throws(() => resampleOneMinuteCandles(source.map(row => ({
    ...row,
    series: { ...row.series, timeframe: "5m" }
  })), "5m"), /source candles must use the 1m/u);
  assert.throws(() => resampleOneMinuteCandles([source[0], source[0]], "5m"), /strictly chronological/u);
  assert.throws(() => resampleOneMinuteCandles([source[1], source[0]], "5m"), /strictly chronological/u);
  assert.throws(() => resampleOneMinuteCandles(source.map((row, index) => index === 3
    ? { ...row, series: { ...row.series, venue: "bybit" } }
    : row), "5m"), /exactly one venue/u);
});

test("resampler validates declared coverage bounds and empty-range reporting", () => {
  assert.throws(() => resampleOneMinuteCandles(minuteCandles(5), "5m", { fromOpenTimeMs: T0 }), /Both fromOpenTimeMs/u);
  assert.throws(() => resampleOneMinuteCandles(minuteCandles(5), "5m", {
    fromOpenTimeMs: T0 + 1, untilOpenTimeMs: T0 + 5 * MINUTE
  }), /one-minute boundary/u);
  const empty = resampleOneMinuteCandles([], "15m", {
    fromOpenTimeMs: T0, untilOpenTimeMs: T0 + 15 * MINUTE
  });
  assert.equal(empty.candles.length, 0);
  assert.equal(empty.incompleteBuckets.length, 1);
  assert.equal(empty.incompleteBuckets[0].missingMinuteOpenTimesMs.length, 15);
});


test("30m and 1h are deterministically aggregated only from their complete 1m constituents", () => {
  for (const timeframe of ["30m", "1h"]) {
    const count = timeframe === "30m" ? 30 : 60;
    const result = resampleOneMinuteCandles(minuteCandles(count), timeframe);
    assert.equal(result.candles.length, 1, timeframe);
    assert.equal(result.incompleteBuckets.length, 0, timeframe);
    assert.equal(result.candles[0].closeTimeMs - result.candles[0].openTimeMs, TIMEFRAME_MS[timeframe]);
    assert.equal(result.candles[0].baseVolume, String(count * (count + 1) / 2));
    assert.equal(result.candles[0].source, "derived:one-minute-ohlcv-resampler-v1");
  }
});

test("every trade timeframe is constructible from 1m and incomplete trailing buckets never leak", () => {
  const counts = { "1m": 1, "5m": 5, "10m": 10, "15m": 15, "30m": 30, "45m": 45, "1h": 60 };
  for (const [timeframe, count] of Object.entries(counts)) {
    const isSourceInterval = timeframe === "1m";
    const result = resampleOneMinuteCandles(minuteCandles(count + (isSourceInterval ? 0 : 1)), timeframe);
    assert.equal(result.candles.length, 1, timeframe);
    assert.equal(result.incompleteBuckets.length, isSourceInterval ? 0 : 1, timeframe);
    if (!isSourceInterval) assert.equal(result.incompleteBuckets[0].observedMinuteCount, 1, timeframe);
    assert.equal(result.candles[0].openTimeMs, T0, timeframe);
  }
});
