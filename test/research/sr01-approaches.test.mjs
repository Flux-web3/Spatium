import assert from "node:assert/strict";
import test from "node:test";
import { annotateSr01EpisodeDependence, buildSr01Zones, extractSr01TouchEpisodes } from "../../packages/research/dist/index.js";

const HOUR = 60 * 60 * 1000;
const FOUR_HOURS = 4 * HOUR;
const T0 = Date.UTC(2024, 0, 1);
const fourHourSeries = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "4h" };
const oneHourSeries = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };

function context4h(count, omit = new Set(), overrides = new Map()) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    if (omit.has(i)) continue;
    const row = overrides.get(i) ?? {};
    const low = row.low ?? (i === 20 || i === 45 ? "90" : "99");
    out.push({
      series: fourHourSeries,
      openTimeMs: T0 + i * FOUR_HOURS,
      closeTimeMs: T0 + (i + 1) * FOUR_HOURS,
      open: String(row.open ?? "100"), high: String(row.high ?? "101"), low: String(low), close: String(row.close ?? "100"),
      baseVolume: "1000", quoteVolume: "100000", tradeCount: 20,
      isFinal: true, source: "fixture"
    });
  }
  return out;
}

function reaction1h(rows) {
  return rows.map((row, index) => ({
    series: oneHourSeries,
    openTimeMs: row.time,
    closeTimeMs: row.time + HOUR,
    open: row.open, high: row.high, low: row.low, close: row.close,
    baseVolume: "100", quoteVolume: "10000", tradeCount: 10,
    isFinal: true, source: "fixture"
  }));
}

function testZones() {
  const fourHour = context4h(130);
  const result = buildSr01Zones(fourHour);
  const eligibleSupport = result.snapshots.filter(z => z.type === "support" && z.eligible);
  assert.ok(eligibleSupport.length > 0, "fixture must create an eligible support zone");
  return { fourHour, result, zone: eligibleSupport.at(-1) };
}

test("support first-approach episodes are emitted once and re-arm only after a 0.5 ATR move", () => {
  const { fourHour, result, zone } = testZones();
  const start = zone.knownAtMs;
  const bars = reaction1h([
    { time: start - HOUR, open: "99", high: "101", low: "98", close: "100" },
    { time: start, open: "100", high: "101", low: zone.upper, close: "91" },
    { time: start + HOUR, open: "91", high: "101", low: "91", close: "100" },
    { time: start + 2 * HOUR, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  const episodes = extractSr01TouchEpisodes(result, fourHour, bars);
  assert.equal(episodes.length, 2);
  assert.deepEqual(episodes.map(e => e.approachCandleOpenTimeMs), [start, start + 2 * HOUR]);
  assert.ok(episodes.every(e => e.classification === "touch" && e.confirmation));
  assert.ok(episodes.every(e => e.knownAtMs === e.approachCandleOpenTimeMs + HOUR));
  assert.equal(episodes[0].zoneId, episodes[1].zoneId);
});

test("a 1h candle before the pivot confirmation close cannot see the zone", () => {
  const { fourHour, result, zone } = testZones();
  const start = zone.knownAtMs;
  const bars = reaction1h([
    { time: start - HOUR, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  assert.deepEqual(extractSr01TouchEpisodes(result, fourHour, bars), []);
});

test("gap-through events are retained but never classified as confirmed bounces", () => {
  const { fourHour, result, zone } = testZones();
  const start = zone.knownAtMs;
  const bars = reaction1h([
    { time: start - HOUR, open: "99", high: "101", low: "98", close: "100" },
    { time: start, open: "80", high: "85", low: "79", close: "82" }
  ]);
  const episodes = extractSr01TouchEpisodes(result, fourHour, bars);
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].classification, "gap_through");
  assert.equal(episodes[0].confirmation, false);
  assert.equal(episodes[0].confirmationReason, "none");
});

test("a full OHLC cross through both zone boundaries is marked ambiguous, not a bounce", () => {
  const { fourHour, result, zone } = testZones();
  const start = zone.knownAtMs;
  const bars = reaction1h([
    { time: start - HOUR, open: "99", high: "101", low: "98", close: "100" },
    { time: start, open: "100", high: "102", low: "80", close: "91" }
  ]);
  const episodes = extractSr01TouchEpisodes(result, fourHour, bars);
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].classification, "ambiguous_full_cross");
  assert.equal(episodes[0].confirmation, false);
});

test("stale 4h ATR after a data gap suppresses touch extraction", () => {
  const fourHour = context4h(60, new Set([49, 50]));
  const result = buildSr01Zones(fourHour);
  const zone = result.snapshots.filter(z => z.type === "support" && z.eligible).at(-1);
  assert.ok(zone);
  const start = T0 + 51 * FOUR_HOURS;
  const bars = reaction1h([
    { time: start - HOUR, open: "99", high: "101", low: "98", close: "100" },
    { time: start, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  assert.deepEqual(extractSr01TouchEpisodes(result, fourHour, bars), []);
});


test("two completed 4h closes beyond the zone invalidate it before the next 1h approach", () => {
  const overrides = new Map([
    [49, { low: "89", close: "89.2" }],
    [50, { low: "89", close: "89.2" }]
  ]);
  const fourHour = context4h(90, new Set(), overrides);
  const result = buildSr01Zones(fourHour);
  const zone = result.snapshots.find(z => z.type === "support" && z.eligible);
  assert.ok(zone);
  const touchTime = zone.knownAtMs + 2 * FOUR_HOURS;
  const bars = reaction1h([
    { time: touchTime - HOUR, open: "99", high: "101", low: "98", close: "100" },
    { time: touchTime, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  assert.deepEqual(extractSr01TouchEpisodes(result, fourHour, bars), []);
});

test("a missing 1h candle resets prior-outside state and suppresses an ambiguous re-entry", () => {
  const { fourHour, result, zone } = testZones();
  const start = zone.knownAtMs;
  const bars = reaction1h([
    { time: start - HOUR, open: "99", high: "101", low: "98", close: "100" },
    { time: start + HOUR, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  assert.deepEqual(extractSr01TouchEpisodes(result, fourHour, bars), []);
});

test("a shallow excursion outside support does not arm a first approach", () => {
  const { fourHour, result, zone } = testZones();
  const start = zone.knownAtMs;
  const nearOutside = String(Number(zone.upper) + Number(0.1 * Number(zone.halfWidth)));
  const bars = reaction1h([
    { time: start - HOUR, open: nearOutside, high: String(Number(nearOutside) + 0.2), low: String(Number(nearOutside) - 0.2), close: nearOutside },
    { time: start, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  assert.deepEqual(extractSr01TouchEpisodes(result, fourHour, bars), []);
});

test("overlapping 48h outcome windows are grouped, same-candle zone hits share one interaction id", () => {
  const base = {
    seriesKey: "binance:spot:BTCUSDT:1h",
    zoneType: "support",
    classification: "touch",
    approachCandleOpenTimeMs: T0,
    knownAtMs: T0 + HOUR,
    atrAtApproach: "2",
    confirmation: true,
    confirmationReason: "support_close_above_midpoint"
  };
  const source = [
    { ...base, episodeId: "zone-a", zoneId: "a" },
    { ...base, episodeId: "zone-b", zoneId: "b" },
    { ...base, episodeId: "later", zoneId: "c", approachCandleOpenTimeMs: T0 + 24 * HOUR, knownAtMs: T0 + 25 * HOUR },
    { ...base, episodeId: "separate", zoneId: "d", approachCandleOpenTimeMs: T0 + 72 * HOUR, knownAtMs: T0 + 73 * HOUR }
  ];
  const result = annotateSr01EpisodeDependence(source);
  assert.equal(result[0].interactionGroupId, result[1].interactionGroupId);
  assert.equal(result[0].dependenceClusterId, result[1].dependenceClusterId);
  assert.equal(result[0].dependenceClusterId, result[2].dependenceClusterId);
  assert.notEqual(result[0].dependenceClusterId, result[3].dependenceClusterId);
  assert.equal(Object.isFrozen(result[0]), true);
});

test("a zone invalidated during an hourly-data gap stays invalid after a later zone revision", () => {
  const overrides = new Map([
    [49, { low: "89.4", close: "89.4" }],
    [50, { low: "89.4", close: "89.4" }]
  ]);
  const fourHour = context4h(60, new Set(), overrides);
  const result = buildSr01Zones(fourHour);
  const eligible = result.snapshots.filter(zone => zone.type === "support" && zone.eligible);
  assert.ok(eligible.length >= 2);
  const original = eligible[0];
  const revised = eligible.at(-1);
  assert.equal(original.zoneId, revised.zoneId);
  assert.ok(revised.revision > original.revision);
  const touchTime = revised.knownAtMs + HOUR;
  const bars = reaction1h([
    { time: touchTime - HOUR, open: "100", high: "101", low: "99", close: "100" },
    { time: touchTime, open: "100", high: "101", low: revised.upper, close: "91" }
  ]);
  assert.deepEqual(extractSr01TouchEpisodes(result, fourHour, bars), []);
});

test("mismatched venue/product/symbol and mixed timeframe series are refused", () => {
  const { fourHour, result, zone } = testZones();
  const start = zone.knownAtMs;
  const badSeries = reaction1h([
    { time: start - HOUR, open: "99", high: "101", low: "98", close: "100" },
    { time: start, open: "100", high: "101", low: zone.upper, close: "91" }
  ]).map((bar, index) => index === 1
    ? { ...bar, series: { ...bar.series, venue: "bybit" } }
    : bar);
  assert.throws(() => extractSr01TouchEpisodes(result, fourHour, badSeries), /exactly one 1h series/u);
});
