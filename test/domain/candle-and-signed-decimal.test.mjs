import assert from "node:assert/strict";
import test from "node:test";

import {
  CandleValidationError,
  decAdd, decCmp, decDiv, decMul, decRatio, decSub, bpsToFraction,
  findCandleGaps,
  isCandleClosedAt,
  validateCandle
} from "../../packages/domain/dist/index.js";

const T0 = 1_767_225_600_000;
const candle = (overrides = {}) => ({
  series: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" },
  openTimeMs: T0, closeTimeMs: T0 + 3_600_000,
  open: "100", high: "110", low: "95", close: "105", baseVolume: "12.5", quoteVolume: "1300", tradeCount: 42,
  isFinal: true, source: "fixture", ...overrides
});

test("signed exact arithmetic and explicit division rounding", () => {
  assert.equal(decSub("1.1", "2.25"), "-1.15");
  assert.equal(decAdd("-0.1", "0.1"), "0");
  assert.equal(decMul("-1.5", "2"), "-3");
  assert.equal(decCmp("-2", "1"), -1);
  assert.equal(decDiv("1", "3", 4, "half_even"), "0.3333");
  assert.equal(decDiv("2", "3", 4, "half_even"), "0.6667");
  assert.equal(decDiv("0.125", "1", 2, "half_even"), "0.12", "ties go to even");
  assert.equal(decDiv("0.135", "1", 2, "half_even"), "0.14");
  assert.equal(decDiv("-1", "3", 2, "floor"), "-0.34");
  assert.equal(decRatio("-5", "100"), "-0.05");
  assert.equal(bpsToFraction("12.5"), "0.00125");
  assert.throws(() => decDiv("1", "0", 2, "half_even"), RangeError);
});

test("valid candles pass; impossible OHLCV records are rejected", () => {
  assert.equal(validateCandle(candle()).close, "105");
  const bad = {
    high: candle({ high: "99" }),
    low: candle({ low: "101" }),
    open: candle({ open: "-1" }),
    baseVolume: candle({ baseVolume: "-0.1" }),
    quoteVolume: candle({ quoteVolume: "1e5" }),
    openTimeMs: candle({ openTimeMs: T0 + 1, closeTimeMs: T0 + 3_600_001 }),
    closeTimeMs: candle({ closeTimeMs: T0 + 3_599_999 }),
    isFinal: candle({ isFinal: false }),
    tradeCount: candle({ tradeCount: -1 })
  };
  for (const [field, value] of Object.entries(bad)) {
    assert.throws(() => validateCandle(value), error => error instanceof CandleValidationError && error.field === field, field);
  }
  assert.equal(validateCandle(candle({ quoteVolume: null, tradeCount: null })).quoteVolume, null);
});

test("incomplete candles are identified and missing candles are detected", () => {
  assert.equal(isCandleClosedAt(T0, "1h", T0 + 3_599_999), false);
  assert.equal(isCandleClosedAt(T0, "1h", T0 + 3_600_000), true);
  const h = 3_600_000;
  assert.deepEqual(findCandleGaps([T0, T0 + h, T0 + 4 * h, T0 + 5 * h], "1h"), [{ fromOpenTimeMs: T0 + 2 * h, toOpenTimeMs: T0 + 3 * h, missingCount: 2 }]);
  assert.throws(() => findCandleGaps([T0, T0], "1h"), RangeError);
});
