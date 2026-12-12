// VIE-001 baseline policy framework (vie-baseline-policy-v2): Part F VIE-001 cases.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  BaselinePolicyError, baselinePolicyHash, buildBaselinePolicyComparison, computeBaselineV2, computeSlotBaseline, indexObservations,
  observationsFromCandles, proposedBaselinePolicy, unalignedControlPolicy, validateBaselinePolicy, PROVISIONAL_BASELINE_POLICY, timeframeAnalysis
} from "../../packages/research/dist/index.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const T0 = Date.UTC(2024, 0, 22); // Monday
const SERIES = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };
const P = proposedBaselinePolicy();

function obs(t, value, extra = {}) {
  return { series: SERIES, openTimeMs: t, closeTimeMs: t + HOUR, measure: "quote_turnover", provenance: "candle", value, final: true, flags: [], ...extra };
}
/** Hourly history of `days` days with value(t). */
function history(days, value = () => "1000", tweak = o => o) {
  const out = [];
  for (let t = T0; t < T0 + days * DAY; t += HOUR) {
    const o = tweak(obs(t, value(t)));
    if (o !== null) out.push(o);
  }
  return out;
}
const at = T0 + 10 * DAY + 14 * HOUR;
const run = (observations, policy = P, extra = {}) =>
  computeBaselineV2({ series: SERIES, observations: indexObservations(observations), historyStartMs: T0, observationOpenTimeMs: at, evaluatedAtMs: at + HOUR, policy, ...extra });

test("exact seven-calendar-day window: candidates are t − k·24h, k = 1..7, all inside [t − 7d, t)", () => {
  const o = run(history(11));
  assert.equal(o.status, "ready");
  assert.deepEqual(o.sampleOpenTimes, [1, 2, 3, 4, 5, 6, 7].map(k => at - k * DAY));
  assert.ok(o.sampleOpenTimes.every(t => t >= at - 7 * DAY && t < at));
  assert.equal(o.candidateCount, 7);
});

test("UTC boundaries: a 00:00 UTC observation on 1 February uses 25–31 January 00:00 UTC slots (no DST, month boundary)", () => {
  const feb1 = Date.UTC(2024, 1, 1);
  const o = computeBaselineV2({ series: SERIES, observations: indexObservations(history(11)), historyStartMs: T0, observationOpenTimeMs: feb1, evaluatedAtMs: feb1 + HOUR, policy: P });
  assert.deepEqual(o.sampleOpenTimes.map(t => new Date(t).toISOString()), [31, 30, 29, 28, 27, 26, 25].map(d => `2024-01-${String(d).padStart(2, "0")}T00:00:00.000Z`));
});

test("same-slot alignment: a recurring session is ordinary against like-for-like slots, abnormal against the unaligned control", () => {
  const session = t => (new Date(t).getUTCHours() === 14 ? "5000" : "1000");
  const aligned = run(history(11, session));
  const unaligned = run(history(11, session), unalignedControlPolicy());
  assert.equal(aligned.relativeVolume, "1");
  assert.ok(Number(unaligned.relativeVolume) > 3, "unaligned control flags the recurring session");
  assert.throws(() => validateBaselinePolicy({ ...unalignedControlPolicy(), purpose: "production_candidate" }), BaselinePolicyError, "unaligned can never be production");
});

test("minimum sample enforcement: 4 of 7 eligible with minimum 5 is insufficient; 5 is ready", () => {
  const drop = n => history(11, () => "1000", o => ([1, 2, 3].slice(0, n).some(k => o.openTimeMs === at - k * DAY) ? null : o));
  assert.equal(run(drop(2)).status, "ready");
  const four = run(drop(3));
  assert.equal(four.status, "insufficient_sample");
  assert.equal(four.sampleCount, 4);
  assert.equal(four.baselineMean, null);
  assert.equal(four.relativeVolume, null);
});

test("missing is never zero; a measured zero is a real sample (and can be excluded only by an explicit policy)", () => {
  const missing = run(history(11, () => "1000", o => (o.openTimeMs === at - DAY ? null : o)));
  assert.equal(missing.sampleCount, 6);
  assert.equal(missing.baselineMean, "1000");
  assert.deepEqual(missing.excluded.find(e => e.openTimeMs === at - DAY), { openTimeMs: at - DAY, reason: "missing" });
  const zero = run(history(11, t => (t === at - DAY ? "0" : "1000")));
  assert.equal(zero.sampleCount, 7);
  assert.equal(zero.baselineMean, "857.142857142857");
  const excluded = run(history(11, t => (t === at - DAY ? "0" : "1000")), { ...P, version: P.version + "-zx", measuredZero: "exclude" });
  assert.equal(excluded.sampleCount, 6);
  assert.equal(excluded.excluded[0].reason, "measured_zero_excluded_by_policy");
});

test("partial windows: an open current window is excluded; open historical windows are not samples", () => {
  const current = run(history(11, () => "1000", o => (o.openTimeMs === at ? { ...o, final: false } : o)));
  assert.equal(current.status, "current_incomplete");
  const hist = run(history(11, () => "1000", o => (o.openTimeMs === at - 2 * DAY ? { ...o, final: false } : o)));
  assert.equal(hist.sampleCount, 6);
  assert.ok(hist.excluded.some(e => e.reason === "incomplete"));
});

test("maintenance gaps are excluded with a reason and are never zero; a current maintenance window is reported", () => {
  const flag = (k, f) => o => (o.openTimeMs === at - k * DAY ? { ...o, value: null, flags: [f] } : o);
  const m = run(history(11, () => "1000", flag(3, "maintenance")));
  assert.equal(m.baselineMean, "1000");
  assert.ok(m.excluded.some(e => e.reason === "maintenance"));
  assert.equal(run(history(11, () => "1000", o => (o.openTimeMs === at ? { ...o, flags: ["maintenance"] } : o))).status, "current_maintenance");
});

test("stale observations never silently become valid (historic and current); current age limit applies", () => {
  const s = run(history(11, () => "1000", o => (o.openTimeMs === at - DAY ? { ...o, flags: ["stale"] } : o)));
  assert.ok(s.excluded.some(e => e.reason === "stale"));
  assert.equal(s.sampleCount, 6);
  assert.equal(run(history(11, () => "1000", o => (o.openTimeMs === at ? { ...o, flags: ["stale"] } : o))).status, "current_stale");
  const aged = run(history(11), { ...P, version: P.version + "-age", currentWindow: { partial: "exclude", maxCurrentAgeMs: HOUR } }, { evaluatedAtMs: at + 5 * HOUR });
  assert.equal(aged.status, "current_stale");
  assert.equal(aged.statusReason, "current_window_older_than_max_age");
  assert.ok(run(history(11, () => "1000", o => (o.openTimeMs === at - DAY ? { ...o, flags: ["unverified_mapping"] } : o))).excluded.some(e => e.reason === "unverified_mapping"));
});

test("outlier policy: diagnostic-only keeps the arithmetic mean of all eligible samples; exclusion is a separate, explicit policy", () => {
  const values = t => (t === at - 2 * DAY ? "20000" : "1000");
  const diag = run(history(11, values));
  assert.equal(diag.baselineMean, "3714.285714285714", "mean includes the outlier");
  assert.deepEqual(diag.robust.outlierOpenTimes, [at - 2 * DAY]);
  const ex = run(history(11, values), { ...P, version: P.version + "-ox", outliers: { mode: "exclude_from_eligibility", madThreshold: "5" } });
  assert.equal(ex.baselineMean, "1000");
  assert.equal(ex.sampleCount, 6);
  assert.ok(ex.excluded.some(e => e.reason === "outlier_excluded_by_policy"));
});

test("zero baseline suppresses relative volume (no infinite ratio)", () => {
  const z = run(history(11, t => (t === at ? "500" : "0")));
  assert.equal(z.status, "zero_baseline");
  assert.equal(z.relativeVolume, null);
});

test("volume provenance and measure are never substituted; other series are never blended", () => {
  const h = history(11);
  assert.throws(() => run(h.map((o, i) => (i === 3 ? { ...o, provenance: "trade_derived" } : o))), /provenance/);
  assert.throws(() => run(h.map((o, i) => (i === 3 ? { ...o, measure: "base_volume" } : o))), /measure/);
  assert.throws(() => run(h.map((o, i) => (i === 3 ? { ...o, series: { ...SERIES, productType: "linear_perpetual" } } : o))), /another series/);
  assert.throws(() => run(h.map((o, i) => (i === 3 ? { ...o, series: { ...SERIES, venue: "bybit" } } : o))), /another series/);
  assert.throws(() => run(h.map((o, i) => (i === 3 ? { ...o, series: { ...SERIES, timeframe: "4h" } } : o))), /another series/);
});

test("policy versioning and hashing: stable identity; every semantic change changes the hash; invariants are refused", () => {
  const h = baselinePolicyHash(P);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(baselinePolicyHash(structuredClone(P)), h);
  for (const patch of [{ minimumEligibleSamples: 6 }, { measuredZero: "exclude" }, { floor: { minimumBaselineValue: "1" } }, { outliers: { mode: "diagnostic_only", madThreshold: "4" } },
    { timeframes: { ...P.timeframes, "1d": "supported" } }, { volume: { measure: "base_volume", provenance: "candle" } }]) {
    assert.notEqual(baselinePolicyHash({ ...P, ...patch }), h, JSON.stringify(patch));
  }
  assert.equal(P.status, "provisional", "the proposal is never an approval");
  assert.throws(() => validateBaselinePolicy({ ...P, statistic: "median" }), /arithmetic mean/);
  assert.throws(() => validateBaselinePolicy({ ...P, lookbackCalendarDays: 14 }), /never widened/);
  assert.throws(() => validateBaselinePolicy({ ...P, status: "approved" }), /approval record/);
  assert.throws(() => validateBaselinePolicy({ ...P, currentWindow: { partial: "elapsed_time_normalised", maxCurrentAgeMs: null } }), /elapsed-time/);
  assert.throws(() => validateBaselinePolicy({ ...P, missing: "zero" }), /never zero/);
  assert.throws(() => validateBaselinePolicy({ ...P, minimumEligibleSamples: 8 }), /1\.\.7/);
  assert.doesNotThrow(() => validateBaselinePolicy({ ...P, status: "approved", approval: { decidedBy: "owner", decidedAt: "2026-12-02", reference: "issue #1" } }));
});

test("identical inputs replay identically; a policy change gives a new identity even for the same numbers", () => {
  const a = run(history(11));
  const b = run(history(11), P, { evaluatedAtMs: at + 9 * HOUR });
  assert.equal(a.observationHash, b.observationHash, "no current-age limit: evaluation time does not enter the identity");
  assert.equal(a.inputHash, b.inputHash);
  const changed = run(history(11), { ...P, version: P.version + "-min6", minimumEligibleSamples: 6 });
  assert.equal(changed.baselineMean, a.baselineMean);
  assert.notEqual(changed.policyHash, a.policyHash);
  assert.notEqual(changed.observationHash, a.observationHash);
  const edited = run(history(11, t => (t === at - DAY ? "1001" : "1000")));
  assert.notEqual(edited.inputHash, a.inputHash, "changed input data changes the input hash");
});

test("timeframes: 1d is unsupported under the proposal (lookback never widened); every timeframe has at most 7 aligned samples", () => {
  const daily = { ...SERIES, timeframe: "1d" };
  const days = Array.from({ length: 12 }, (_, i) => ({ ...obs(T0 + i * DAY, "24000"), series: daily, closeTimeMs: T0 + (i + 1) * DAY }));
  const o = computeBaselineV2({ series: daily, observations: indexObservations(days), historyStartMs: T0, observationOpenTimeMs: T0 + 10 * DAY, evaluatedAtMs: T0 + 11 * DAY, policy: P });
  assert.equal(o.status, "unsupported_timeframe");
  assert.match(o.statusReason, /lookback_is_never_widened/);
  const supported = computeBaselineV2({ series: daily, observations: indexObservations(days), historyStartMs: T0, observationOpenTimeMs: T0 + 10 * DAY, evaluatedAtMs: T0 + 11 * DAY,
    policy: { ...P, version: P.version + "-1d", timeframes: { ...P.timeframes, "1d": "supported" } } });
  assert.equal(supported.status, "ready");
  assert.equal(supported.sampleCount, 7);
  const table = timeframeAnalysis();
  assert.deepEqual(table.map(r => r.alignedSamplesMax), [7, 7, 7, 7, 7, 7]);
  assert.deepEqual(table.map(r => r.windowsPerDay), [1440, 288, 96, 24, 6, 1]);
  assert.equal(table.find(r => r.timeframe === "1d").proposedSupport, "unsupported_insufficient_sample");
});

test("candle adapter keeps measures separate; v1 observations now carry their volume field", () => {
  const c = { series: SERIES, openTimeMs: T0, closeTimeMs: T0 + HOUR, open: "1", high: "1", low: "1", close: "1", baseVolume: "2", quoteVolume: null, tradeCount: 1, isFinal: true, source: "fixture" };
  assert.equal(observationsFromCandles([c], "quote_turnover")[0].value, null, "unreported quote turnover is null, never derived from base volume");
  assert.equal(observationsFromCandles([c], "base_volume")[0].value, "2");
  const v1 = computeSlotBaseline({ series: SERIES, candlesByOpenTime: new Map([[T0, c]]), historyStartMs: T0, observationOpenTimeMs: T0, evaluatedAtMs: T0 + HOUR,
    policy: { ...PROVISIONAL_BASELINE_POLICY, volumeField: "baseVolume" } });
  assert.equal(v1.volumeField, "baseVolume");
});

test("the committed policy comparison equals a fresh deterministic regeneration and keeps fixture evidence separate", () => {
  const committed = JSON.parse(readFileSync(new URL("../../research/vie001/baseline-policy-comparison.v1.json", import.meta.url), "utf8"));
  const fresh = JSON.parse(JSON.stringify(buildBaselinePolicyComparison()));
  assert.deepEqual(fresh, committed);
  assert.match(committed.evidenceClass, /not_real_market_evidence/);
  const r = (scenario, policy) => committed.results.find(x => x.scenario === scenario && x.policy === policy);
  assert.equal(r("diurnal", "proposed").falsePositives, 0, "aligned: a recurring session is not an anomaly");
  assert.ok(r("diurnal", "unaligned_control").falsePositives > 0, "unaligned control mislabels the session");
  assert.equal(r("spike", "proposed").detectionRate, "1");
  assert.equal(r("sparse_daily", "proposed").statusCounts.unsupported_timeframe, 7);
  assert.ok(committed.isolation.every(c => c.outcome === "refused"));
  const proposedPolicy = JSON.parse(readFileSync(new URL("../../config/vie001-baseline-policy.proposed.v2.json", import.meta.url), "utf8"));
  assert.equal(baselinePolicyHash(proposedPolicy), baselinePolicyHash(P));
  assert.equal(committed.policies.find(p => p.id === "proposed").hash, baselinePolicyHash(P));
});


test("new candle intervals do not silently enter the separately versioned VIE-001 baseline policy", () => {
  for (const [timeframe, step] of [["10m", 600_000], ["30m", 1_800_000], ["45m", 2_700_000]]) {
    const series = { ...SERIES, timeframe };
    const observations = indexObservations(Array.from({ length: 12 }, (_, index) => {
      const openTimeMs = T0 + index * step;
      return {
        series,
        openTimeMs,
        closeTimeMs: openTimeMs + step,
        measure: "quote_turnover",
        provenance: "candle",
        value: "1000",
        final: true,
        flags: []
      };
    }));
    const result = computeBaselineV2({
      series,
      observations,
      historyStartMs: T0,
      observationOpenTimeMs: T0 + 10 * step,
      evaluatedAtMs: T0 + 11 * step,
      policy: P
    });
    assert.equal(result.status, "unsupported_timeframe", timeframe);
    assert.equal(result.statusReason, "timeframe_not_supported_by_policy", timeframe);
  }
});
