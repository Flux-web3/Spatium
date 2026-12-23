import assert from "node:assert/strict";
import test from "node:test";
import { calculateEventStudy, matchEventStudyControls, evaluateForecastResearch, FORECAST_GATES } from "../../packages/fundamentals/dist/index.js";

// SYNTHETIC bars only: these numbers are test fixtures, never market observations.
const STEP = 300_000;
const ANCHOR = 1_800_000_000_000 - (1_800_000_000_000 % STEP);
const bar = (i, close = 100 + i) => ({ closeTimeMs: ANCHOR + i * STEP, open: close, high: close + 1, low: close - 1, close, quoteTurnover: 1000 + i });
const series = (from, to, skip = new Set()) => { const out = []; for (let i = from; i <= to; i += 1) if (!skip.has(i)) out.push(bar(i, 100 + Math.abs(i))); return out; };

test("event study: complete contiguous windows produce descriptive metrics, excluding the straddling candle", () => {
  const r = calculateEventStudy({ bars: series(-5, 6), anchorMs: ANCHOR, timeframe: "5m", preBars: 5, postBars: 5 });
  assert.equal(r.qualityStatus, "VALID");
  assert.equal(r.preBarCount, 5);
  assert.equal(r.postBarCount, 5);
  assert.ok(Number.isFinite(r.postReturn));
});

test("event study: gaps and short windows abstain with every metric null (never filled or interpolated)", () => {
  const gap = calculateEventStudy({ bars: series(-8, 8, new Set([3])), anchorMs: ANCHOR, timeframe: "5m", preBars: 5, postBars: 5 });
  assert.equal(gap.qualityStatus, "GAP");
  assert.equal(gap.postReturn, null);
  assert.equal(gap.turnoverRatio, null);
  const short = calculateEventStudy({ bars: series(-2, 6), anchorMs: ANCHOR, timeframe: "5m", preBars: 5, postBars: 5 });
  assert.equal(short.qualityStatus, "INSUFFICIENT");
  assert.equal(short.preReturn, null);
});

test("event study: only stored SPATIUM intervals; 4h/1d and malformed bars are refused", () => {
  assert.throws(() => calculateEventStudy({ bars: [], anchorMs: ANCHOR, timeframe: "4h", preBars: 5, postBars: 5 }), /5m, 15m or 1h/u);
  assert.throws(() => calculateEventStudy({ bars: [], anchorMs: ANCHOR, timeframe: "1d", preBars: 5, postBars: 5 }), /5m, 15m or 1h/u);
  assert.throws(() => calculateEventStudy({ bars: [], anchorMs: ANCHOR, timeframe: "5m", preBars: 2, postBars: 5 }), /3–500/u);
  assert.throws(() => calculateEventStudy({ bars: [{ ...bar(1), closeTimeMs: ANCHOR + 1 }], anchorMs: ANCHOR, timeframe: "5m", preBars: 3, postBars: 3 }), /Invalid OHLCV/u);
  assert.throws(() => calculateEventStudy({ bars: [{ ...bar(1), high: 50 }], anchorMs: ANCHOR, timeframe: "5m", preBars: 3, postBars: 3 }), /Invalid OHLCV/u);
});

test("controls: spot and perpetuals are never pooled; too few controls abstain", () => {
  const treated = { marketId: 1, assetId: "a1", venue: "binance", productType: "spot", preRealizedVol: 0.01, preQuoteTurnover: 1e6, postReturn: 0.05, overlappingEvent: false };
  const mk = (i, over = {}) => ({ marketId: 100 + i, assetId: "c" + i, venue: "binance", productType: "spot", preRealizedVol: 0.01 * (1 + i / 100), preQuoteTurnover: 1e6, postReturn: i % 2 ? 0.01 : -0.01, overlappingEvent: false, ...over });
  const perps = Array.from({ length: 30 }, (_, i) => mk(i, { productType: "linear_perpetual" }));
  assert.equal(matchEventStudyControls({ treated, candidates: perps }).status, "NO_COMPARABLE_CONTROLS");
  const few = Array.from({ length: 10 }, (_, i) => mk(i));
  const r = matchEventStudyControls({ treated, candidates: few });
  assert.equal(r.status, "INSUFFICIENT_CONTROLS");
  assert.equal(r.abnormalReturn, null);
  const enough = Array.from({ length: 25 }, (_, i) => mk(i)).concat([mk(99, { overlappingEvent: true })]);
  const m = matchEventStudyControls({ treated, candidates: enough });
  assert.equal(m.status, "MATCHED");
  assert.equal(m.controlMarketIds.length, 25);
  assert.ok(!m.controlMarketIds.includes(199));
});

const T0 = Date.parse("2026-01-01T00:00:00Z");
const H = 3_600_000;
const sample = (i, over = {}) => ({ sampleId: "s" + i, assetId: "a" + (i % 50), target: "UPSIDE", probability: 0.5, outcome: i % 2 === 0, eventClusterId: "c" + i,
  dataClass: "VENUE_API", trainingCutoffAt: new Date(T0).toISOString(), issuedAt: new Date(T0 + H + i * 10 * H).toISOString(),
  targetWindowStart: new Date(T0 + H + i * 10 * H).toISOString(), targetWindowEnd: new Date(T0 + 2 * H + i * 10 * H).toISOString(),
  labelAvailableAt: new Date(T0 + 3 * H + i * 10 * H).toISOString(), ...over });
const EVAL = new Date(T0 + 10_000 * H).toISOString();

test("forecast: release status is always NOT_RELEASED and synthetic data is never eligible", () => {
  const syn = evaluateForecastResearch({ modelVersion: "m", methodologyVersion: "v", evaluatedAt: EVAL, samples: Array.from({ length: 200 }, (_, i) => sample(i, { dataClass: "SYNTHETIC", probability: i % 2 === 0 ? 0.9 : 0.1 })) });
  assert.equal(syn.releaseStatus, "NOT_RELEASED");
  assert.equal(syn.targets.find(t => t.target === "UPSIDE").reviewStatus, "SYNTHETIC_ONLY_NOT_ELIGIBLE");
  const empty = evaluateForecastResearch({ modelVersion: "m", methodologyVersion: "v", evaluatedAt: EVAL, samples: [] });
  assert.equal(empty.dataClass, "NONE");
  assert.ok(empty.targets.every(t => t.reviewStatus === "INSUFFICIENT_OUT_OF_SAMPLE_DATA"));
});

test("forecast: a prevalence-only model has no skill; a calibrated skilled model is at most review-eligible", () => {
  const flat = evaluateForecastResearch({ modelVersion: "m", methodologyVersion: "v", evaluatedAt: EVAL, samples: Array.from({ length: 200 }, (_, i) => sample(i)) });
  assert.equal(flat.targets[0].reviewStatus, "NO_SKILL_OVER_BASELINE");
  // Perfectly separated and calibrated (p = 0 / 1).
  const sharp = evaluateForecastResearch({ modelVersion: "m", methodologyVersion: "v", evaluatedAt: EVAL, samples: Array.from({ length: 200 }, (_, i) => sample(i, { probability: i % 2 === 0 ? 1 : 0 })) });
  assert.equal(sharp.targets[0].reviewStatus, "REVIEW_ELIGIBLE_NOT_RELEASED");
  assert.equal(sharp.releaseStatus, "NOT_RELEASED");
  assert.equal(sharp.targets[0].rocAuc, 1);
  // Too few independent clusters.
  const clustered = evaluateForecastResearch({ modelVersion: "m", methodologyVersion: "v", evaluatedAt: EVAL, samples: Array.from({ length: 200 }, (_, i) => sample(i, { probability: i % 2 === 0 ? 1 : 0, eventClusterId: "c" + (i % (FORECAST_GATES.minClusters - 1)) })) });
  assert.equal(clustered.targets[0].reviewStatus, "INSUFFICIENT_OUT_OF_SAMPLE_DATA");
  // Miscalibrated.
  const miscal = evaluateForecastResearch({ modelVersion: "m", methodologyVersion: "v", evaluatedAt: EVAL, samples: Array.from({ length: 200 }, (_, i) => sample(i, { probability: i % 2 === 0 ? 0.7 : 0.3 })) });
  assert.equal(miscal.targets[0].reviewStatus, "CALIBRATION_NOT_ACCEPTABLE");
});

test("forecast: label look-ahead, time-order violations and overlapping holdouts are refused", () => {
  const ev = (samples, at = EVAL) => () => evaluateForecastResearch({ modelVersion: "m", methodologyVersion: "v", evaluatedAt: at, samples });
  assert.throws(ev([sample(1)], new Date(T0 + 2 * H).toISOString()), /look-ahead/u);
  assert.throws(ev([sample(1, { trainingCutoffAt: sample(1).issuedAt })]), /training cut-off/u);
  assert.throws(ev([sample(1, { labelAvailableAt: sample(1).targetWindowStart })]), /training cut-off/u);
  assert.throws(ev([sample(1), sample(2, { assetId: "a1", targetWindowStart: sample(1).targetWindowStart, issuedAt: sample(1).issuedAt, targetWindowEnd: sample(1).targetWindowEnd, labelAvailableAt: sample(1).labelAvailableAt })]), /overlap/u);
  assert.throws(ev([sample(1), sample(1)]), /unique/u);
  assert.throws(ev([sample(1, { probability: 1.2 })]), /\[0, 1\]/u);
});
