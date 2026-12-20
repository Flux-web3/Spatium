import assert from "node:assert/strict";
import test from "node:test";

import {
  FREE_PLAN_QUOTA_BYTES, PRODUCTION_MEASUREMENT_2026_12_20, STORAGE_SCENARIOS,
  applyScenario, capacityStatus, cleanupProcedure, growthRate, physicalAfterDeletes, projectStorage,
} from "../../apps/worker/dist/storage-diagnostics.js";

const model = PRODUCTION_MEASUREMENT_2026_12_20;
const byId = (id) => STORAGE_SCENARIOS.find((s) => s.id === id);

test("capacityStatus applies the same thresholds as vie.storage_forecast", () => {
  const q = 1_000;
  assert.equal(capacityStatus(1_000, q, 1).status, "over_quota");
  assert.equal(capacityStatus(1_000, q, 1).daysToQuota, 0);
  assert.equal(capacityStatus(900, q, 50).status, "critical"); // 2 days left
  assert.equal(capacityStatus(810, q, 0).status, "warning"); // above 80 % with no growth
  assert.equal(capacityStatus(100, q, 30).status, "ok"); // exactly 30 days left is not < 30, and 10 % is under the ratio
  assert.equal(capacityStatus(100, q, 31).status, "warning"); // 29 days left
  assert.equal(capacityStatus(100, q, 1).status, "ok");
  assert.equal(capacityStatus(100, q, null).status, "insufficient_samples");
  assert.throws(() => capacityStatus(1, 0, 1));
});

test("growthRate recovers the slope of noisy linear samples and refuses too few points", () => {
  const start = Date.parse("2026-12-01T03:17:00Z");
  const perDay = 27_500_000;
  const samples = Array.from({ length: 10 }, (_, i) => ({
    at: new Date(start + i * 86_400_000).toISOString(),
    bytes: 500_000_000 + perDay * i + (i % 2 === 0 ? 400_000 : -400_000),
  }));
  const rate = growthRate(samples);
  assert.ok(rate !== null && Math.abs(rate - perDay) / perDay < 0.01, `rate ${rate}`);
  assert.equal(growthRate(samples.slice(0, 1)), null);
  assert.equal(growthRate([samples[0], { ...samples[0] }]), null, "no time spread → no rate");
});

test("every scenario starts from the measured database size before any one-off action", () => {
  for (const s of STORAGE_SCENARIOS) {
    const day0 = projectStorage(model, s, 0).logicalBytes;
    const oneOff = (s.droppedBytes ?? 0) + applyScenario(model, s).reduce((a, c, i) => {
      const original = model.components[i];
      return a + (original.currentRows - c.currentRows) * original.bytesPerRow;
    }, 0);
    assert.ok(Math.abs(day0 + oneOff - model.databaseBytes) < 2, `${s.id}: ${day0} + ${oneOff} ≠ ${model.databaseBytes}`);
  }
});

test("bounded components converge to rowsPerDay × retention; unbounded ones grow linearly", () => {
  const s = byId("apply_045");
  const late = projectStorage(model, s, 365);
  const later = projectStorage(model, s, 730);
  for (const c of applyScenario(model, s)) {
    const a = late.components.find((p) => p.name === c.name);
    const b = later.components.find((p) => p.name === c.name);
    if (c.retentionDays === null) assert.equal(b.rows - a.rows, Math.round(c.rowsPerDay * 365), c.name);
    else assert.equal(a.rows, Math.round(c.rowsPerDay * c.retentionDays), c.name);
  }
});

test("status quo exceeds the quota and keeps growing; 045+046 removes the two large unbounded sources", () => {
  const quo = projectStorage(model, byId("status_quo_039"), 30);
  assert.equal(quo.status, "over_quota");
  assert.ok(quo.unboundedComponents.includes("market_candles.mirror_5m"));
  assert.ok(quo.unboundedComponents.includes("volume_baseline_observations"));
  const fixed = projectStorage(model, byId("apply_045_046"), 30);
  assert.ok(!fixed.unboundedComponents.includes("market_candles.mirror_5m"));
  assert.ok(!fixed.unboundedComponents.includes("volume_baseline_observations"));
  // What remains unbounded is slow: under 1 MB/day of daily candles and surge events.
  const slow = projectStorage(model, byId("apply_045_046"), 395).logicalBytes - projectStorage(model, byId("apply_045_046"), 30).logicalBytes;
  assert.ok(slow / 365 < 1_000_000, `residual growth ${slow / 365} B/day`);
  assert.ok(fixed.logicalBytes < quo.logicalBytes);
});

test("shorter retention never projects more storage than longer retention", () => {
  for (const day of [0, 7, 14, 30, 90]) {
    const long = projectStorage(model, byId("apply_045_046_050"), day).logicalBytes;
    const short = projectStorage(model, byId("apply_045_046_050_obs7_bars9"), day).logicalBytes;
    assert.ok(short <= long, `day ${day}: ${short} > ${long}`);
  }
});

test("projection rejects invalid days and the quota constant is the strict decimal reading", () => {
  assert.throws(() => projectStorage(model, STORAGE_SCENARIOS[0], -1));
  assert.throws(() => projectStorage(model, STORAGE_SCENARIOS[0], Number.NaN));
  assert.equal(FREE_PLAN_QUOTA_BYTES, 500_000_000);
});

test("deletes do not shrink physical size until a rewrite", () => {
  const r = physicalAfterDeletes(236_000_000, 30_000_000);
  assert.equal(r.physicalBytes, 236_000_000);
  assert.equal(r.reclaimableByRewrite, 206_000_000);
  assert.equal(physicalAfterDeletes(10, 20).reclaimableByRewrite, 0);
});

test("cleanup procedure: backup first, dry run before deletes, rewrite after deletes, every write needs approval", () => {
  const steps = cleanupProcedure();
  assert.deepEqual(steps.map((s) => s.order), steps.map((_, i) => i + 1));
  const idx = (re) => steps.findIndex((s) => re.test(`${s.action} ${s.sql ?? ""}`));
  const backup = idx(/backup/i);
  const dry = idx(/p_dry_run\s*=>\s*true|dry run/i);
  const apply = idx(/in batches/i);
  const vacuum = idx(/VACUUM/i);
  const integrity = idx(/integrity/i);
  assert.equal(backup, 0);
  assert.ok(dry > backup && apply > dry && vacuum > apply && integrity > vacuum, JSON.stringify({ backup, dry, apply, vacuum, integrity }));
  assert.match(steps[vacuum].lock, /ACCESS EXCLUSIVE/);
  for (const s of steps) {
    if (s.sql !== null && /\b(DELETE|VACUUM|retire_redundant_mirror_candles\([^)]*false|migrat)/i.test(`${s.action} ${s.sql}`)) {
      assert.match(s.approval, /owner/i, `step ${s.order} must require owner approval`);
    }
  }
});
