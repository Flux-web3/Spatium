import { FundamentalsError } from "./common.js";

/**
 * Descriptive event-window statistics. Never an inference of causality, never a signal.
 * Provenance: adapted from Synodos PR #10 eventStudy.ts / eventStudyResearch.ts. SPATIUM change: bars are
 * keyed by close time in epoch ms and only stored SPATIUM intervals (5m, 15m, 1h) are accepted.
 */
export const EVENT_STUDY_METHODOLOGY = "cfie-event-study-v1";
export const EVENT_STUDY_TIMEFRAMES = { "5m": 300_000, "15m": 900_000, "1h": 3_600_000 } as const;
export type EventStudyTimeframe = keyof typeof EVENT_STUDY_TIMEFRAMES;

export interface EventStudyBar {
  readonly closeTimeMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly quoteTurnover: number;
}

export interface EventStudyMetrics {
  readonly preReturn: number | null;
  readonly postReturn: number | null;
  readonly preQuoteTurnover: number | null;
  readonly postQuoteTurnover: number | null;
  readonly turnoverRatio: number | null;
  readonly preRealizedVol: number | null;
  readonly postRealizedVol: number | null;
  readonly realizedVolRatio: number | null;
  readonly maxFavourableExcursion: number | null;
  readonly maxAdverseExcursion: number | null;
  readonly preBarCount: number;
  readonly postBarCount: number;
  readonly qualityStatus: "VALID" | "INSUFFICIENT" | "GAP";
  readonly reasonCodes: readonly string[];
}

const positive = (v: number): boolean => Number.isFinite(v) && v > 0;

function realizedVol(closes: readonly number[]): number | null {
  if (closes.length < 3) return null;
  const r = closes.slice(1).map((c, i) => Math.log(c / closes[i]!));
  const mean = r.reduce((s, v) => s + v, 0) / r.length;
  return Math.sqrt(r.reduce((s, v) => s + (v - mean) ** 2, 0) / r.length);
}

/**
 * The candle that straddles the anchor is excluded: pre bars close at or before the anchor, and the first
 * post bar covers a full interval after it. Incomplete or non-contiguous windows abstain entirely (every
 * metric null) so partial numbers never look like an event effect. Bars are never filled or interpolated.
 */
export function calculateEventStudy(input: {
  readonly bars: readonly EventStudyBar[]; readonly anchorMs: number; readonly timeframe: EventStudyTimeframe;
  readonly preBars: number; readonly postBars: number;
}): EventStudyMetrics {
  const step = EVENT_STUDY_TIMEFRAMES[input.timeframe];
  if (step === undefined) throw new FundamentalsError("INVALID_TIMEFRAME", "Event studies use 5m, 15m or 1h bars only.");
  for (const n of [input.preBars, input.postBars]) if (!Number.isInteger(n) || n < 3 || n > 500) throw new FundamentalsError("INVALID_WINDOW", "Windows must be 3–500 bars.");
  if (!Number.isFinite(input.anchorMs)) throw new FundamentalsError("INVALID_ANCHOR", "Anchor must be a finite epoch ms.");
  const bars = [...input.bars].sort((a, b) => a.closeTimeMs - b.closeTimeMs);
  const seen = new Set<number>();
  for (const b of bars) {
    const bad = !Number.isInteger(b.closeTimeMs) || b.closeTimeMs % step !== 0 || seen.has(b.closeTimeMs)
      || ![b.open, b.high, b.low, b.close].every(positive) || b.high < Math.max(b.open, b.close, b.low)
      || b.low > Math.min(b.open, b.close, b.high) || !Number.isFinite(b.quoteTurnover) || b.quoteTurnover < 0;
    if (bad) throw new FundamentalsError("INVALID_BAR", "Invalid OHLCV bar at " + b.closeTimeMs + ".");
    seen.add(b.closeTimeMs);
  }
  const preEnd = bars.findIndex(b => b.closeTimeMs > input.anchorMs);
  const preStop = preEnd < 0 ? bars.length : preEnd;
  const firstPost = bars.findIndex(b => b.closeTimeMs >= input.anchorMs + step);
  const pre = bars.slice(Math.max(0, preStop - input.preBars), preStop);
  const post = firstPost < 0 ? [] : bars.slice(firstPost, firstPost + input.postBars);
  const contiguous = (s: readonly EventStudyBar[]): boolean => s.every((b, i) => i === 0 || b.closeTimeMs - s[i - 1]!.closeTimeMs === step);
  const boundary = pre.length > 0 && post.length > 0 ? (post[0]!.closeTimeMs - pre[pre.length - 1]!.closeTimeMs) / step : null;
  const boundaryOk = boundary === null || (Number.isInteger(boundary) && boundary >= 1 && boundary <= 2);
  const incomplete = pre.length !== input.preBars || post.length !== input.postBars;
  const gap = !(contiguous(pre) && contiguous(post) && boundaryOk);
  if (incomplete || gap) {
    return { preReturn: null, postReturn: null, preQuoteTurnover: null, postQuoteTurnover: null, turnoverRatio: null, preRealizedVol: null,
      postRealizedVol: null, realizedVolRatio: null, maxFavourableExcursion: null, maxAdverseExcursion: null,
      preBarCount: pre.length, postBarCount: post.length, qualityStatus: incomplete ? "INSUFFICIENT" : "GAP",
      reasonCodes: [incomplete ? "INSUFFICIENT_WINDOW_BARS" : "NON_CONTIGUOUS_BARS"] };
  }
  const preTurnover = pre.reduce((s, b) => s + b.quoteTurnover, 0);
  const postTurnover = post.reduce((s, b) => s + b.quoteTurnover, 0);
  const base = pre[pre.length - 1]!.close;
  const preVol = realizedVol(pre.map(b => b.close));
  const postVol = realizedVol(post.map(b => b.close));
  return {
    preReturn: base / pre[0]!.close - 1,
    postReturn: post[post.length - 1]!.close / base - 1,
    preQuoteTurnover: preTurnover, postQuoteTurnover: postTurnover,
    turnoverRatio: preTurnover > 0 ? postTurnover / preTurnover : null,
    preRealizedVol: preVol, postRealizedVol: postVol,
    realizedVolRatio: preVol !== null && postVol !== null && preVol > 0 ? postVol / preVol : null,
    maxFavourableExcursion: Math.max(...post.map(b => b.high)) / base - 1,
    maxAdverseExcursion: Math.min(...post.map(b => b.low)) / base - 1,
    preBarCount: pre.length, postBarCount: post.length, qualityStatus: "VALID", reasonCodes: [],
  };
}

export interface ControlCandidate {
  readonly marketId: number;
  readonly assetId: string;
  readonly venue: string;
  readonly productType: string;
  readonly preRealizedVol: number;
  readonly preQuoteTurnover: number;
  readonly postReturn: number;
  readonly overlappingEvent: boolean;
}
export interface MatchedControlResult {
  readonly status: "MATCHED" | "INSUFFICIENT_CONTROLS" | "NO_COMPARABLE_CONTROLS";
  readonly controlMarketIds: readonly number[];
  readonly medianControlReturn: number | null;
  readonly abnormalReturn: number | null;
  readonly empiricalTailProbability: number | null;
  readonly methodology: "CROSS_SECTIONAL_MEDIAN_NEAREST_NEIGHBOURS_V1";
}

function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1]! + s[m]!) / 2 : s[m]!;
}

/**
 * Same venue and product type, excluding the treated market/asset, duplicates and markets with their own
 * overlapping event; nearest neighbours on log pre-event volatility and turnover. Spot and derivatives are
 * never pooled. Fewer than `minControls` (≥20) abstains.
 */
export function matchEventStudyControls(input: {
  readonly treated: ControlCandidate; readonly candidates: readonly ControlCandidate[]; readonly minControls?: number; readonly maxDistance?: number;
}): MatchedControlResult {
  const minimum = Math.max(20, Math.min(100, input.minControls ?? 20));
  const maxDistance = input.maxDistance ?? 1.5;
  const t = input.treated;
  const empty = (status: MatchedControlResult["status"], ids: readonly number[] = []): MatchedControlResult =>
    ({ status, controlMarketIds: ids, medianControlReturn: null, abnormalReturn: null, empiricalTailProbability: null, methodology: "CROSS_SECTIONAL_MEDIAN_NEAREST_NEIGHBOURS_V1" });
  if (!positive(t.preRealizedVol) || !positive(t.preQuoteTurnover) || !Number.isFinite(t.postReturn) || !positive(maxDistance) || maxDistance > 5) return empty("NO_COMPARABLE_CONTROLS");
  const seenMarkets = new Set<number>();
  const seenAssets = new Set<string>();
  const eligible = input.candidates.filter(c => {
    if (seenMarkets.has(c.marketId) || seenAssets.has(c.assetId) || c.marketId === t.marketId || c.assetId === t.assetId || c.overlappingEvent
      || c.venue !== t.venue || c.productType !== t.productType || !positive(c.preRealizedVol) || !positive(c.preQuoteTurnover) || !Number.isFinite(c.postReturn)) return false;
    seenMarkets.add(c.marketId); seenAssets.add(c.assetId);
    return true;
  });
  const matched = eligible
    .map(c => ({ c, d: Math.hypot(Math.log(c.preRealizedVol / t.preRealizedVol), Math.log(c.preQuoteTurnover / t.preQuoteTurnover)) }))
    .filter(x => Number.isFinite(x.d) && x.d <= maxDistance)
    .sort((a, b) => a.d - b.d || a.c.marketId - b.c.marketId)
    .slice(0, 100);
  if (matched.length < minimum) return empty(eligible.length > 0 ? "INSUFFICIENT_CONTROLS" : "NO_COMPARABLE_CONTROLS", matched.map(x => x.c.marketId));
  const returns = matched.map(x => x.c.postReturn);
  const med = median(returns);
  const abnormal = t.postReturn - med;
  const exceed = returns.filter(r => Math.abs(r - med) >= Math.abs(abnormal)).length;
  return { status: "MATCHED", controlMarketIds: matched.map(x => x.c.marketId), medianControlReturn: med, abnormalReturn: abnormal,
    empiricalTailProbability: (1 + exceed) / (returns.length + 1), methodology: "CROSS_SECTIONAL_MEDIAN_NEAREST_NEIGHBOURS_V1" };
}
