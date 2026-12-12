import assert from "node:assert/strict";
import test from "node:test";
import { buildSr01Zones, DEFAULT_SR01_ZONE_CONFIG, sr01ZoneConfigHash } from "../../packages/research/dist/index.js";
import { decMax, decMul } from "../../packages/domain/dist/index.js";

const FOUR_HOURS = 4 * 60 * 60 * 1000;
const T0 = Date.UTC(2024, 0, 1);
const series = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "4h" };

function candles(count, overrides = new Map(), { omit = new Set() } = {}) {
  const rows = [];
  let previousClose = "100";
  for (let i = 0; i < count; i += 1) {
    if (omit.has(i)) continue;
    const row = overrides.get(i) ?? {};
    const open = String(row.open ?? previousClose);
    const close = String(row.close ?? "100");
    const high = String(row.high ?? "101");
    const low = String(row.low ?? "99");
    rows.push({
      series, openTimeMs: T0 + i * FOUR_HOURS, closeTimeMs: T0 + (i + 1) * FOUR_HOURS,
      open, high, low, close, baseVolume: "1000", quoteVolume: "100000", tradeCount: 20,
      isFinal: true, source: "fixture"
    });
    previousClose = close;
  }
  return rows;
}

function reversalFixtures() {
  const overrides = new Map();
  for (const i of [20, 45]) overrides.set(i, { low: "90", close: "100" });
  for (const i of [70, 95]) overrides.set(i, { high: "110", close: "100" });
  return candles(130, overrides);
}

test("detects confirmed swing lows/highs and clusters same-side pivots into stable zones", () => {
  const result = buildSr01Zones(reversalFixtures());
  const supports = result.pivots.filter(p => p.type === "support");
  const resistances = result.pivots.filter(p => p.type === "resistance");
  assert.deepEqual(supports.map(p => p.pivotOpenTimeMs), [T0 + 20 * FOUR_HOURS, T0 + 45 * FOUR_HOURS]);
  assert.deepEqual(resistances.map(p => p.pivotOpenTimeMs), [T0 + 70 * FOUR_HOURS, T0 + 95 * FOUR_HOURS]);
  assert.equal(supports[0].knownAtMs, T0 + 24 * FOUR_HOURS);
  assert.equal(resistances[0].knownAtMs, T0 + 74 * FOUR_HOURS);
  const supportSnapshots = result.snapshots.filter(s => s.type === "support");
  const resistanceSnapshots = result.snapshots.filter(s => s.type === "resistance");
  assert.equal(supportSnapshots.length, 2);
  assert.equal(resistanceSnapshots.length, 2);
  assert.equal(supportSnapshots[0].eligible, false);
  assert.equal(supportSnapshots[1].eligible, true);
  assert.equal(supportSnapshots[1].pivotMemberCount, 2);
  assert.equal(supportSnapshots[0].zoneId, supportSnapshots[1].zoneId);
  assert.equal(resistanceSnapshots[0].zoneId, resistanceSnapshots[1].zoneId);
  assert.notEqual(supportSnapshots[1].zoneId, resistanceSnapshots[1].zoneId);
});

test("ATR widths use the confirmation-time Wilder ATR and exact percentage floor", () => {
  const result = buildSr01Zones(reversalFixtures());
  for (const pivot of result.pivots) {
    const expected = decMax(
      decMul(pivot.atrAtConfirmation, result.config.atrWidthMultiplier),
      decMul(pivot.price, result.config.minimumWidthFraction)
    );
    assert.equal(pivot.halfWidth, expected);
    assert.equal(pivot.knownAtMs, pivot.confirmationCandleOpenTimeMs + FOUR_HOURS);
    assert.equal(Object.isFrozen(pivot), true);
  }
});

test("ATR widths use the confirmation-time Wilder ATR and exact percentage floor", () => {
  const result = buildSr01Zones(reversalFixtures());
  for (const pivot of result.pivots) {
    const expected = decMax(
      decMul(pivot.atrAtConfirmation, result.config.atrWidthMultiplier),
      decMul(pivot.price, result.config.minimumWidthFraction)
    );
    assert.equal(pivot.halfWidth, expected);
    assert.equal(pivot.knownAtMs, pivot.confirmationCandleOpenTimeMs + FOUR_HOURS);
    assert.equal(Object.isFrozen(pivot), true);
  }
});

test("a zone width never contracts below its newest confirmed member width", () => {
  const result = buildSr01Zones(reversalFixtures());
  for (const zone of result.snapshots) {
    const newest = zone.members[zone.members.length - 1];
    assert.ok(newest);
    assert.ok(Number(zone.halfWidth) >= Number(newest.halfWidth));
  }
});

test("pivot plateaus retain the earliest equal extreme, never the later equal candle", () => {
  const overrides = new Map([[30, { high: "110" }], [31, { high: "110" }]]);
  const result = buildSr01Zones(candles(80, overrides));
  const plateauHighs = result.pivots.filter(p => p.type === "resistance" && p.price === "110");
  assert.deepEqual(plateauHighs.map(p => p.pivotOpenTimeMs), [T0 + 30 * FOUR_HOURS]);
});

test("point-in-time prefix invariance: future candles cannot change already-known pivots or snapshots", () => {
  const fullCandles = reversalFixtures();
  const full = buildSr01Zones(fullCandles);
  const firstConfirmationClose = T0 + 24 * FOUR_HOURS;
  const beforeRightConfirmation = buildSr01Zones(fullCandles.slice(0, 23));
  assert.equal(beforeRightConfirmation.pivots.some(p => p.pivotOpenTimeMs === T0 + 20 * FOUR_HOURS), false);
  const beforeRightConfirmation = buildSr01Zones(fullCandles.slice(0, 23));
  assert.equal(beforeRightConfirmation.pivots.some(p => p.pivotOpenTimeMs === T0 + 20 * FOUR_HOURS), false);
  const prefix = buildSr01Zones(fullCandles.slice(0, 24));
  const fullKnownAtCutoff = full.snapshots.filter(s => s.knownAtMs <= firstConfirmationClose);
  assert.deepEqual(prefix.snapshots, fullKnownAtCutoff);
  assert.deepEqual(prefix.pivots, full.pivots.filter(p => p.knownAtMs <= firstConfirmationClose));

  const changedFuture = fullCandles.map((candle, index) => index > 24
    ? { ...candle, high: "200", low: "1", open: "100", close: "100" }
    : candle);
  const changed = buildSr01Zones(changedFuture);
  assert.deepEqual(changed.snapshots.filter(s => s.knownAtMs <= firstConfirmationClose), prefix.snapshots);
});

test("a missing 4h candle splits the series and prevents a pivot from using candles across the gap", () => {
  const overrides = new Map([[20, { low: "90" }]]);
  const withGap = candles(80, overrides, { omit: new Set([21]) });
  const result = buildSr01Zones(withGap);
  assert.equal(result.pivots.some(p => p.pivotOpenTimeMs === T0 + 20 * FOUR_HOURS), false);
});

test("configuration, ordering, timeframe and series identity fail closed", () => {
  assert.throws(() => buildSr01Zones(candles(40), { ...DEFAULT_SR01_ZONE_CONFIG, extra: true }), /exactly the declared/u);
  assert.throws(() => buildSr01Zones(candles(40).reverse()), /strictly increasing/u);
  assert.throws(
    () => buildSr01Zones(candles(40).map(c => ({ ...c, series: { ...c.series, timeframe: "1h" } }))),
    /only 4h/u
  );
  assert.throws(
    () => buildSr01Zones(candles(40).map((c, i) => i === 20 ? { ...c, series: { ...c.series, venue: "bybit" } } : c)),
    /exactly one candle series/u
  );
  assert.throws(() => sr01ZoneConfigHash({ ...DEFAULT_SR01_ZONE_CONFIG, minimumPivotMembers: 1 }), /minimumPivotMembers/u);
  assert.throws(() => buildSr01Zones(candles(40).map((c, i) => i === 20 ? { ...c, isFinal: false } : c)), /Only final candles/u);
  assert.throws(() => buildSr01Zones(candles(40).map((c, i) => i === 20 ? { ...c, isFinal: false } : c)), /Only final candles/u);
});

test("zone expiry prevents an old cluster from absorbing a pivot after its 90-day expiry", () => {
  const overrides = new Map([
    [20, { low: "90" }], [45, { low: "90" }],
    [650, { low: "90" }], [675, { low: "90" }]
  ]);
  const result = buildSr01Zones(candles(700, overrides));
  const support = result.snapshots.filter(s => s.type === "support" && s.eligible);
  const eligibleZoneIds = [...new Set(support.map(s => s.zoneId))];
  assert.equal(eligibleZoneIds.length, 2);
  assert.notEqual(eligibleZoneIds[0], eligibleZoneIds[1]);
});

test("same input and config are byte-stable across repeated runs", () => {
  const input = reversalFixtures();
  assert.deepEqual(buildSr01Zones(input), buildSr01Zones(input));
  assert.match(sr01ZoneConfigHash(), /^[0-9a-f]{64}$/u);
});
