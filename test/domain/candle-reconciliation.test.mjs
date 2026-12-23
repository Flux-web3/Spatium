import assert from "node:assert/strict";
import test from "node:test";
import {
  CANDLE_RESAMPLER_VERSION,
  reconcileNativeAndDerivedCandles,
  resampleFiveMinuteCandles
} from "../../packages/domain/dist/index.js";

const FIVE = 300_000;
const T0 = Date.UTC(2026, 0, 1);
function sourceBar(index, overrides = {}) {
  const openTimeMs = T0 + index * FIVE;
  const price = String(100 + index);
  return {
    series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "5m" },
    openTimeMs, closeTimeMs: openTimeMs + FIVE,
    open: price, high: String(Number(price) + 1), low: price, close: String(Number(price) + 0.5),
    baseVolume: "1", quoteVolume: "100", tradeCount: 2,
    isFinal: true, source: "exchange:binance:spot", ...overrides
  };
}
function nativeFrom(derived, overrides = {}) {
  return {
    ...derived,
    series: { ...derived.series },
    source: "exchange:binance:spot",
    ...overrides
  };
}
function derive(rows, timeframe = "15m") {
  return resampleFiveMinuteCandles(rows, timeframe).candles;
}

test("native-vs-derived: exact 15m OHLCV equality is reported without replacing derived bars", () => {
  const source = Array.from({ length: 3 }, (_, i) => sourceBar(i));
  const derived = derive(source);
  const native = derived.map(nativeFrom);
  const report = reconcileNativeAndDerivedCandles(native, derived);
  assert.equal(report.status, "exact_match");
  assert.equal(report.matchedCount, 1);
  assert.deepEqual(report.mismatches, []);
  assert.equal(derived[0].source, "derived:" + CANDLE_RESAMPLER_VERSION);
});

test("native-vs-derived: every field discrepancy is explicit and exact decimal comparison is used", () => {
  const source = Array.from({ length: 3 }, (_, i) => sourceBar(i));
  const derived = derive(source);
  const native = [nativeFrom(derived[0], { high: "999", quoteVolume: "501", tradeCount: 99 })];
  const report = reconcileNativeAndDerivedCandles(native, derived);
  assert.equal(report.status, "mismatch");
  assert.deepEqual(report.mismatches.map(m => m.field).sort(), ["high", "quoteVolume", "tradeCount"]);
});

test("native-vs-derived: coverage differences and unknown optional fields are not hidden", () => {
  const source = Array.from({ length: 6 }, (_, i) => sourceBar(i));
  const derived = derive(source);
  const native = [nativeFrom(derived[0], { quoteVolume: null, tradeCount: null })];
  const report = reconcileNativeAndDerivedCandles(native, derived);
  assert.equal(report.status, "coverage_mismatch");
  assert.deepEqual(report.missingNativeOpenTimesMs, [T0 + 15 * 60_000]);
  assert.deepEqual(report.missingDerivedOpenTimesMs, []);
  assert.equal(report.uncomparableQuoteVolumeCount, 1);
  assert.equal(report.uncomparableTradeCountCount, 1);
});

test("native-vs-derived: rejects cross-venue, cross-product, wrong lineage, duplicates and 1m inputs", () => {
  const source = Array.from({ length: 3 }, (_, i) => sourceBar(i));
  const derived = derive(source);
  assert.throws(() => reconcileNativeAndDerivedCandles([nativeFrom(derived[0], {
    series: { ...derived[0].series, venue: "bybit" }
  })], derived), /same venue\/product\/symbol/u);
  assert.throws(() => reconcileNativeAndDerivedCandles([nativeFrom(derived[0])], [{
    ...derived[0], source: "derived:old-version"
  }]), /current 5m resampler/u);
  assert.throws(() => reconcileNativeAndDerivedCandles([nativeFrom(derived[0])], [derived[0], derived[0]]), /chronological and unique/u);
  assert.throws(() => reconcileNativeAndDerivedCandles([{
    ...nativeFrom(derived[0]), series: { ...derived[0].series, timeframe: "1m" }, closeTimeMs: T0 + 60_000
  }], []), /Trade timeframe must be one of/u);
  assert.throws(() => reconcileNativeAndDerivedCandles([nativeFrom(sourceBar(0))], [sourceBar(0)]), /canonical source/u);
});
