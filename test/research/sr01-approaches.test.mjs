import assert from "node:assert/strict";
import test from "node:test";
import { annotateSr01EpisodeDependence, buildSr01Zones, extractSr01TouchEpisodes } from "../../packages/research/dist/index.js";

const HOUR = 60 * 60 * 1000;
const CONTEXT_MS = HOUR; // SR01 v2: 1h context (4h/daily prohibited)
const REACTION_MS = 15 * 60 * 1000; // SR01 v2: 15m reaction bars
const T0 = Date.UTC(2024, 0, 1);
const contextSeries = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };
const reactionSeries = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "15m" };

function contextBars(count, omit = new Set(), overrides = new Map()) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    if (omit.has(i)) continue;
    const row = overrides.get(i) ?? {};
    const low = row.low ?? (i === 20 || i === 45 ? "90" : "99");
    out.push({
      series: contextSeries,
      openTimeMs: T0 + i * CONTEXT_MS,
      closeTimeMs: T0 + (i + 1) * CONTEXT_MS,
      open: String(row.open ?? "100"), high: String(row.high ?? "101"), low: String(low), close: String(row.close ?? "100"),
      baseVolume: "1000", quoteVolume: "100000", tradeCount: 20,
      isFinal: true, source: "fixture"
    });
  }
  return out;
}

function reactionBars(rows) {
  return rows.map((row, index) => ({
    series: reactionSeries,
    openTimeMs: row.time,
    closeTimeMs: row.time + REACTION_MS,
    open: row.open, high: row.high, low: row.low, close: row.close,
    baseVolume: "100", quoteVolume: "10000", tradeCount: 10,
    isFinal: true, source: "fixture"
  }));
}

function testZones() {
  const context = contextBars(130);
  const result = buildSr01Zones(context);
  const eligibleSupport = result.snapshots.filter(z => z.type === "support" && z.eligible);
  assert.ok(eligibleSupport.length > 0, "fixture must create an eligible support zone");
  return { context, result, zone: eligibleSupport.at(-1) };
}

test("support first-approach episodes are emitted once and re-arm only after a 0.5 ATR move", () => {
  const { context, result, zone } = testZones();
  const start = zone.knownAtMs;
  const bars = reactionBars([
    { time: start - REACTION_MS, open: "99", high: "101", low: "98", close: "100" },
    { time: start, open: "100", high: "101", low: zone.upper, close: "91" },
    { time: start + REACTION_MS, open: "91", high: "101", low: "91", close: "100" },
    { time: start + 2 * REACTION_MS, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  const episodes = extractSr01TouchEpisodes(result, context, bars);
  assert.equal(episodes.length, 2);
  assert.deepEqual(episodes.map(e => e.approachCandleOpenTimeMs), [start, start + 2 * REACTION_MS]);
  assert.ok(episodes.every(e => e.classification === "touch" && e.confirmation));
  assert.ok(episodes.every(e => e.knownAtMs === e.approachCandleOpenTimeMs + REACTION_MS));
  assert.equal(episodes[0].zoneId, episodes[1].zoneId);
});

test("a 1h candle before the pivot confirmation close cannot see the zone", () => {
  const { context, result, zone } = testZones();
  const start = zone.knownAtMs;
  const bars = reactionBars([
    { time: start - REACTION_MS, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  assert.deepEqual(extractSr01TouchEpisodes(result, context, bars), []);
});

test("gap-through events are retained but never classified as confirmed bounces", () => {
  const { context, result, zone } = testZones();
  const start = zone.knownAtMs;
  const bars = reactionBars([
    { time: start - REACTION_MS, open: "99", high: "101", low: "98", close: "100" },
    { time: start, open: "80", high: "85", low: "79", close: "82" }
  ]);
  const episodes = extractSr01TouchEpisodes(result, context, bars);
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].classification, "gap_through");
  assert.equal(episodes[0].confirmation, false);
  assert.equal(episodes[0].confirmationReason, "none");
});

test("a full OHLC cross through both zone boundaries is marked ambiguous, not a bounce", () => {
  const { context, result, zone } = testZones();
  const start = zone.knownAtMs;
  const bars = reactionBars([
    { time: start - REACTION_MS, open: "99", high: "101", low: "98", close: "100" },
    { time: start, open: "100", high: "102", low: "80", close: "91" }
  ]);
  const episodes = extractSr01TouchEpisodes(result, context, bars);
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].classification, "ambiguous_full_cross");
  assert.equal(episodes[0].confirmation, false);
});

test("stale context ATR after a data gap suppresses touch extraction", () => {
  const context = contextBars(60, new Set([49, 50]));
  const result = buildSr01Zones(context);
  const zone = result.snapshots.filter(z => z.type === "support" && z.eligible).at(-1);
  assert.ok(zone);
  const start = T0 + 51 * CONTEXT_MS;
  const bars = reactionBars([
    { time: start - REACTION_MS, open: "99", high: "101", low: "98", close: "100" },
    { time: start, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  assert.deepEqual(extractSr01TouchEpisodes(result, context, bars), []);
});


test("two completed 1h context closes beyond the zone invalidate it before the next 15m approach", () => {
  const overrides = new Map([
    [49, { low: "89", close: "89.2" }],
    [50, { low: "89", close: "89.2" }]
  ]);
  const context = contextBars(90, new Set(), overrides);
  const result = buildSr01Zones(context);
  const zone = result.snapshots.find(z => z.type === "support" && z.eligible);
  assert.ok(zone);
  const touchTime = zone.knownAtMs + 2 * CONTEXT_MS;
  const bars = reactionBars([
    { time: touchTime - REACTION_MS, open: "99", high: "101", low: "98", close: "100" },
    { time: touchTime, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  assert.deepEqual(extractSr01TouchEpisodes(result, context, bars), []);
});

test("a missing 15m reaction candle resets prior-outside state and suppresses an ambiguous re-entry", () => {
  const { context, result, zone } = testZones();
  const start = zone.knownAtMs;
  const bars = reactionBars([
    { time: start - REACTION_MS, open: "99", high: "101", low: "98", close: "100" },
    { time: start + REACTION_MS, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  assert.deepEqual(extractSr01TouchEpisodes(result, context, bars), []);
});

test("a shallow excursion outside support does not arm a first approach", () => {
  const { context, result, zone } = testZones();
  const start = zone.knownAtMs;
  const nearOutside = String(Number(zone.upper) + Number(0.1 * Number(zone.halfWidth)));
  const bars = reactionBars([
    { time: start - REACTION_MS, open: nearOutside, high: String(Number(nearOutside) + 0.2), low: String(Number(nearOutside) - 0.2), close: nearOutside },
    { time: start, open: "100", high: "101", low: zone.upper, close: "91" }
  ]);
  assert.deepEqual(extractSr01TouchEpisodes(result, context, bars), []);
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

test("a zone invalidated during a reaction-data gap stays invalid and is never revised", () => {
  // Two completed 1h context closes below the eligible support's lower bound (89.351)
  // invalidate it while no 15m reaction data exists. The old 89.4 fixture never breached
  // the bound and only passed because its approach candle had invalid OHLC.
  const overrides = new Map([
    [49, { low: "89.2", close: "89.2" }],
    [50, { low: "89.2", close: "89.2" }]
  ]);
  const context = contextBars(60, new Set(), overrides);
  const result = buildSr01Zones(context);
  const eligible = result.snapshots.filter(zone => zone.type === "support" && zone.eligible);
  assert.ok(eligible.length >= 1);
  const original = eligible[0];
  const invalidatedAt = T0 + 51 * CONTEXT_MS;
  assert.equal(result.snapshots.some(zone => zone.zoneId === original.zoneId && zone.knownAtMs > invalidatedAt), false,
    "an invalidated zone must not receive a later revision");
  const touchTime = T0 + 55 * CONTEXT_MS;
  const bars = reactionBars([
    { time: touchTime - REACTION_MS, open: "100", high: "101", low: "99", close: "100" },
    { time: touchTime, open: "100", high: "101", low: original.upper, close: original.upper }
  ]);
  const episodes = extractSr01TouchEpisodes(result, context, bars);
  assert.equal(episodes.some(episode => episode.zoneId === original.zoneId), false);
});

test("mismatched venue/product/symbol and mixed timeframe series are refused", () => {
  const { context, result, zone } = testZones();
  const start = zone.knownAtMs;
  const badSeries = reactionBars([
    { time: start - REACTION_MS, open: "99", high: "101", low: "98", close: "100" },
    { time: start, open: "100", high: "101", low: zone.upper, close: "91" }
  ]).map((bar, index) => index === 1
    ? { ...bar, series: { ...bar.series, venue: "bybit" } }
    : bar);
  assert.throws(() => extractSr01TouchEpisodes(result, context, badSeries), /exactly one 15m series/u);
});
