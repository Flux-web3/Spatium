import { TIMEFRAME_MS } from "@vie-mavi/domain";
import { canonicalJson, sha256 } from "./hash.js";
import {
  assertIntradayOnlyPlan, bucketReturns, evaluatePortfolio, foldStability, holmAdjust, nextEligibleExecutionOpen,
  resolveBarrierExit, riskMetrics, type PortfolioEvaluation, type RiskMetrics, type StrategyTimeframePlan, type TradeOutcome,
} from "./research-framework.js";

/**
 * Build 25: executable intraday research strategies on the Build 19 framework.
 *
 * Each strategy is an independent hypothesis with its own id, version, parameters, parameter hash and
 * timeframe plan; none shares parameters or state with another, and S05-v1 (s05.ts / s05-policy.ts) is
 * not touched. Every input a decision reads is a completed bar at or before the decision bar (point in
 * time); higher-timeframe context is aggregated only from fully closed lower bars. Entries fill at the
 * first 5m open after decision close + latency, stops and targets use the adverse-first barrier rule,
 * and costs/funding are always applied or the result says why not.
 *
 * Nothing here is evidence of profitability. Without real-market data an experiment returns BLOCKED;
 * synthetic data only exercises mechanics and is labelled so. No strategy here can become production-
 * eligible (see RESEARCH_REGISTRY and release/approvals.json).
 */
export const INTRADAY_STRATEGY_FRAMEWORK_VERSION = "spatium-intraday-strategies-v1" as const;

export interface ResearchBar {
  readonly openTimeMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
}

export type DecisionTimeframe = "5m" | "10m" | "15m" | "30m" | "45m" | "1h";

export interface TradeIntent {
  readonly side: "long" | "short";
  /** Stop and target as distances from the decision close (positive numbers, price units). */
  readonly stopDistance: number;
  readonly targetDistance: number;
  /** Maximum holding period in decision bars. */
  readonly maxHoldBars: number;
  readonly reason: string;
}

/** Diagnostic for a rejected setup (e.g. S08 failed reversal); never a trade. */
export interface SetupRejection { readonly rejected: string }

export interface IntradayStrategy<P extends Record<string, number | boolean>> {
  readonly id: string;
  readonly version: string;
  readonly decisionTimeframe: DecisionTimeframe;
  readonly timeframePlan: StrategyTimeframePlan;
  readonly params: Readonly<P>;
  readonly paramsHash: string;
  /** Bars needed before the first decision. */
  readonly warmupBars: number;
  /** Decide at the close of bars[i] using bars[0..i] only. */
  decide(bars: readonly ResearchBar[], i: number): TradeIntent | SetupRejection | null;
}

// ---------------------------------------------------------------------------------------------------
// Point-in-time indicators (inclusive of index i, which is a closed bar at decision time)
// ---------------------------------------------------------------------------------------------------

function bar(bars: readonly ResearchBar[], i: number): ResearchBar {
  const b = bars[i];
  if (b === undefined) throw new RangeError("bar index out of range: " + i);
  return b;
}

/** Highest high of bars[from..to] inclusive. */
export function highest(bars: readonly ResearchBar[], from: number, to: number): number {
  let h = -Infinity;
  for (let k = from; k <= to; k++) h = Math.max(h, bar(bars, k).high);
  return h;
}
export function lowest(bars: readonly ResearchBar[], from: number, to: number): number {
  let l = Infinity;
  for (let k = from; k <= to; k++) l = Math.min(l, bar(bars, k).low);
  return l;
}

/** Simple-average true range over the n bars ending at i; null before enough history. */
export function atr(bars: readonly ResearchBar[], i: number, n: number): number | null {
  if (i < n) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) {
    const b = bar(bars, k), prev = bar(bars, k - 1);
    s += Math.max(b.high - b.low, Math.abs(b.high - prev.close), Math.abs(b.low - prev.close));
  }
  return s / n;
}

/** Relative volume of bar i against the mean of the n bars before it (i excluded). */
export function relativeVolume(bars: readonly ResearchBar[], i: number, n: number): number | null {
  if (i < n) return null;
  let s = 0;
  for (let k = i - n; k < i; k++) s += bar(bars, k).volume;
  const mean = s / n;
  return mean > 0 ? bar(bars, i).volume / mean : null;
}

/** Log returns of the n bars ending at i. */
function logReturns(bars: readonly ResearchBar[], i: number, n: number): number[] | null {
  if (i < n) return null;
  const out: number[] = [];
  for (let k = i - n + 1; k <= i; k++) out.push(Math.log(bar(bars, k).close / bar(bars, k - 1).close));
  return out;
}

function stdevOf(xs: readonly number[]): number | null {
  if (xs.length < 2) return null;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

export function realizedVolatility(bars: readonly ResearchBar[], i: number, n: number): number | null {
  const r = logReturns(bars, i, n);
  return r === null ? null : stdevOf(r);
}

/** Kaufman efficiency ratio of closes over n bars ending at i (1 = straight line, 0 = noise). */
export function efficiencyRatio(closes: readonly number[], n: number): number | null {
  if (closes.length < n + 1) return null;
  const xs = closes.slice(-(n + 1));
  const net = Math.abs(xs[xs.length - 1]! - xs[0]!);
  let path = 0;
  for (let k = 1; k < xs.length; k++) path += Math.abs(xs[k]! - xs[k - 1]!);
  return path > 0 ? net / path : 0;
}

export function ema(values: readonly number[], n: number): number | null {
  if (values.length < n) return null;
  const a = 2 / (n + 1);
  let e = values.slice(0, n).reduce((s, v) => s + v, 0) / n;
  for (let k = n; k < values.length; k++) e = a * values[k]! + (1 - a) * e;
  return e;
}

/**
 * Closes of higher-timeframe bars that are fully closed at the close of bars[i]. A higher bar is closed
 * only when its last constituent lower bar is at or before i, so a partially formed hour is never read.
 */
export function completedHigherCloses(bars: readonly ResearchBar[], i: number, lowerTf: DecisionTimeframe, higherTf: DecisionTimeframe): number[] {
  const lowMs = TIMEFRAME_MS[lowerTf], highMs = TIMEFRAME_MS[higherTf];
  if (highMs <= lowMs || highMs % lowMs !== 0) throw new RangeError(higherTf + " must be a multiple of " + lowerTf);
  const decisionCloseMs = bar(bars, i).openTimeMs + lowMs;
  const closes: number[] = [];
  let bucket = -1, lastClose = 0;
  for (let k = 0; k <= i; k++) {
    const b = bar(bars, k);
    const bk = Math.floor(b.openTimeMs / highMs);
    if (bk !== bucket) { if (bucket !== -1 && (bucket + 1) * highMs <= decisionCloseMs) closes.push(lastClose); bucket = bk; }
    lastClose = b.close;
  }
  if (bucket !== -1 && (bucket + 1) * highMs <= decisionCloseMs) closes.push(lastClose);
  return closes;
}

function hashParams(id: string, version: string, params: Record<string, unknown>): string {
  return sha256(canonicalJson({ id, version, params }));
}

function make<P extends Record<string, number | boolean>>(s: Omit<IntradayStrategy<P>, "paramsHash">): IntradayStrategy<P> {
  assertIntradayOnlyPlan(s.timeframePlan);
  if (s.timeframePlan.primaryDecisionTimeframe !== s.decisionTimeframe) throw new RangeError(s.id + ": decision timeframe must match the plan.");
  for (const [k, v] of Object.entries(s.params)) if (typeof v === "number" && !Number.isFinite(v)) throw new RangeError(s.id + ": parameter " + k + " is not finite.");
  return Object.freeze({ ...s, params: Object.freeze({ ...s.params }), paramsHash: hashParams(s.id, s.version, s.params) });
}

function positive(name: string, v: number, integer = false): void {
  if (!(v > 0) || (integer && !Number.isInteger(v))) throw new RangeError(name + " must be a positive" + (integer ? " integer" : " number") + ".");
}

// ---------------------------------------------------------------------------------------------------
// S05-v2: 1h Donchian breakout
// ---------------------------------------------------------------------------------------------------

export interface S05V2Params extends Record<string, number | boolean> { channel: number; atrPeriod: number; stopAtr: number; targetAtr: number; maxHoldBars: number; allowShort: boolean }
export const S05_V2_DEFAULTS: S05V2Params = { channel: 20, atrPeriod: 14, stopAtr: 1.5, targetAtr: 3, maxHoldBars: 24, allowShort: true };

export function s05v2Donchian(p: S05V2Params = S05_V2_DEFAULTS): IntradayStrategy<S05V2Params> {
  positive("channel", p.channel, true); positive("atrPeriod", p.atrPeriod, true); positive("stopAtr", p.stopAtr); positive("targetAtr", p.targetAtr); positive("maxHoldBars", p.maxHoldBars, true);
  return make({
    id: "s05-v2-intraday-donchian", version: "s05-v2.0", decisionTimeframe: "1h",
    timeframePlan: { primaryDecisionTimeframe: "1h", contextTimeframes: [], executionTimeframe: "5m" },
    params: p, warmupBars: Math.max(p.channel, p.atrPeriod) + 1,
    decide(bars, i) {
      const a = atr(bars, i, p.atrPeriod);
      if (a === null || a <= 0 || i < p.channel) return null;
      const c = bar(bars, i).close;
      if (c > highest(bars, i - p.channel, i - 1)) return { side: "long", stopDistance: p.stopAtr * a, targetDistance: p.targetAtr * a, maxHoldBars: p.maxHoldBars, reason: "donchian_breakout_up" };
      if (p.allowShort && c < lowest(bars, i - p.channel, i - 1)) return { side: "short", stopDistance: p.stopAtr * a, targetDistance: p.targetAtr * a, maxHoldBars: p.maxHoldBars, reason: "donchian_breakout_down" };
      return null;
    },
  });
}

// ---------------------------------------------------------------------------------------------------
// S05-v3: 15m breakout with relative-volume confirmation and a 1h trend context
// ---------------------------------------------------------------------------------------------------

export interface S05V3Params extends Record<string, number | boolean> { channel: number; atrPeriod: number; rvolPeriod: number; minRvol: number; trendEma: number; stopAtr: number; targetAtr: number; maxHoldBars: number; volumeConfirmation: boolean }
export const S05_V3_DEFAULTS: S05V3Params = { channel: 32, atrPeriod: 14, rvolPeriod: 32, minRvol: 1.8, trendEma: 24, stopAtr: 1.5, targetAtr: 3, maxHoldBars: 32, volumeConfirmation: true };

/** `volumeConfirmation: false` is the matched ablation required by the hypothesis; it has its own hash. */
export function s05v3VolumeConfirmed(p: S05V3Params = S05_V3_DEFAULTS): IntradayStrategy<S05V3Params> {
  positive("channel", p.channel, true); positive("rvolPeriod", p.rvolPeriod, true); positive("minRvol", p.minRvol); positive("trendEma", p.trendEma, true);
  return make({
    id: p.volumeConfirmation ? "s05-v3-volume-confirmed" : "s05-v3-volume-confirmed-ablation", version: "s05-v3.0", decisionTimeframe: "15m",
    timeframePlan: { primaryDecisionTimeframe: "15m", contextTimeframes: ["1h"], executionTimeframe: "5m" },
    params: p, warmupBars: Math.max(p.channel, p.atrPeriod, p.rvolPeriod) + 1,
    decide(bars, i) {
      const a = atr(bars, i, p.atrPeriod);
      if (a === null || a <= 0 || i < p.channel) return null;
      const hourly = completedHigherCloses(bars, i, "15m", "1h");
      const trend = ema(hourly, p.trendEma);
      if (trend === null) return null;
      if (p.volumeConfirmation) {
        const rv = relativeVolume(bars, i, p.rvolPeriod);
        if (rv === null || rv < p.minRvol) return null;
      }
      const c = bar(bars, i).close, lastHour = hourly[hourly.length - 1]!;
      if (c > highest(bars, i - p.channel, i - 1) && lastHour > trend) return { side: "long", stopDistance: p.stopAtr * a, targetDistance: p.targetAtr * a, maxHoldBars: p.maxHoldBars, reason: "breakout_up_trend_confirmed" };
      if (c < lowest(bars, i - p.channel, i - 1) && lastHour < trend) return { side: "short", stopDistance: p.stopAtr * a, targetDistance: p.targetAtr * a, maxHoldBars: p.maxHoldBars, reason: "breakout_down_trend_confirmed" };
      return null;
    },
  });
}

// ---------------------------------------------------------------------------------------------------
// S05-v4: breakout gated by an intraday regime (volatility percentile and 1h efficiency ratio)
// ---------------------------------------------------------------------------------------------------

export interface S05V4Params extends Record<string, number | boolean> { channel: number; atrPeriod: number; volWindow: number; volLookback: number; maxVolPercentile: number; minVolPercentile: number; erPeriod: number; minEfficiency: number; stopAtr: number; targetAtr: number; maxHoldBars: number }
export const S05_V4_DEFAULTS: S05V4Params = { channel: 32, atrPeriod: 14, volWindow: 16, volLookback: 192, maxVolPercentile: 0.9, minVolPercentile: 0.2, erPeriod: 12, minEfficiency: 0.3, stopAtr: 1.5, targetAtr: 3, maxHoldBars: 32 };

export type Regime = "trending" | "ranging" | "volatility_extreme" | "volatility_dead" | "unknown";

/** Point-in-time regime at bars[i]; thresholds are parameters, chosen on development folds only. */
export function classifyRegime(bars: readonly ResearchBar[], i: number, p: S05V4Params): Regime {
  const v = realizedVolatility(bars, i, p.volWindow);
  if (v === null || i < p.volLookback + p.volWindow) return "unknown";
  let below = 0, total = 0;
  for (let k = i - p.volLookback; k < i; k++) { const h = realizedVolatility(bars, k, p.volWindow); if (h !== null) { total++; if (h <= v) below++; } }
  if (total === 0) return "unknown";
  const pct = below / total;
  if (pct > p.maxVolPercentile) return "volatility_extreme";
  if (pct < p.minVolPercentile) return "volatility_dead";
  const er = efficiencyRatio(completedHigherCloses(bars, i, "15m", "1h"), p.erPeriod);
  if (er === null) return "unknown";
  return er >= p.minEfficiency ? "trending" : "ranging";
}

export function s05v4AdaptiveRegime(p: S05V4Params = S05_V4_DEFAULTS): IntradayStrategy<S05V4Params> {
  positive("volLookback", p.volLookback, true); positive("erPeriod", p.erPeriod, true);
  if (!(p.minVolPercentile >= 0 && p.minVolPercentile < p.maxVolPercentile && p.maxVolPercentile <= 1)) throw new RangeError("volatility percentile band is invalid.");
  return make({
    id: "s05-v4-adaptive-regime", version: "s05-v4.0", decisionTimeframe: "15m",
    timeframePlan: { primaryDecisionTimeframe: "15m", contextTimeframes: ["1h"], executionTimeframe: "5m", auxiliaryInputTimeframes: ["1h"] },
    params: p, warmupBars: p.volLookback + p.volWindow + 1,
    decide(bars, i) {
      if (i < p.channel) return null;
      const a = atr(bars, i, p.atrPeriod);
      if (a === null || a <= 0) return null;
      const c = bar(bars, i).close;
      const up = c > highest(bars, i - p.channel, i - 1), down = c < lowest(bars, i - p.channel, i - 1);
      if (!up && !down) return null;
      const regime = classifyRegime(bars, i, p);
      if (regime !== "trending") return { rejected: "regime_" + regime };
      return { side: up ? "long" : "short", stopDistance: p.stopAtr * a, targetDistance: p.targetAtr * a, maxHoldBars: p.maxHoldBars, reason: "breakout_in_trending_regime" };
    },
  });
}

// ---------------------------------------------------------------------------------------------------
// S01 intraday v1: trend (1h EMAs) + momentum + volume + breakout quality; structural invalidation
// ---------------------------------------------------------------------------------------------------

export interface S01Params extends Record<string, number | boolean> { fastEma: number; slowEma: number; rocBars: number; minRoc: number; rvolPeriod: number; minRvol: number; atrPeriod: number; minRangeAtr: number; maxRangeAtr: number; minCloseLocation: number; stopAtrBuffer: number; targetR: number; maxHoldBars: number }
export const S01_INTRADAY_DEFAULTS: S01Params = { fastEma: 8, slowEma: 21, rocBars: 8, minRoc: 0.004, rvolPeriod: 32, minRvol: 1.5, atrPeriod: 14, minRangeAtr: 0.8, maxRangeAtr: 3, minCloseLocation: 0.75, stopAtrBuffer: 0.25, targetR: 2, maxHoldBars: 24 };

/**
 * S01 intraday research version. The documented historical S01 (4h trend, 1d context) is unchanged and
 * remains AUDITED_REDESIGN_REQUIRED in the registry; this is a separate strategy id.
 */
export function s01IntradayMomentum(p: S01Params = S01_INTRADAY_DEFAULTS): IntradayStrategy<S01Params> {
  if (!(p.fastEma < p.slowEma)) throw new RangeError("fastEma must be shorter than slowEma.");
  if (!(p.minRangeAtr < p.maxRangeAtr)) throw new RangeError("breakout range band is invalid.");
  if (!(p.minCloseLocation > 0.5 && p.minCloseLocation <= 1)) throw new RangeError("minCloseLocation must be in (0.5, 1].");
  positive("targetR", p.targetR);
  return make({
    id: "s01-intraday-v1", version: "s01-intraday.1", decisionTimeframe: "15m",
    timeframePlan: { primaryDecisionTimeframe: "15m", contextTimeframes: ["1h"], executionTimeframe: "5m" },
    params: p, warmupBars: Math.max(p.rvolPeriod, p.atrPeriod, p.rocBars) + 1,
    decide(bars, i) {
      const a = atr(bars, i, p.atrPeriod);
      const rv = relativeVolume(bars, i, p.rvolPeriod);
      if (a === null || a <= 0 || rv === null || i < p.rocBars) return null;
      const hourly = completedHigherCloses(bars, i, "15m", "1h");
      const fast = ema(hourly, p.fastEma), slow = ema(hourly, p.slowEma);
      if (fast === null || slow === null) return null;
      const b = bar(bars, i);
      const roc = b.close / bar(bars, i - p.rocBars).close - 1;
      const range = b.high - b.low;
      if (range <= 0) return null;
      const location = (b.close - b.low) / range;
      const qualityRange = range >= p.minRangeAtr * a && range <= p.maxRangeAtr * a;
      if (rv < p.minRvol || !qualityRange) return null;
      if (fast > slow && roc >= p.minRoc && location >= p.minCloseLocation) {
        const stop = b.close - (b.low - p.stopAtrBuffer * a);
        return { side: "long", stopDistance: stop, targetDistance: p.targetR * stop, maxHoldBars: p.maxHoldBars, reason: "trend_momentum_volume_breakout_long" };
      }
      if (fast < slow && roc <= -p.minRoc && location <= 1 - p.minCloseLocation) {
        const stop = (b.high + p.stopAtrBuffer * a) - b.close;
        return { side: "short", stopDistance: stop, targetDistance: p.targetR * stop, maxHoldBars: p.maxHoldBars, reason: "trend_momentum_volume_breakout_short" };
      }
      return null;
    },
  });
}

// ---------------------------------------------------------------------------------------------------
// S08: shock / reversal
// ---------------------------------------------------------------------------------------------------

export interface S08Params extends Record<string, number | boolean> { returnWindow: number; minReturnZ: number; atrPeriod: number; minRangeAtr: number; rvolPeriod: number; minRvol: number; minRetrace: number; stopAtrBuffer: number; targetRetrace: number; maxHoldBars: number }
export const S08_DEFAULTS: S08Params = { returnWindow: 48, minReturnZ: 3, atrPeriod: 14, minRangeAtr: 2, rvolPeriod: 24, minRvol: 2.5, minRetrace: 0.25, stopAtrBuffer: 0.3, targetRetrace: 0.6, maxHoldBars: 6 };

/**
 * Detects a shock at bars[i-1] (abnormal return z-score, volatility expansion, volume shock) and decides
 * at bars[i]: a confirmed reversal (bar i retraces at least minRetrace of the shock body in the opposite
 * direction) is traded against the shock; a failed reversal (bar i closes beyond the shock extreme) is
 * rejected. The stop sits beyond the shock extreme plus an ATR buffer (adaptive invalidation); the target
 * is a retrace of the shock; holding is capped.
 */
export function s08ShockReversal(p: S08Params = S08_DEFAULTS): IntradayStrategy<S08Params> {
  positive("minReturnZ", p.minReturnZ); positive("minRangeAtr", p.minRangeAtr); positive("minRvol", p.minRvol);
  if (!(p.minRetrace > 0 && p.minRetrace < p.targetRetrace && p.targetRetrace <= 1)) throw new RangeError("retrace thresholds are invalid.");
  const warmup = Math.max(p.returnWindow, p.rvolPeriod, p.atrPeriod) + 2;
  return make({
    id: "s08-shock-reversal-v1", version: "s08.1", decisionTimeframe: "1h",
    timeframePlan: { primaryDecisionTimeframe: "1h", contextTimeframes: [], executionTimeframe: "5m" },
    params: p, warmupBars: warmup,
    decide(bars, i) {
      if (i < warmup) return null;
      const s = i - 1;
      const history = logReturns(bars, s - 1, p.returnWindow);
      const sd = history === null ? null : stdevOf(history);
      const a = atr(bars, s - 1, p.atrPeriod);
      const rv = relativeVolume(bars, s, p.rvolPeriod);
      if (sd === null || sd <= 0 || a === null || a <= 0 || rv === null) return null;
      const shock = bar(bars, s), prev = bar(bars, s - 1), now = bar(bars, i);
      const ret = Math.log(shock.close / prev.close);
      const z = ret / sd;
      if (Math.abs(z) < p.minReturnZ || shock.high - shock.low < p.minRangeAtr * a || rv < p.minRvol) return null;
      const body = Math.abs(shock.close - shock.open);
      if (body <= 0) return null;
      if (ret < 0) {
        if (now.close < shock.low) return { rejected: "failed_reversal_new_low" };
        if (now.close - shock.close < p.minRetrace * body) return null;
        const stop = now.close - (Math.min(shock.low, now.low) - p.stopAtrBuffer * a);
        const target = shock.close + p.targetRetrace * body - now.close;
        if (target <= 0) return { rejected: "target_already_reached" };
        return { side: "long", stopDistance: stop, targetDistance: target, maxHoldBars: p.maxHoldBars, reason: "downside_shock_reversal" };
      }
      if (now.close > shock.high) return { rejected: "failed_reversal_new_high" };
      if (shock.close - now.close < p.minRetrace * body) return null;
      const stop = (Math.max(shock.high, now.high) + p.stopAtrBuffer * a) - now.close;
      const target = now.close - (shock.close - p.targetRetrace * body);
      if (target <= 0) return { rejected: "target_already_reached" };
      return { side: "short", stopDistance: stop, targetDistance: target, maxHoldBars: p.maxHoldBars, reason: "upside_shock_reversal" };
    },
  });
}

// ---------------------------------------------------------------------------------------------------
// R01: realised-volatility risk overlay (scales or blocks; never creates exposure)
// ---------------------------------------------------------------------------------------------------

export interface R01Params extends Record<string, number | boolean> { volWindow: number; targetVolatility: number; blockVolatility: number }
export const R01_DEFAULTS: R01Params = { volWindow: 24, targetVolatility: 0.01, blockVolatility: 0.04 };

export interface RiskOverlay {
  readonly id: string;
  readonly version: string;
  readonly params: Readonly<R01Params>;
  readonly paramsHash: string;
  /** Exposure scale in [0, 1] at the close of bars[i]; 0 blocks the entry. */
  scale(bars: readonly ResearchBar[], i: number): number;
}

export function r01VolatilityOverlay(p: R01Params = R01_DEFAULTS): RiskOverlay {
  positive("volWindow", p.volWindow, true); positive("targetVolatility", p.targetVolatility);
  if (!(p.blockVolatility > p.targetVolatility)) throw new RangeError("blockVolatility must exceed targetVolatility.");
  return Object.freeze({
    id: "r01", version: "r01.1", params: Object.freeze({ ...p }), paramsHash: hashParams("r01", "r01.1", p),
    scale(bars: readonly ResearchBar[], i: number): number {
      const v = realizedVolatility(bars, i, p.volWindow);
      if (v === null) return 0; // unknown risk: no exposure
      if (v >= p.blockVolatility) return 0;
      return v <= 0 ? 1 : Math.min(1, p.targetVolatility / v);
    },
  });
}

// ---------------------------------------------------------------------------------------------------
// Chronological execution replay (5m) with costs, latency and funding
// ---------------------------------------------------------------------------------------------------

export interface ReplayCosts { readonly feeBpsPerSide: number; readonly halfSpreadBps: number; readonly slippageBpsPerSide: number; readonly label: string }
export type ReplayFunding =
  | { readonly status: "not_applicable" }
  | { readonly status: "unavailable"; readonly reason: string }
  | { readonly status: "available"; readonly rates: readonly { readonly timeMs: number; readonly rate: number }[] };

export interface ReplayTrade extends TradeOutcome {
  readonly side: "long" | "short";
  readonly decisionOpenTimeMs: number;
  readonly entryPrice: number;
  readonly exitPrice: number;
  readonly exit: "stop" | "target" | "time" | "window_end";
  readonly ambiguousBar: boolean;
  readonly gapped: boolean;
  readonly fundingReturn: number | null;
  readonly costReturn: number;
  readonly overlayScale: number;
  readonly reason: string;
}

export interface IntradayReplayResult {
  readonly strategyId: string;
  readonly paramsHash: string;
  readonly window: { readonly startMs: number; readonly endMs: number };
  readonly trades: readonly ReplayTrade[];
  readonly diagnostics: {
    readonly signals: number; readonly skippedInPosition: number; readonly missingExecutionBar: number; readonly overlayBlocked: number;
    readonly rejections: Readonly<Record<string, number>>; readonly ambiguousExits: number; readonly fundingApplied: boolean | "not_applicable";
  };
}

export interface IntradayReplayInput {
  readonly decisionBars: readonly ResearchBar[];
  readonly executionBars: readonly ResearchBar[]; // 5m
  readonly window: { readonly startMs: number; readonly endMs: number };
  readonly costs: ReplayCosts;
  readonly latencyMs: number;
  readonly funding: ReplayFunding;
  readonly overlay?: RiskOverlay | undefined;
}

function assertChronological(bars: readonly ResearchBar[], stepMs: number, label: string): void {
  for (let k = 0; k < bars.length; k++) {
    const b = bars[k]!;
    if (!(b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close) && b.low > 0 && b.volume >= 0)) throw new RangeError(label + " bar " + k + " is not a valid OHLCV bar.");
    if (b.openTimeMs % stepMs !== 0) throw new RangeError(label + " bar " + k + " is not aligned to its timeframe.");
    if (k > 0 && b.openTimeMs <= bars[k - 1]!.openTimeMs) throw new RangeError(label + " bars must be strictly chronological.");
  }
}

export function replayIntradayStrategy<P extends Record<string, number | boolean>>(s: IntradayStrategy<P>, input: IntradayReplayInput): IntradayReplayResult {
  const tfMs = TIMEFRAME_MS[s.decisionTimeframe], execMs = TIMEFRAME_MS["5m"];
  assertChronological(input.decisionBars, tfMs, "decision");
  assertChronological(input.executionBars, execMs, "execution");
  if (!(input.window.endMs > input.window.startMs)) throw new RangeError("window must be non-empty.");
  for (const v of [input.costs.feeBpsPerSide, input.costs.halfSpreadBps, input.costs.slippageBpsPerSide]) if (!(v >= 0)) throw new RangeError("costs must be non-negative (no implicit zero).");
  const execIndex = new Map(input.executionBars.map((b, k) => [b.openTimeMs, k]));
  const adverse = (input.costs.halfSpreadBps + input.costs.slippageBpsPerSide) / 10_000;
  const fee = input.costs.feeBpsPerSide / 10_000;
  const trades: ReplayTrade[] = [];
  const rejections: Record<string, number> = {};
  let signals = 0, skipped = 0, missing = 0, blocked = 0, busyUntil = -Infinity;
  for (let i = 0; i < input.decisionBars.length; i++) {
    const d = input.decisionBars[i]!;
    if (d.openTimeMs < input.window.startMs || d.openTimeMs + tfMs > input.window.endMs || i < s.warmupBars) continue;
    const intent = s.decide(input.decisionBars, i);
    if (intent === null) continue;
    if ("rejected" in intent) { rejections[intent.rejected] = (rejections[intent.rejected] ?? 0) + 1; continue; }
    signals++;
    if (!(intent.stopDistance > 0 && intent.targetDistance > 0)) { rejections["invalid_barrier_distance"] = (rejections["invalid_barrier_distance"] ?? 0) + 1; continue; }
    const entryOpen = nextEligibleExecutionOpen(d.openTimeMs, s.decisionTimeframe, input.latencyMs, "5m");
    if (entryOpen < busyUntil) { skipped++; continue; }
    const k0 = execIndex.get(entryOpen);
    if (k0 === undefined || entryOpen >= input.window.endMs) { missing++; continue; }
    const scale = input.overlay === undefined ? 1 : Math.min(1, Math.max(0, input.overlay.scale(input.decisionBars, i)));
    if (scale === 0) { blocked++; continue; }
    const dir = intent.side === "long" ? 1 : -1;
    const refEntry = input.executionBars[k0]!.open;
    const entryPrice = refEntry * (1 + dir * adverse);
    const stop = refEntry - dir * intent.stopDistance, target = refEntry + dir * intent.targetDistance;
    if (!(stop > 0 && target > 0)) { rejections["barrier_below_zero"] = (rejections["barrier_below_zero"] ?? 0) + 1; continue; }
    const timeExitAt = entryOpen + intent.maxHoldBars * tfMs;
    let exitRef: number | null = null, exitMs = 0, how: ReplayTrade["exit"] = "window_end", ambiguous = false, gapped = false;
    for (let k = k0; k < input.executionBars.length; k++) {
      const e = input.executionBars[k]!;
      if (e.openTimeMs + execMs > input.window.endMs) break;
      if (e.openTimeMs >= timeExitAt) { exitRef = e.open; exitMs = e.openTimeMs; how = "time"; break; }
      const r = resolveBarrierExit(intent.side, stop, target, e);
      if (r.exit !== "none") { exitRef = r.price!; exitMs = e.openTimeMs + execMs; how = r.exit; ambiguous = r.ambiguous; gapped = r.gapped; break; }
      exitMs = e.openTimeMs + execMs; exitRef = e.close; how = "window_end";
    }
    if (exitRef === null) { missing++; continue; }
    const exitPrice = exitRef * (1 - dir * adverse);
    const gross = dir * (exitPrice - entryPrice) / entryPrice;
    const costReturn = fee * (1 + exitPrice / entryPrice) + 2 * adverse; // fees both sides + spread/slippage (already in prices; reported)
    let fundingReturn: number | null = null;
    if (input.funding.status === "available") {
      fundingReturn = 0;
      for (const f of input.funding.rates) if (f.timeMs > entryOpen && f.timeMs <= exitMs) fundingReturn -= dir * f.rate;
    }
    const net = gross - fee * (1 + exitPrice / entryPrice) + (fundingReturn ?? 0);
    trades.push({ netReturn: net * scale, entryMs: entryOpen, exitMs, notionalFraction: scale, side: intent.side, decisionOpenTimeMs: d.openTimeMs, entryPrice, exitPrice,
      exit: how, ambiguousBar: ambiguous, gapped, fundingReturn, costReturn, overlayScale: scale, reason: intent.reason });
    busyUntil = exitMs;
  }
  return { strategyId: s.id, paramsHash: s.paramsHash, window: input.window, trades,
    diagnostics: { signals, skippedInPosition: skipped, missingExecutionBar: missing, overlayBlocked: blocked, rejections,
      ambiguousExits: trades.filter(t => t.ambiguousBar).length,
      fundingApplied: input.funding.status === "not_applicable" ? "not_applicable" : input.funding.status === "available" } };
}

// ---------------------------------------------------------------------------------------------------
// Walk-forward selection, data gate and experiment comparison
// ---------------------------------------------------------------------------------------------------

export interface IntradayDataset {
  readonly dataClass: "REAL_MARKET" | "SYNTHETIC";
  readonly seriesKey: string;
  readonly productType: "spot" | "linear_perpetual";
  readonly decisionBars: readonly ResearchBar[];
  readonly executionBars: readonly ResearchBar[];
  readonly snapshotHash: string;
  readonly funding: ReplayFunding;
}

export type ExperimentStatus = "BLOCKED" | "SYNTHETIC_MECHANICS_ONLY" | "DEVELOPMENT_EVALUATED";

export interface IntradayExperimentResult {
  readonly strategyId: string;
  readonly version: string;
  readonly status: ExperimentStatus;
  readonly blockedReason: string | null;
  readonly profitabilityEvidence: false;
  readonly trialsExamined: number;
  readonly folds: readonly { readonly testStartMs: number; readonly selectedParamsHash: string | null; readonly trainTrades: number; readonly testTrades: number; readonly testExpectancy: number | null }[];
  readonly testTrades: readonly ReplayTrade[];
  readonly metrics: RiskMetrics | null;
  readonly stability: ReturnType<typeof foldStability> | null;
  readonly meanReturnPValue: number | null;
  readonly fundingApplied: boolean | "not_applicable";
  readonly productionEligible: false;
}

export interface WalkForwardSpec { readonly startMs: number; readonly endMs: number; readonly trainMs: number; readonly testMs: number; readonly minTrainTrades: number }

/**
 * Rolling walk-forward: on each fold, every candidate is replayed on the train window, the best net
 * expectancy (with at least minTrainTrades) is selected, and only that candidate is replayed on the test
 * window. Test results never feed selection. All candidates count as trials for multiple testing.
 */
export function walkForwardExperiment(candidates: readonly IntradayStrategy<Record<string, number | boolean>>[], dataset: IntradayDataset | null, spec: WalkForwardSpec,
  costs: ReplayCosts, latencyMs: number, overlay?: RiskOverlay): IntradayExperimentResult {
  if (candidates.length === 0) throw new RangeError("at least one candidate is required.");
  const ids = new Set(candidates.map(c => c.id));
  if (ids.size !== 1) throw new RangeError("walk-forward candidates must be parameterisations of one strategy, not a mix of hypotheses.");
  const first = candidates[0]!;
  const base = { strategyId: first.id, version: first.version, profitabilityEvidence: false as const, trialsExamined: candidates.length, productionEligible: false as const };
  if (dataset === null || dataset.decisionBars.length === 0 || dataset.executionBars.length === 0) {
    return { ...base, status: "BLOCKED", blockedReason: "real_market_data_unavailable: no licensed 5m/decision series supplied for this experiment",
      folds: [], testTrades: [], metrics: null, stability: null, meanReturnPValue: null, fundingApplied: false };
  }
  if (dataset.productType === "linear_perpetual" && dataset.funding.status === "not_applicable") throw new RangeError("a perpetual dataset must state funding as available or unavailable.");
  if (dataset.productType === "spot" && dataset.funding.status === "available") throw new RangeError("funding cannot apply to spot.");
  const folds = [] as { testStartMs: number; selectedParamsHash: string | null; trainTrades: number; testTrades: number; testExpectancy: number | null }[];
  const testTrades: ReplayTrade[] = [];
  for (let t = spec.startMs; t + spec.trainMs + spec.testMs <= spec.endMs; t += spec.testMs) {
    const train = { startMs: t, endMs: t + spec.trainMs }, test = { startMs: t + spec.trainMs, endMs: t + spec.trainMs + spec.testMs };
    let best: { s: IntradayStrategy<Record<string, number | boolean>>; e: number; n: number } | null = null;
    for (const c of candidates) {
      const r = replayIntradayStrategy(c, { decisionBars: dataset.decisionBars, executionBars: dataset.executionBars, window: train, costs, latencyMs, funding: dataset.funding, overlay });
      if (r.trades.length < spec.minTrainTrades) continue;
      const e = r.trades.reduce((a, x) => a + x.netReturn, 0) / r.trades.length;
      if (best === null || e > best.e || (e === best.e && c.paramsHash < best.s.paramsHash)) best = { s: c, e, n: r.trades.length };
    }
    if (best === null) { folds.push({ testStartMs: test.startMs, selectedParamsHash: null, trainTrades: 0, testTrades: 0, testExpectancy: null }); continue; }
    const r = replayIntradayStrategy(best.s, { decisionBars: dataset.decisionBars, executionBars: dataset.executionBars, window: test, costs, latencyMs, funding: dataset.funding, overlay });
    testTrades.push(...r.trades);
    folds.push({ testStartMs: test.startMs, selectedParamsHash: best.s.paramsHash, trainTrades: best.n, testTrades: r.trades.length,
      testExpectancy: r.trades.length === 0 ? null : r.trades.reduce((a, x) => a + x.netReturn, 0) / r.trades.length });
  }
  const testStart = spec.startMs + spec.trainMs;
  const metrics = testTrades.length === 0 || !(spec.endMs > testStart) ? null : riskMetrics(testTrades, testStart, spec.endMs);
  return { ...base, status: dataset.dataClass === "REAL_MARKET" ? "DEVELOPMENT_EVALUATED" : "SYNTHETIC_MECHANICS_ONLY", blockedReason: null,
    folds, testTrades, metrics, stability: foldStability(folds.map(f => f.testExpectancy)), meanReturnPValue: meanReturnPValue(testTrades.map(t => t.netReturn)),
    fundingApplied: dataset.funding.status === "not_applicable" ? "not_applicable" : dataset.funding.status === "available" };
}

// Two-sided one-sample t-test p-value for mean ≠ 0 (Student t via the regularised incomplete beta).
function betacf(a: number, b: number, x: number): number {
  const MAXIT = 200, EPS = 3e-14, FPMIN = 1e-300;
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - qab * x / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d; let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN; c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN; d = 1 / d; h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN; c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN; d = 1 / d;
    const del = d * c; h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}
function lnGamma(z: number): number {
  const g = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let x = z, y = z, tmp = x + 5.5; tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015; for (const c of g) ser += c / ++y;
  return -tmp + Math.log(2.5066282746310005 * ser / x);
}
export function incompleteBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0; if (x >= 1) return 1;
  const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? bt * betacf(a, b, x) / a : 1 - bt * betacf(b, a, 1 - x) / b;
}
export function meanReturnPValue(returns: readonly number[]): number | null {
  const n = returns.length;
  if (n < 3) return null;
  const sd = stdevOf(returns);
  if (sd === null || sd === 0) return null;
  const m = returns.reduce((a, b) => a + b, 0) / n;
  const t = m / (sd / Math.sqrt(n)), df = n - 1;
  return incompleteBeta(df / 2, 0.5, df / (df + t * t));
}

export interface ExperimentComparison {
  readonly frameworkVersion: typeof INTRADAY_STRATEGY_FRAMEWORK_VERSION;
  readonly reportHash: string;
  readonly rows: readonly {
    readonly strategyId: string; readonly status: ExperimentStatus; readonly blockedReason: string | null; readonly trades: number;
    readonly expectancy: number | null; readonly maxDrawdown: number | null; readonly expectedShortfall5: number | null;
    readonly rawPValue: number | null; readonly holmPValue: number | null; readonly positiveFoldFraction: number | null; readonly trialsExamined: number;
  }[];
  readonly portfolio: PortfolioEvaluation | null;
  /** S08 is a candidate complement to the S05 successors only when its bucket-return correlation is below the threshold. */
  readonly s08ComplementsS05: "yes" | "no" | "unknown";
  readonly conclusions: readonly string[];
  readonly productionEligible: false;
}

export function compareExperiments(results: readonly IntradayExperimentResult[], bucketMs = TIMEFRAME_MS["1h"], highCorrelation = 0.7): ExperimentComparison {
  const evaluated = results.filter(r => r.status !== "BLOCKED");
  const pIdx = evaluated.map((r, k) => [k, r.meanReturnPValue] as const).filter((x): x is readonly [number, number] => x[1] !== null);
  const holm = holmAdjust(pIdx.map(x => x[1]));
  const holmById = new Map(pIdx.map(([k], j) => [evaluated[k]!.strategyId, holm[j]!]));
  let portfolio: PortfolioEvaluation | null = null;
  let complement: "yes" | "no" | "unknown" = "unknown";
  const withTrades = evaluated.filter(r => r.testTrades.length > 0);
  if (withTrades.length >= 2) {
    const start = Math.min(...withTrades.flatMap(r => r.testTrades.map(t => t.entryMs)));
    const end = Math.max(...withTrades.flatMap(r => r.testTrades.map(t => t.exitMs))) + bucketMs;
    const series: Record<string, number[]> = {};
    for (const r of withTrades) series[r.strategyId] = bucketReturns(r.testTrades, Math.floor(start / bucketMs) * bucketMs, end, bucketMs);
    portfolio = evaluatePortfolio(series, highCorrelation);
    const s08 = withTrades.find(r => r.strategyId.startsWith("s08"));
    const s05 = withTrades.filter(r => r.strategyId.startsWith("s05-v"));
    if (s08 !== undefined && s05.length > 0) {
      const s08Row = portfolio.correlation[s08.strategyId] ?? {};
      const cs = s05.map(r => s08Row[r.strategyId]).filter((x): x is number => typeof x === "number");
      complement = cs.length === 0 ? "unknown" : cs.every(c => c < highCorrelation) ? "yes" : "no";
    }
  }
  const rows = results.map(r => ({
    strategyId: r.strategyId, status: r.status, blockedReason: r.blockedReason, trades: r.testTrades.length,
    expectancy: r.metrics?.expectancy ?? null, maxDrawdown: r.metrics?.maxDrawdown ?? null, expectedShortfall5: r.metrics?.expectedShortfall5 ?? null,
    rawPValue: r.meanReturnPValue, holmPValue: holmById.get(r.strategyId) ?? null, positiveFoldFraction: r.stability?.positiveFraction ?? null, trialsExamined: r.trialsExamined,
  }));
  const conclusions: string[] = [];
  if (results.every(r => r.status === "BLOCKED")) conclusions.push("No experiment ran: real-market data is unavailable. No performance claim can be made.");
  if (results.some(r => r.status === "SYNTHETIC_MECHANICS_ONLY")) conclusions.push("Synthetic results test mechanics only and are not evidence of profitability.");
  if (results.some(r => r.status === "DEVELOPMENT_EVALUATED")) conclusions.push("Development-window results only; the untouched holdout requires an owner-approved manifest (authorizeHoldoutEvaluation).");
  conclusions.push("No strategy is production-eligible from this report.");
  const body = { frameworkVersion: INTRADAY_STRATEGY_FRAMEWORK_VERSION, rows, portfolio, s08ComplementsS05: complement, conclusions };
  return { ...body, reportHash: sha256(canonicalJson(body)), productionEligible: false };
}
