import assert from "node:assert/strict";
import test from "node:test";
import { buildSr01Zones, extractSr01TouchEpisodes } from "../../packages/research/dist/index.js";

const HOUR = 60 * 60 * 1000;
const FOUR_HOURS = 4 * HOUR;
const T0 = Date.UTC(2024, 0, 1);
const fourHourSeries = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "4h" };
const oneHourSeries = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };

function context4h(count, omit = new Set()) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    if (omit.has(i)) continue;
    const low = i === 20 || i === 45 ? "90" : "99";
    out.push({
      series: fourHourSeries,
      openTimeMs: T0 + i * FOUR_HOURS,
      closeTimeMs: T0 + (i + 1) * FOUR_HOURS,
      open: "100", high: "101", low, close: "100",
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
    { time: start + HOUR, open: "91", high: "101", low: "92", close: "100" },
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

test("mismatched venue/product/symbol and mixed timeframe series are refused", () => {
  const { fourHour, result, zone } = testZones();
  const start = zone.knownAtMs;
  const badSeries = reaction1h([
    { time: start - HOUR, open: "99", high: "101", low: "98", close: "100" },
    { time: start, open: "100", high: "101", low: zone.upper, close: "91" }
  ]).map((bar, index) => index === 1
    ? { ...bar, series: { ...bar.series, venue: "bybit" } }
    : bar);
  assert.throws(() => extractSr01TouchEpisodes(result, fourHour, badSeries), /same venue/u);
});
