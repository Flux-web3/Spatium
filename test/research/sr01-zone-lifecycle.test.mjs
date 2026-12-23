import assert from "node:assert/strict";
import test from "node:test";
import { sr01ZoneLifecycle, sr01Strength, DEFAULT_SR01_LIFECYCLE_CONFIG } from "../../packages/research/dist/index.js";

const M15 = 900_000, T0 = Date.UTC(2026, 1, 1);
const zone = (o = {}) => ({ zoneId: "z1", revision: 1, type: "support", seriesKey: "k", configHash: "h", firstPivotOpenTimeMs: T0 - 10 * M15, createdKnownAtMs: T0,
  knownAtMs: T0, lastMemberKnownAtMs: T0, expiresAtMs: T0 + 30 * 86_400_000, center: "100", halfWidth: "0.5", lower: "99.5", upper: "100.5",
  pivotMemberCount: 2, eligible: true, members: [], ...o });
const bars = (closes) => closes.map((c, k) => ({ openTimeMs: T0 + k * M15, open: k === 0 ? c : closes[k - 1], high: Math.max(c, k === 0 ? c : closes[k - 1]) + 0.05, low: Math.min(c, k === 0 ? c : closes[k - 1]) - 0.05, close: c, volume: 1 }));

test("touch then reaction away from support raises strength", () => {
  const ev = sr01ZoneLifecycle([zone()], bars([103, 102, 100.2, 101, 102.2]), M15);
  assert.deepEqual(ev.map(e => e.type), ["touch", "reaction"]);
  assert.ok(ev[1].strengthAfter > ev[0].strengthAfter);
});

test("touch, breakout through support, then a retest that holds below", () => {
  // The retest bar's high reaches the zone's lower edge (99.5) and it closes below: held.
  const held = sr01ZoneLifecycle([zone()], bars([103, 100.2, 98.6, 98, 99.46]), M15);
  assert.deepEqual(held.map(e => e.type), ["touch", "reaction_failed", "breakout", "retest_held"]);
  // Closing back inside the zone is a failed retest.
  const failed = sr01ZoneLifecycle([zone()], bars([103, 100.2, 98.6, 98, 99.6]), M15);
  assert.equal(failed.at(-1).type, "retest_failed");
});

test("a revision is not used before it is known, and expiry ends the zone", () => {
  const late = zone({ knownAtMs: T0 + 3 * M15 });
  const ev = sr01ZoneLifecycle([late], bars([100.1, 100.2, 100.1, 103, 100.2]), M15);
  assert.ok(ev.every(e => e.knownAtMs >= T0 + 3 * M15), "no events from bars closed before the zone was known");
  const exp = sr01ZoneLifecycle([zone({ expiresAtMs: T0 + 2 * M15 })], bars([103, 103, 103, 103]), M15);
  assert.equal(exp.at(-1).type, "expired");
});

test("lifecycle is causal: events up to a bar do not change when later bars change", () => {
  const base = [103, 102, 100.2, 101, 99, 98.5, 99.7, 101, 100.3, 102, 101.5, 100.1];
  const full = sr01ZoneLifecycle([zone()], bars(base), M15);
  for (let cut = 3; cut < base.length; cut++) {
    const altered = base.map((c, k) => k <= cut ? c : 150 - c);
    const a = sr01ZoneLifecycle([zone()], bars(altered), M15).filter(e => e.knownAtMs <= T0 + (cut + 1) * M15);
    assert.deepEqual(a, full.filter(e => e.knownAtMs <= T0 + (cut + 1) * M15));
  }
});

test("strength: more members and reactions are stronger, failures weaker, and it decays with age", () => {
  const h = DEFAULT_SR01_LIFECYCLE_CONFIG.strengthHalfLifeDays;
  assert.ok(sr01Strength(3, 0, 0, 0, h) > sr01Strength(2, 0, 0, 0, h));
  assert.ok(sr01Strength(2, 2, 0, 0, h) > sr01Strength(2, 1, 0, 0, h));
  assert.ok(sr01Strength(2, 1, 1, 0, h) < sr01Strength(2, 1, 0, 0, h));
  assert.ok(Math.abs(sr01Strength(2, 1, 0, h * 86_400_000, h) - sr01Strength(2, 1, 0, 0, h) / 2) < 1e-12);
  assert.throws(() => sr01ZoneLifecycle([zone()], bars([1, 2]), M15, { ...DEFAULT_SR01_LIFECYCLE_CONFIG, reactionWindowBars: 0 }));
});
