import assert from "node:assert/strict";
import test from "node:test";
import { buildSr01MatchedPlacebos, buildSr01Zones } from "../../packages/research/dist/index.js";

const HOUR = 60 * 60 * 1000;
const FOUR_HOURS = 4 * HOUR;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2024, 0, 1);
const fourHourSeries = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "4h" };
const oneHourSeries = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };
const oneHourKey = "binance:spot:BTCUSDT:1h";

function context4h(count) {
  return Array.from({ length: count }, (_, index) => ({
    series: fourHourSeries,
    openTimeMs: T0 + index * FOUR_HOURS,
    closeTimeMs: T0 + (index + 1) * FOUR_HOURS,
    open: "100", high: "101", low: index === 20 || index === 45 ? "90" : "99", close: "100",
    baseVolume: "1000", quoteVolume: "100000", tradeCount: 20,
    isFinal: true, source: "fixture"
  }));
}

function reaction1h(startMs, count) {
  return Array.from({ length: count }, (_, index) => ({
    series: oneHourSeries,
    openTimeMs: startMs + index * HOUR,
    closeTimeMs: startMs + (index + 1) * HOUR,
    open: "100", high: "100.5", low: "99.5", close: "100",
    baseVolume: "100", quoteVolume: "10000", tradeCount: 10,
    isFinal: true, source: "fixture"
  }));
}

function event(time = T0 + 21 * DAY) {
  return {
    episodeId: "real-event-1",
    zoneId: "support-zone-1",
    seriesKey: oneHourKey,
    zoneType: "support",
    classification: "touch",
    approachCandleOpenTimeMs: time,
    knownAtMs: time + HOUR,
    sourceFourHourAtrKnownAtMs: time,
    atrAtApproach: "2",
    zoneCenter: "90",
    zoneLower: "89",
    zoneUpper: "91",
    zoneHalfWidth: "1",
    previousOutsideClose: "100",
    approachOpen: "100",
    approachHigh: "100.5",
    approachLow: "90",
    approachClose: "100",
    confirmation: true,
    confirmationReason: "support_close_above_midpoint"
  };
}

test("matches one no-zone control on the same UTC hour-of-week and ATR/price regime", () => {
  const context = context4h(22 * 6);
  const zoneResult = buildSr01Zones(context);
  const bars = reaction1h(T0 + 7 * DAY, 15 * 24);
  const result = buildSr01MatchedPlacebos([event()], zoneResult, context, bars, {
    matchingWindowDays: 8,
    maximumAtrPercentRelativeDifference: "0.25",
    minimumSeparationHours: 48
  });
  assert.equal(result.matched.length, 1);
  assert.equal(result.unmatched.length, 0);
  const match = result.matched[0];
  assert.ok(match);
  assert.equal(match.candidateOpenTimeMs, T0 + 14 * DAY);
  assert.equal(match.candidateKnownAtMs, match.candidateOpenTimeMs + HOUR);
  assert.ok(Number(match.relativeAtrPercentDifference) <= 0.25);
  assert.equal(result.eligibleNoZoneCandidateCount > 0, true);
  assert.equal(match.controlEpisode.controlType, "matched_no_zone");
  assert.equal(match.controlEpisode.matchedEpisodeId, "real-event-1");
  assert.equal(match.controlEpisode.confirmation, false);
  assert.equal(match.controlEpisode.sourceFourHourAtrKnownAtMs, match.atrKnownAtMs);
});

test("matching is deterministic and controls are not reused within their separation window", () => {
  const context = context4h(22 * 6);
  const zoneResult = buildSr01Zones(context);
  const bars = reaction1h(T0 + 7 * DAY, 15 * 24);
  const events = [
    event(T0 + 21 * DAY),
    { ...event(T0 + 21 * DAY + 30 * HOUR), episodeId: "real-event-2" }
  ];
  const first = buildSr01MatchedPlacebos(events, zoneResult, context, bars);
  const second = buildSr01MatchedPlacebos(events, zoneResult, context, bars);
  assert.deepEqual(first, second);
  const times = first.matched.map(x => x.candidateOpenTimeMs);
  assert.equal(new Set(times).size, times.length);
  assert.ok(times.every((time, index) => times.slice(index + 1).every(other => Math.abs(other - time) >= 48 * HOUR)));
});

test("does not match controls close to any real event, not only the paired event", () => {
  const context = context4h(22 * 6);
  const zoneResult = buildSr01Zones(context);
  const bars = reaction1h(T0 + 7 * DAY, 15 * 24);
  const primary = event(T0 + 21 * DAY);
  const nearby = event(T0 + 14 * DAY);
  const earliest = event(T0 + 7 * DAY);
  const result = buildSr01MatchedPlacebos([
    earliest,
    { ...nearby, episodeId: "real-event-nearby" },
    primary
  ], zoneResult, context, bars);
  assert.equal(result.matched.some(match => match.candidateOpenTimeMs === T0 + 14 * DAY), false);
  assert.ok(result.unmatched.some(row => row.episodeId === primary.episodeId));
});

test("1h candles intersecting an active zone are never eligible no-zone controls", () => {
  const context = Array.from({ length: 22 * 6 }, (_, index) => ({
    series: fourHourSeries,
    openTimeMs: T0 + index * FOUR_HOURS,
    closeTimeMs: T0 + (index + 1) * FOUR_HOURS,
    open: "115", high: "120", low: index === 20 || index === 45 ? "100" : "110", close: "115",
    baseVolume: "1000", quoteVolume: "100000", tradeCount: 20,
    isFinal: true, source: "fixture"
  }));
  const zoneResult = buildSr01Zones(context);
  assert.ok(zoneResult.snapshots.some(zone => zone.type === "support" && zone.eligible));
  const bars = reaction1h(T0 + 7 * DAY, 15 * 24).map(bar => ({
    ...bar,
    open: "100", high: "100.5", low: "99.5", close: "100"
  }));
  const result = buildSr01MatchedPlacebos([event()], zoneResult, context, bars, {
    matchingWindowDays: 8,
    maximumAtrPercentRelativeDifference: "0.25",
    minimumSeparationHours: 48
  });
  assert.equal(result.matched.length, 0);
  assert.ok(result.unmatched.some(row => row.episodeId === "real-event-1"));
});

test("non-touch events are reported as unmatched and cannot become placebo outcomes", () => {
  const context = context4h(22 * 6);
  const zoneResult = buildSr01Zones(context);
  const bars = reaction1h(T0 + 7 * DAY, 15 * 24);
  const result = buildSr01MatchedPlacebos([
    event(T0 + 21 * DAY),
    { ...event(T0 + 20 * DAY), episodeId: "gap-event", classification: "gap_through" }
  ], zoneResult, context, bars);
  assert.ok(result.unmatched.some(row => row.episodeId === "gap-event" && row.reason === "not_a_touch_event"));
  assert.equal(result.matched.some(row => row.matchedEpisodeId === "gap-event"), false);
});

test("matching fails closed on market-series mismatches and malformed configuration", () => {
  const context = context4h(22 * 6);
  const zoneResult = buildSr01Zones(context);
  const bars = reaction1h(T0 + 7 * DAY, 15 * 24);
  const wrong = bars.map(bar => ({ ...bar, series: { ...bar.series, venue: "bybit" } }));
  assert.throws(() => buildSr01MatchedPlacebos([event()], zoneResult, context, wrong), /do not match/u);
  assert.throws(
    () => buildSr01MatchedPlacebos([event()], zoneResult, context, bars, {
      matchingWindowDays: 30,
      maximumAtrPercentRelativeDifference: "0.25",
      minimumSeparationHours: 48,
      useFutureReturns: true
    }),
    /exactly its versioned fields/u
  );
});
