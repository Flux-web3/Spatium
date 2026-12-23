import assert from "node:assert/strict";
import test from "node:test";
import {
  assertTradeTimeframe,
  isTradeTimeframe,
  resampleFiveMinuteCandles,
  CANDLE_RESAMPLER_VERSION,
  TRADE_TIMEFRAMES,
  TRADE_BASE_TIMEFRAME,
  PRIMARY_DECISION_TIMEFRAME,
  EXECUTION_TIMEFRAME,
  FIVE_MINUTE_MS,
  TIMEFRAME_MS,
  TRADE_TIMEFRAME_POLICIES,
  ACTIVE_TRADE_TIMEFRAME_POLICY,
  TRADE_TIMEFRAME_POLICY_VERSION,
  tradeTimeframePolicy,
  assertTradeTimeframePolicyRegistry,
  exceedsTradeTimeframeCeiling
} from "../../packages/domain/dist/index.js";

const FIVE = 300_000;
const T0 = Date.UTC(2025, 0, 1);

function fiveMinuteCandles(count, { omit = new Set(), nullQuoteAt = new Set(), nullTradesAt = new Set() } = {}) {
  const rows = [];
  for (let index = 0; index < count; index += 1) {
    if (omit.has(index)) continue;
    const openTimeMs = T0 + index * FIVE;
    rows.push({
      series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "5m" },
      openTimeMs,
      closeTimeMs: openTimeMs + FIVE,
      open: String(100 + index),
      high: String(101 + index),
      low: String(99 + index),
      close: String(100.5 + index),
      baseVolume: String(index + 1),
      quoteVolume: nullQuoteAt.has(index) ? null : String((index + 1) * 10),
      tradeCount: nullTradesAt.has(index) ? null : index + 1,
      isFinal: true,
      source: "exchange:binance:spot"
    });
  }
  return rows;
}

test("trade timeframe allowlist starts at 5m and ends at 1h", () => {
  assert.deepEqual(TRADE_TIMEFRAMES, ["5m", "10m", "15m", "30m", "45m", "1h"]);
  assert.equal(TRADE_BASE_TIMEFRAME, "5m");
  assert.equal(PRIMARY_DECISION_TIMEFRAME, "15m");
  assert.equal(EXECUTION_TIMEFRAME, "5m");
  assert.equal(FIVE_MINUTE_MS, FIVE);
  for (const timeframe of TRADE_TIMEFRAMES) {
    assert.equal(isTradeTimeframe(timeframe), true);
    assert.equal(assertTradeTimeframe(timeframe), timeframe);
  }
  for (const timeframe of ["1m", "3m", "2h", "4h", "1d", "1w", "D", "60"]) {
    assert.equal(isTradeTimeframe(timeframe), false);
    assert.throws(() => assertTradeTimeframe(timeframe), /maximum is 1h/u);
  }
});

test("5m candles are the canonical raw source and identity resampling preserves lineage", () => {
  const source = fiveMinuteCandles(3);
  const result = resampleFiveMinuteCandles(source, "5m");
  assert.equal(result.sourceTimeframe, "5m");
  assert.equal(result.resamplerVersion, CANDLE_RESAMPLER_VERSION);
  assert.equal(result.candles.length, 3);
  assert.deepEqual(result.candles, source);
  assert.equal(result.candles[0].source, "exchange:binance:spot");
});

test("15m aggregation preserves exact OHLCV, quote turnover and trade count", () => {
  const result = resampleFiveMinuteCandles(fiveMinuteCandles(3), "15m");
  assert.equal(result.candles.length, 1);
  assert.deepEqual(result.incompleteBuckets, []);
  assert.deepEqual(result.candles[0], {
    series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "15m" },
    openTimeMs: T0,
    closeTimeMs: T0 + 15 * 60_000,
    open: "100",
    high: "103",
    low: "99",
    close: "102.5",
    baseVolume: "6",
    quoteVolume: "60",
    tradeCount: 6,
    isFinal: true,
    source: "derived:" + CANDLE_RESAMPLER_VERSION
  });
});

test("10m, 30m, 45m and 1h are deterministically aggregated from exact 5m constituents", () => {
  const counts = { "10m": 2, "30m": 6, "45m": 9, "1h": 12 };
  for (const [timeframe, count] of Object.entries(counts)) {
    const result = resampleFiveMinuteCandles(fiveMinuteCandles(count), timeframe);
    assert.equal(result.candles.length, 1, timeframe);
    assert.equal(result.incompleteBuckets.length, 0, timeframe);
    assert.equal(result.candles[0].closeTimeMs - result.candles[0].openTimeMs, TIMEFRAME_MS[timeframe]);
    assert.equal(result.candles[0].baseVolume, String(count * (count + 1) / 2));
    assert.equal(result.candles[0].source, "derived:" + CANDLE_RESAMPLER_VERSION);
  }
});

test("one missing 5m source bar invalidates its target bucket but not later complete buckets", () => {
  const result = resampleFiveMinuteCandles(fiveMinuteCandles(6, { omit: new Set([1]) }), "15m");
  assert.equal(result.candles.length, 1);
  assert.equal(result.candles[0].openTimeMs, T0 + 15 * 60_000);
  assert.equal(result.incompleteBuckets.length, 1);
  assert.equal(result.incompleteBuckets[0].bucketOpenTimeMs, T0);
  assert.deepEqual(result.incompleteBuckets[0].missingSourceOpenTimesMs, [T0 + FIVE]);
  assert.equal(result.incompleteBuckets[0].observedSourceCount, 2);
});

test("explicit coverage ranges report fully empty internal buckets", () => {
  const first = fiveMinuteCandles(3);
  const last = fiveMinuteCandles(3).map(row => ({
    ...row,
    openTimeMs: row.openTimeMs + 30 * 60_000,
    closeTimeMs: row.closeTimeMs + 30 * 60_000
  }));
  const result = resampleFiveMinuteCandles([...first, ...last], "15m", {
    fromOpenTimeMs: T0,
    untilOpenTimeMs: T0 + 45 * 60_000
  });
  assert.equal(result.candles.length, 2);
  assert.equal(result.incompleteBuckets.length, 1);
  assert.equal(result.incompleteBuckets[0].bucketOpenTimeMs, T0 + 15 * 60_000);
  assert.equal(result.incompleteBuckets[0].observedSourceCount, 0);
});

test("unknown quote turnover and trade counts remain null through aggregation", () => {
  const result = resampleFiveMinuteCandles(fiveMinuteCandles(3, {
    nullQuoteAt: new Set([1]),
    nullTradesAt: new Set([2])
  }), "15m");
  assert.equal(result.candles.length, 1);
  assert.equal(result.candles[0].quoteVolume, null);
  assert.equal(result.candles[0].tradeCount, null);
});

test("resampler rejects 1m/other source intervals, duplicates, out-of-order and mixed venues", () => {
  const source = fiveMinuteCandles(3);
  assert.throws(() => resampleFiveMinuteCandles(source.map(row => ({
    ...row,
    series: { ...row.series, timeframe: "1m" },
    closeTimeMs: row.openTimeMs + 60_000
  })), "15m"), /must use the 5m timeframe/u);
  assert.throws(() => resampleFiveMinuteCandles(source.map(row => ({
    ...row, source: "derived:legacy"
  })), "15m"), /raw canonical source lineage/u);
  assert.throws(() => resampleFiveMinuteCandles([source[0], source[0]], "15m"), /strictly chronological/u);
  assert.throws(() => resampleFiveMinuteCandles([source[1], source[0]], "15m"), /strictly chronological/u);
  assert.throws(() => resampleFiveMinuteCandles(source.map((row, index) => index === 2
    ? { ...row, series: { ...row.series, venue: "bybit" } }
    : row), "15m"), /exactly one venue/u);
});

test("resampler validates declared 5m coverage bounds and empty-range reporting", () => {
  assert.throws(() => resampleFiveMinuteCandles(fiveMinuteCandles(3), "15m", { fromOpenTimeMs: T0 }), /Both fromOpenTimeMs/u);
  assert.throws(() => resampleFiveMinuteCandles(fiveMinuteCandles(3), "15m", {
    fromOpenTimeMs: T0 + 1, untilOpenTimeMs: T0 + 15 * 60_000
  }), /five-minute boundary/u);
  const empty = resampleFiveMinuteCandles([], "15m", {
    fromOpenTimeMs: T0, untilOpenTimeMs: T0 + 15 * 60_000
  });
  assert.equal(empty.candles.length, 0);
  assert.equal(empty.incompleteBuckets.length, 1);
  assert.equal(empty.incompleteBuckets[0].missingSourceOpenTimesMs.length, 3);
});

test("[TF-POL-01] the allowlist is versioned: v2 is active and 1m is a registered but disabled candidate", () => {
  assert.equal(ACTIVE_TRADE_TIMEFRAME_POLICY.version, "spatium-intraday-trade-timeframes-v2");
  assert.equal(TRADE_TIMEFRAME_POLICY_VERSION, ACTIVE_TRADE_TIMEFRAME_POLICY.version);
  assert.equal(TRADE_TIMEFRAME_POLICIES.filter(p => p.status === "active").length, 1);
  const candidate = tradeTimeframePolicy("spatium-intraday-trade-timeframes-v3-1m-candidate");
  assert.equal(candidate.status, "pending_owner_decision");
  assert.equal(candidate.oneMinuteSource, "native_1m_only");
  // Under the active policy 1m is refused everywhere a trade decision is parsed.
  assert.equal(isTradeTimeframe("1m"), false);
  assert.throws(() => assertTradeTimeframe("1m"), /maximum is 1h/u);
  // The candidate recognises 1m, so enabling it later is a recorded policy switch, not an engine rewrite.
  assert.equal(isTradeTimeframe("1m", candidate), true);
  assert.throws(() => tradeTimeframePolicy("unknown"), /Unknown trade timeframe policy/u);
});

test("[TF-POL-02] no policy version can exceed 1h, derive 1m from 5m, or leave zero/two active versions", () => {
  const base = { ...ACTIVE_TRADE_TIMEFRAME_POLICY };
  assert.throws(() => assertTradeTimeframePolicyRegistry([{ ...base, timeframes: [...base.timeframes, "4h"] }]), /slower than 1h/u);
  assert.throws(() => assertTradeTimeframePolicyRegistry([{ ...base, timeframes: ["1m", ...base.timeframes] }]), /native 1m source/u);
  assert.throws(() => assertTradeTimeframePolicyRegistry([{ ...base, baseTimeframe: "1m", timeframes: ["1m", ...base.timeframes], oneMinuteSource: "native_1m_only" }]), /canonical base/u);
  assert.throws(() => assertTradeTimeframePolicyRegistry([base, { ...base, version: "x" }]), /Exactly one/u);
  assert.throws(() => assertTradeTimeframePolicyRegistry([{ ...base, status: "superseded" }]), /Exactly one/u);
  assert.equal(exceedsTradeTimeframeCeiling("4h"), true);
  assert.equal(exceedsTradeTimeframeCeiling("1d"), true);
  assert.equal(exceedsTradeTimeframeCeiling("1h"), false);
});

test("[TF-POL-03] 1m can never be a resampling target or source, even under the 1m candidate", () => {
  assert.throws(() => resampleFiveMinuteCandles(fiveMinuteCandles(12), "1m"), /Trade timeframe must be one of/u);
});
