import assert from "node:assert/strict";
import test from "node:test";
import { evaluateSr01EventOutcomes } from "../../packages/research/dist/index.js";

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2024, 0, 1);
const series = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };
const seriesKey = "binance:spot:BTCUSDT:1h";

function episode(overrides = {}) {
  return {
    episodeId: "episode-1",
    zoneId: "zone-1",
    seriesKey,
    zoneRevision: 2,
    zoneType: "support",
    classification: "touch",
    approachCandleOpenTimeMs: T0,
    knownAtMs: T0 + HOUR,
    sourceContextAtrKnownAtMs: T0 + HOUR,
    atrAtApproach: "2",
    zoneCenter: "90",
    zoneLower: "89.5",
    zoneUpper: "90.5",
    zoneHalfWidth: "0.5",
    previousOutsideClose: "100",
    approachOpen: "100",
    approachHigh: "101",
    approachLow: "90",
    approachClose: "91",
    confirmation: true,
    confirmationReason: "support_close_above_midpoint",
    ...overrides
  };
}

function candles(rows, omit = new Set()) {
  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (omit.has(i)) continue;
    const row = rows[i];
    out.push({
      series,
      openTimeMs: T0 + HOUR + i * HOUR,
      closeTimeMs: T0 + HOUR * (i + 1) + HOUR,
      open: String(row.open ?? "100"),
      high: String(row.high ?? "100.5"),
      low: String(row.low ?? "99.5"),
      close: String(row.close ?? "100"),
      baseVolume: "100", quoteVolume: "10000", tradeCount: 10,
      isFinal: true, source: "fixture"
    });
  }
  return out;
}

const sixNeutral = Array.from({ length: 6 }, () => ({ open: "100", high: "100.5", low: "99.5", close: "100" }));

test("support event outcome uses next 1h open and measures favourable barrier first", () => {
  const bars = candles([
    { open: "100", high: "100.5", low: "99.5", close: "100" },
    { open: "100", high: "102", low: "99.5", close: "101.5" },
    ...sixNeutral.slice(2)
  ]);
  const out = evaluateSr01EventOutcomes([episode()], bars);
  const six = out.find(x => x.horizonHours === 6);
  assert.ok(six);
  assert.equal(six.entryPrice, "100");
  assert.equal(six.confirmedRejection, true);
  assert.equal(six.confirmationReason, "support_close_above_midpoint");
  assert.equal(six.completeness, "complete");
  assert.equal(six.barrierFirst, "favourable_first");
  assert.equal(six.conservativeBarrierFirst, "favourable_first");
  assert.equal(six.observedBars, 6);
  assert.equal(six.barrierFirstAtMs, T0 + 2 * HOUR);
  assert.equal(out.find(x => x.horizonHours === 12).completeness, "right_censored");
  assert.equal(out.find(x => x.horizonHours === 12).barrierFirst, "favourable_first");
});

test("same-bar favourable and adverse barrier hits are explicit and conservative adverse-first", () => {
  const bars = candles([
    { open: "100", high: "102", low: "98", close: "100" },
    ...sixNeutral.slice(1)
  ]);
  const six = evaluateSr01EventOutcomes([episode()], bars, [6])[0];
  assert.equal(six.barrierFirst, "ambiguous_same_bar");
  assert.equal(six.conservativeBarrierFirst, "adverse_first");
  assert.equal(six.barrierFirstAtMs, T0 + HOUR);
});

test("adverse barrier first is recorded without changing later excursion maxima", () => {
  const bars = candles([
    { open: "100", high: "100.5", low: "97", close: "99" },
    { open: "99", high: "103", low: "98", close: "102" },
    ...sixNeutral.slice(2)
  ]);
  const six = evaluateSr01EventOutcomes([episode()], bars, [6])[0];
  assert.equal(six.barrierFirst, "adverse_first");
  assert.ok(Number(six.maxFavourableExcursionAtr) > 1);
  assert.ok(Number(six.maxAdverseExcursionAtr) > 1);
});

test("resistance rejection uses short-direction favourable/adverse barriers", () => {
  const bars = candles([
    { open: "100", high: "100.5", low: "99.5", close: "100" },
    { open: "100", high: "100.5", low: "98", close: "99" },
    ...sixNeutral.slice(2)
  ]);
  const shortEpisode = episode({
    zoneType: "resistance",
    confirmationReason: "resistance_close_below_midpoint"
  });
  const six = evaluateSr01EventOutcomes([shortEpisode], bars, [6])[0];
  assert.equal(six.barrierFirst, "favourable_first");
  assert.equal(six.favourableBarrierPrice, "99");
  assert.equal(six.adverseBarrierPrice, "101");
});

test("missing hourly observations are data gaps, not neutral returns", () => {
  const bars = candles(sixNeutral, new Set([2]));
  const six = evaluateSr01EventOutcomes([episode()], bars, [6])[0];
  assert.equal(six.completeness, "data_gap");
  assert.equal(six.observedBars, 2);
  assert.equal(six.barrierFirst, "unknown");
});

test("gap-through and ambiguous touch events are excluded from the bounce event study", () => {
  const bars = candles(sixNeutral);
  const events = [
    episode({ classification: "gap_through", episodeId: "gap" }),
    episode({ classification: "ambiguous_full_cross", episodeId: "amb" })
  ];
  const outcomes = evaluateSr01EventOutcomes(events, bars, [6]);
  assert.equal(outcomes.length, 2);
  assert.ok(outcomes.every(x => x.completeness === "excluded"));
  assert.ok(outcomes.every(x => x.exclusionReason !== null));
  assert.ok(outcomes.every(x => x.confirmedRejection === true));
});

test("zero ATR, missing entry and wrong series fail closed", () => {
  const bars = candles(sixNeutral);
  const zeroAtr = evaluateSr01EventOutcomes([episode({ atrAtApproach: "0" })], bars, [6])[0];
  assert.equal(zeroAtr.completeness, "excluded");
  assert.equal(zeroAtr.exclusionReason, "non_positive_atr_snapshot");
  const unconfirmed = evaluateSr01EventOutcomes([episode({ confirmation: false, confirmationReason: "none" })], bars, [6])[0];
  assert.equal(unconfirmed.confirmedRejection, false);
  assert.equal(unconfirmed.confirmationReason, "none");

  const missingEntry = evaluateSr01EventOutcomes([episode({ approachCandleOpenTimeMs: T0 + 9 * HOUR, knownAtMs: T0 + 10 * HOUR })], bars, [6])[0];
  assert.equal(missingEntry.completeness, "entry_missing");

  const wrongSeries = bars.map(bar => ({ ...bar, series: { ...bar.series, venue: "bybit" } }));
  assert.throws(() => evaluateSr01EventOutcomes([episode()], wrongSeries, [6]), /different series/u);
});

test("15m reaction bars scale the hour-denominated horizon to 4 bars per hour", () => {
  const QUARTER = 15 * 60 * 1000;
  const quarterSeries = { ...series, timeframe: "15m" };
  const bars = Array.from({ length: 24 }, (_, i) => ({
    series: quarterSeries,
    openTimeMs: T0 + QUARTER + i * QUARTER,
    closeTimeMs: T0 + QUARTER * (i + 2),
    open: "100", high: "100.5", low: "99.5", close: "100",
    baseVolume: "100", quoteVolume: "10000", tradeCount: 10,
    isFinal: true, source: "fixture"
  }));
  const quarterEpisode = episode({
    seriesKey: "binance:spot:BTCUSDT:15m",
    knownAtMs: T0 + QUARTER,
    sourceContextAtrKnownAtMs: T0 + QUARTER
  });
  const six = evaluateSr01EventOutcomes([quarterEpisode], bars, [6])[0];
  assert.equal(six.completeness, "complete");
  assert.equal(six.observedBars, 24);
  assert.equal(six.entryPrice, "100");
  assert.throws(
    () => evaluateSr01EventOutcomes([episode()], bars.map(bar => ({ ...bar, series: { ...bar.series, timeframe: "4h" } })), [6]),
    /4h and daily are prohibited/u
  );
});
