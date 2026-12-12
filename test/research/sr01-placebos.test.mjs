import assert from "node:assert/strict";
import test from "node:test";
import { buildSr01AtrSeries, buildSr01MatchedPlacebos, buildSr01Zones } from "../../packages/research/dist/index.js";

const HOUR = 60 * 60 * 1000;
const CONTEXT_MS = HOUR; // SR01 v2: 1h context (4h/daily prohibited)
const REACTION_MS = 15 * 60 * 1000; // SR01 v2: 15m reaction bars
const REACTION_PER_HOUR = HOUR / REACTION_MS;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2024, 0, 1);
const contextSeries = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };
const reactionSeries = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "15m" };
const reactionKey = "binance:spot:BTCUSDT:15m";

function contextBars(count) {
  return Array.from({ length: count }, (_, index) => ({
    series: contextSeries,
    openTimeMs: T0 + index * CONTEXT_MS,
    closeTimeMs: T0 + (index + 1) * CONTEXT_MS,
    open: "100", high: "101", low: index === 20 || index === 45 ? "90" : "99", close: "100",
    baseVolume: "1000", quoteVolume: "100000", tradeCount: 20,
    isFinal: true, source: "fixture"
  }));
}

function reactionBars(startMs, count) {
  return Array.from({ length: count }, (_, index) => ({
    series: reactionSeries,
    openTimeMs: startMs + index * REACTION_MS,
    closeTimeMs: startMs + (index + 1) * REACTION_MS,
    open: "100", high: "100.5", low: "99.5", close: "100",
    baseVolume: "100", quoteVolume: "10000", tradeCount: 10,
    isFinal: true, source: "fixture"
  }));
}

function event(time = T0 + 21 * DAY) {
  return {
    episodeId: "real-event-1",
    zoneId: "support-zone-1",
    seriesKey: reactionKey,
    zoneType: "support",
    classification: "touch",
    approachCandleOpenTimeMs: time,
    knownAtMs: time + REACTION_MS,
    sourceContextAtrKnownAtMs: time,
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

test("matches one no-zone control on the same UTC slot-of-week and ATR/price regime", () => {
  const context = contextBars(22 * 24);
  const zoneResult = buildSr01Zones(context);
  const bars = reactionBars(T0 + 7 * DAY, 15 * 24 * REACTION_PER_HOUR);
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
  assert.equal(match.candidateKnownAtMs, match.candidateOpenTimeMs + REACTION_MS);
  assert.ok(Number(match.relativeAtrPercentDifference) <= 0.25);
  assert.equal(result.eligibleNoZoneCandidateCount > 0, true);
  assert.equal(match.controlEpisode.controlType, "matched_no_zone");
  assert.equal(match.controlEpisode.matchedEpisodeId, "real-event-1");
  assert.equal(match.controlEpisode.confirmation, false);
  assert.equal(match.controlEpisode.sourceContextAtrKnownAtMs, match.atrKnownAtMs);
});

test("matching is deterministic and controls are not reused within their separation window", () => {
  const context = contextBars(22 * 24);
  const zoneResult = buildSr01Zones(context);
  const bars = reactionBars(T0 + 7 * DAY, 15 * 24 * REACTION_PER_HOUR);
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
  const context = contextBars(22 * 24);
  const zoneResult = buildSr01Zones(context);
  const bars = reactionBars(T0 + 7 * DAY, 15 * 24 * REACTION_PER_HOUR);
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

test("15m reaction candles intersecting an active zone are never eligible no-zone controls", () => {
  const context = Array.from({ length: 22 * 24 }, (_, index) => ({
    series: contextSeries,
    openTimeMs: T0 + index * CONTEXT_MS,
    closeTimeMs: T0 + (index + 1) * CONTEXT_MS,
    open: "115", high: "120", low: index === 20 || index === 45 ? "100" : "110", close: "115",
    baseVolume: "1000", quoteVolume: "100000", tradeCount: 20,
    isFinal: true, source: "fixture"
  }));
  const zoneResult = buildSr01Zones(context);
  assert.ok(zoneResult.snapshots.some(zone => zone.type === "support" && zone.eligible));
  const bars = reactionBars(T0 + 7 * DAY, 15 * 24 * REACTION_PER_HOUR).map(bar => ({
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

test("a previously eligible zone stops disqualifying no-zone controls after the registered 1h context invalidation", () => {
  const overrides = new Map([
    [50, { open: "115", high: "120", low: "90", close: "95" }],
    [51, { open: "95", high: "100", low: "90", close: "95" }]
  ]);
  const context = Array.from({ length: 400 }, (_, index) => {
    const row = overrides.get(index) ?? {};
    return {
      series: contextSeries,
      openTimeMs: T0 + index * CONTEXT_MS,
      closeTimeMs: T0 + (index + 1) * CONTEXT_MS,
      open: String(row.open ?? "115"),
      high: String(row.high ?? "120"),
      low: String(index === 20 || index === 45 ? "100" : row.low ?? "110"),
      close: String(row.close ?? "115"),
      baseVolume: "1000", quoteVolume: "100000", tradeCount: 20,
      isFinal: true, source: "fixture"
    };
  });
  const zoneResult = buildSr01Zones(context);
  const support = zoneResult.snapshots.filter(zone => zone.type === "support" && zone.eligible);
  assert.ok(support.length > 0);
  const original = support[0];
  const candidateTime = T0 + 52 * CONTEXT_MS;
  const eventTime = candidateTime + 7 * DAY;
  const bars = reactionBars(candidateTime, (7 * 24 + 2) * REACTION_PER_HOUR).map(bar => ({
    ...bar,
    open: "100", high: "102", low: "98", close: "100"
  }));
  // The event must sit in the candidate's ATR regime: use the context ATR known at the
  // candidate open. (The former fixed "2" ATR was ~5x outside the regime, so the test
  // could never match — it failed before the SR01 v2 refactor too.)
  const atrAtCandidate = buildSr01AtrSeries(context).filter(point => point.knownAtMs <= candidateTime).at(-1);
  assert.ok(atrAtCandidate);
  const result = buildSr01MatchedPlacebos([{ ...event(eventTime), atrAtApproach: atrAtCandidate.atr }], zoneResult, context, bars, {
    matchingWindowDays: 8,
    maximumAtrPercentRelativeDifference: "2",
    minimumSeparationHours: 48
  });
  assert.equal(result.matched.length, 1);
  assert.equal(result.matched[0].candidateOpenTimeMs, candidateTime);
  assert.ok(result.eligibleNoZoneCandidateCount > 0);
});

test("non-touch events are reported as unmatched and cannot become placebo outcomes", () => {
  const context = contextBars(22 * 24);
  const zoneResult = buildSr01Zones(context);
  const bars = reactionBars(T0 + 7 * DAY, 15 * 24 * REACTION_PER_HOUR);
  const result = buildSr01MatchedPlacebos([
    event(T0 + 21 * DAY),
    { ...event(T0 + 20 * DAY), episodeId: "gap-event", classification: "gap_through" }
  ], zoneResult, context, bars);
  assert.ok(result.unmatched.some(row => row.episodeId === "gap-event" && row.reason === "not_a_touch_event"));
  assert.equal(result.matched.some(row => row.matchedEpisodeId === "gap-event"), false);
});

test("matching fails closed on market-series mismatches and malformed configuration", () => {
  const context = contextBars(22 * 24);
  const zoneResult = buildSr01Zones(context);
  const bars = reactionBars(T0 + 7 * DAY, 15 * 24 * REACTION_PER_HOUR);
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
