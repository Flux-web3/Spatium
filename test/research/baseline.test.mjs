import assert from "node:assert/strict";
import test from "node:test";

import { PROVISIONAL_BASELINE_POLICY, computeSlotBaseline, computeUnalignedControl } from "../../packages/research/dist/index.js";
import { DAY, HOUR, T0, candlesFromCloses, series } from "../helpers/candles.mjs";

const hourly = series({ timeframe: "1h" });
// 10 days of hourly candles; every day at 14:00 UTC volume is 5x the rest of the day.
function sessionCandles(days = 10, { spikeHour = 14, base = 1000, spike = 5000, drop = [] } = {}) {
  const closes = Array.from({ length: days * 24 }, () => 100);
  return candlesFromCloses(closes, {
    seriesKey: hourly,
    quoteVolume: i => (drop.includes(i) ? null : (i % 24 === spikeHour ? spike : base))
  }).map(c => (c.quoteVolume === "null" ? { ...c, quoteVolume: null } : c));
}

function input(candles, observation, overrides = {}) {
  return {
    series: hourly,
    candlesByOpenTime: new Map(candles.map(c => [c.openTimeMs, c])),
    historyStartMs: candles[0].openTimeMs,
    observationOpenTimeMs: observation,
    evaluatedAtMs: observation + HOUR,
    policy: PROVISIONAL_BASELINE_POLICY,
    ...overrides
  };
}

test("a recurring session spike is not abnormal against like-for-like slots", () => {
  const candles = sessionCandles();
  const observation = T0 + 9 * DAY + 14 * HOUR;
  const aligned = computeSlotBaseline(input(candles, observation));
  assert.equal(aligned.status, "ready");
  assert.equal(aligned.rawVolume, "5000");
  assert.equal(aligned.baselineMean, "5000");
  assert.equal(aligned.relativeVolume, "1");
  assert.equal(aligned.sampleCount, 7);
  assert.deepEqual(aligned.sampleOpenTimes, [1, 2, 3, 4, 5, 6, 7].map(k => observation - k * DAY));
  const unaligned = computeUnalignedControl(input(candles, observation));
  assert.ok(Number(unaligned.relativeVolume) > 3, "the unaligned control would wrongly flag the normal session spike");
});

test("raw volume, baseline, sample count, version and RVOL are separately observable", () => {
  const candles = sessionCandles();
  const result = computeSlotBaseline(input(candles, T0 + 9 * DAY + 3 * HOUR));
  assert.deepEqual(
    { raw: result.rawVolume, mean: result.baselineMean, n: result.sampleCount, req: result.requiredSamples, v: result.policyVersion, provisional: result.provisional, rvol: result.relativeVolume },
    { raw: "1000", mean: "1000", n: 7, req: 5, v: "vie-baseline-slot-v1", provisional: true, rvol: "1" }
  );
});

test("warm-up and insufficient samples suppress the baseline; missing history is never zero", () => {
  const candles = sessionCandles(4);
  const warm = computeSlotBaseline(input(candles, T0 + 3 * DAY + 14 * HOUR));
  assert.equal(warm.status, "warmup");
  assert.equal(warm.baselineMean, null);
  assert.equal(warm.relativeVolume, null);
  assert.equal(warm.excluded.filter(e => e.reason === "before_history").length, 4);

  const full = sessionCandles(10);
  const holes = full.filter(c => ![2, 3, 4].map(d => T0 + (9 - d) * DAY + 14 * HOUR).includes(c.openTimeMs));
  const thin = computeSlotBaseline(input(holes, T0 + 9 * DAY + 14 * HOUR, { historyStartMs: T0 }));
  assert.equal(thin.status, "insufficient_sample");
  assert.equal(thin.sampleCount, 4);
  assert.equal(thin.excluded.filter(e => e.reason === "missing").length, 3);
  assert.equal(thin.baselineMean, null);
});

test("current missing, unreported volume, stale, zero and floor states are explicit", () => {
  const candles = sessionCandles();
  const observation = T0 + 9 * DAY + 14 * HOUR;
  assert.equal(computeSlotBaseline(input(candles.filter(c => c.openTimeMs !== observation), observation)).status, "current_missing");
  const stale = computeSlotBaseline(input(candles, observation, { evaluatedAtMs: observation + 10 * HOUR, policy: { ...PROVISIONAL_BASELINE_POLICY, maxCurrentAgeMs: HOUR } }));
  assert.equal(stale.status, "current_stale");
  const zeros = candlesFromCloses(Array.from({ length: 240 }, () => 100), { seriesKey: hourly, quoteVolume: i => (i === 239 ? 50 : 0) });
  const zero = computeSlotBaseline(input(zeros, zeros.at(-1).openTimeMs));
  assert.equal(zero.status, "zero_baseline");
  assert.equal(zero.baselineMean, "0");
  assert.equal(zero.relativeVolume, null, "no infinite ratio");
  const floor = computeSlotBaseline(input(candles, observation, { policy: { ...PROVISIONAL_BASELINE_POLICY, minimumBaselineValue: "100000" } }));
  assert.equal(floor.status, "below_floor");
  const nullVolume = candles.map(c => (c.openTimeMs === observation ? { ...c, quoteVolume: null } : c));
  assert.equal(computeSlotBaseline(input(nullVolume, observation)).status, "current_volume_unreported");
});

test("outliers are flagged by the robust secondary detector without changing the primary mean", () => {
  const candles = sessionCandles().map(c => (c.openTimeMs === T0 + 7 * DAY + 3 * HOUR ? { ...c, quoteVolume: "50000" } : c));
  const result = computeSlotBaseline(input(candles, T0 + 9 * DAY + 3 * HOUR));
  assert.equal(result.robust.median, "1000");
  assert.deepEqual(result.robust.outlierOpenTimes, [T0 + 7 * DAY + 3 * HOUR]);
  assert.equal(result.baselineMean, "8000", "approved arithmetic mean includes the outlier");
});

test("series are never blended and unsupported timeframes are refused", () => {
  const candles = sessionCandles();
  const foreign = candles.map(c => (c.openTimeMs === T0 + 8 * DAY + 14 * HOUR ? { ...c, series: series({ timeframe: "1h", venue: "bybit" }) } : c));
  assert.throws(() => computeSlotBaseline(input(foreign, T0 + 9 * DAY + 14 * HOUR)), /another series/);
  const daily = candlesFromCloses(Array.from({ length: 10 }, () => 1), { seriesKey: series({ timeframe: "1d" }) });
  const result = computeSlotBaseline({ ...input(daily, daily.at(-1).openTimeMs), series: series({ timeframe: "1d" }) });
  assert.equal(result.status, "ready");
  assert.equal(result.thinDailySample, true);
});
