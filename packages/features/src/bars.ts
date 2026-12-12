import {
  ONE_MINUTE_MS,
  TIMEFRAME_MS,
  decCmp,
  decSum,
  type Candle,
  type CandleTimeframe,
  TRADE_TIMEFRAMES,
  type TradeTimeframe,
  type ClassificationStatus,
  type OneMinuteAggregate,
  type ProductType,
  type Venue
} from "@vie-mavi/domain";
import { hashObject } from "@vie-mavi/research";

/**
 * Feature input layer. A FeatureBar is one completed observation window of
 * exactly ONE series (one venue × product × instrument × mapping version for
 * trade aggregates; one candle series for candles). Bars are never pooled
 * across series. Missing windows are explicit bars in state "missing", never
 * zero-activity bars.
 */

export type FeatureTimeframe = Exclude<CandleTimeframe, "1d">;
/** VIE market-intelligence feature windows; 4h remains available for non-trading analytics. */
export const FEATURE_TIMEFRAMES: readonly FeatureTimeframe[] = ["1m", "5m", "10m", "15m", "30m", "45m", "1h", "4h"];
/** Strict subset for features that may be consumed by a trade strategy. */
export type TradeFeatureTimeframe = TradeTimeframe;
export const TRADE_FEATURE_TIMEFRAMES: readonly TradeFeatureTimeframe[] = TRADE_TIMEFRAMES;

export function isTradeFeatureTimeframe(value: unknown): value is TradeFeatureTimeframe {
  return typeof value === "string" && (TRADE_FEATURE_TIMEFRAMES as readonly string[]).includes(value);
}

/** Rejects non-trade market-intelligence intervals before a feature can enter a strategy. */
export function assertTradeFeatureTimeframe(value: unknown): TradeFeatureTimeframe {
  if (!isTradeFeatureTimeframe(value)) {
    throw new RangeError("Trade features are restricted to " + TRADE_FEATURE_TIMEFRAMES.join(", ") + ".");
  }
  return value;
}

/** Where the data came from. Derived features inherit this; fixture data is never real-market evidence. */
export type DataClass = "fixture" | "synthetic" | "local_import" | "exchange";

export interface SeriesIdentity {
  /** trade_aggregate: one-minute trade-derived aggregates of one mapping; candle: one candle series. */
  readonly seriesKind: "trade_aggregate" | "candle";
  /** mapping ID (trade_aggregate) or candle series ID (candle). */
  readonly seriesRef: string;
  readonly venue: Venue;
  readonly productType: ProductType;
  /** Venue symbol, e.g. BTCUSDT. */
  readonly instrument: string;
  readonly quoteAsset: string;
  /** Mapping version for trade aggregates; null for candle series. */
  readonly mappingVersion: string | null;
  readonly dataClass: DataClass;
}

export function seriesLabel(s: SeriesIdentity): string {
  return s.venue + ":" + s.productType + ":" + s.instrument + ":" + s.seriesKind + ":" + s.seriesRef;
}

/**
 * Bar state, most severe first in precedence:
 * unverified_mapping > sequence_gap > stale > missing (no constituent) >
 * incomplete (some constituents missing/incomplete) > degraded > complete.
 */
export type BarState = "complete" | "degraded" | "incomplete" | "missing" | "stale" | "sequence_gap" | "unverified_mapping";

export interface ClassifiedSplit {
  readonly status: ClassificationStatus;
  /** "positive" bucket (RPI / block / buy), "negative" bucket (non-RPI / non-block / sell), "unknown" bucket. Null when not reported. */
  readonly positive: string | null;
  readonly negative: string | null;
  readonly unknown: string | null;
}

export interface FlowSplit extends ClassifiedSplit {
  readonly positiveCount: number | null;
  readonly negativeCount: number | null;
  readonly unknownCount: number | null;
}

export interface FeatureBar {
  readonly openTimeMs: number;
  readonly closeTimeMs: number;
  readonly state: BarState;
  readonly reasons: readonly string[];
  /** Measurements are null unless the bar's volume content is complete (state complete or degraded). */
  readonly open: string | null;
  readonly high: string | null;
  readonly low: string | null;
  readonly close: string | null;
  readonly quoteTurnover: string | null;
  readonly baseQuantity: string | null;
  readonly tradeCount: number | null;
  /** Aggressor (taker-side) quote-turnover split; buy = positive, sell = negative. */
  readonly flow: FlowSplit;
  readonly rpi: ClassifiedSplit;
  readonly block: ClassifiedSplit;
  readonly duplicateEvents: number | null;
  /** Constituent one-minute windows expected / present (trade aggregates); 1/1 for candles. */
  readonly constituentsExpected: number;
  readonly constituentsPresent: number;
  /** Hash of exactly the source content used for this bar (capture statistics excluded). */
  readonly inputHash: string;
}

export interface FeatureSeries {
  readonly identity: SeriesIdentity;
  readonly timeframe: FeatureTimeframe;
  readonly bars: ReadonlyMap<number, FeatureBar>;
  /** First open time of the series' history (warm-up reference). */
  readonly historyStartMs: number;
  /** Hash of the whole input snapshot (all bars in order). */
  readonly snapshotHash: string;
}

const NOT_REPORTED: ClassifiedSplit = { status: "not_reported", positive: null, negative: null, unknown: null };
const FLOW_NOT_REPORTED: FlowSplit = { ...NOT_REPORTED, positiveCount: null, negativeCount: null, unknownCount: null };

/** Quality reasons that concern only the aggressor split: the volume content stays complete. */
const FLOW_ONLY_REASONS = new Set(["aggressor_partially_unknown"]);

function minuteContent(a: OneMinuteAggregate): unknown {
  return [a.windowStartMs, a.coverageState, a.coveredDurationMs, a.openPrice, a.highPrice, a.lowPrice, a.closePrice, a.baseQuantity, a.quoteTurnover,
    a.tradeCount, a.aggressorClassificationStatus, a.aggressorBuyQuoteTurnover, a.aggressorSellQuoteTurnover, a.aggressorUnknownQuoteTurnover,
    a.aggressorBuyTradeCount, a.aggressorSellTradeCount, a.aggressorUnknownTradeCount, a.rpiClassificationStatus, a.rpiQuoteTurnover, a.nonRpiQuoteTurnover,
    a.rpiUnclassifiedQuoteTurnover, a.blockTradeClassificationStatus, a.blockTradeQuoteTurnover, a.nonBlockTradeQuoteTurnover,
    a.blockTradeUnclassifiedQuoteTurnover, [...a.qualityReasons].sort(), a.aggregationVersion, a.series.mappingVersion];
}

/** Minute-level state for roll-up: a "degraded" window whose only reasons concern the aggressor split is volume-complete. */
function minuteState(a: OneMinuteAggregate): BarState {
  switch (a.coverageState) {
    case "complete": return "complete";
    case "degraded": return a.qualityReasons.every(r => FLOW_ONLY_REASONS.has(r)) ? "complete" : "degraded";
    case "stale": return "stale";
    case "sequence_gap": return "sequence_gap";
    case "unverified_mapping": return "unverified_mapping";
    case "incomplete":
    case "unavailable": return "incomplete";
  }
}

function combineSplit(parts: readonly ClassifiedSplit[]): ClassifiedSplit {
  if (parts.length === 0 || parts.some(p => p.status === "not_reported" || p.positive === null || p.negative === null || p.unknown === null)) return NOT_REPORTED;
  return {
    status: parts.every(p => p.status === "complete") ? "complete" : "partial",
    positive: decSum(parts.map(p => p.positive as string)),
    negative: decSum(parts.map(p => p.negative as string)),
    unknown: decSum(parts.map(p => p.unknown as string))
  };
}

function combineFlow(parts: readonly FlowSplit[]): FlowSplit {
  const s = combineSplit(parts);
  if (s.status === "not_reported" || parts.some(p => p.positiveCount === null || p.negativeCount === null || p.unknownCount === null)) return FLOW_NOT_REPORTED;
  const sum = (k: "positiveCount" | "negativeCount" | "unknownCount"): number => parts.reduce((t, p) => t + (p[k] as number), 0);
  return { ...s, positiveCount: sum("positiveCount"), negativeCount: sum("negativeCount"), unknownCount: sum("unknownCount") };
}

function aggregateFlow(a: OneMinuteAggregate): FlowSplit {
  // Rows written before migration 011 have no breakdown (undefined/null): not reported, never zero.
  if (a.aggressorClassificationStatus === undefined || a.aggressorClassificationStatus === null || a.aggressorClassificationStatus === "not_reported") return FLOW_NOT_REPORTED;
  return {
    status: a.aggressorClassificationStatus, positive: a.aggressorBuyQuoteTurnover, negative: a.aggressorSellQuoteTurnover, unknown: a.aggressorUnknownQuoteTurnover,
    positiveCount: a.aggressorBuyTradeCount, negativeCount: a.aggressorSellTradeCount, unknownCount: a.aggressorUnknownTradeCount
  };
}

const split = (status: ClassificationStatus, p: string | null, n: string | null, u: string | null): ClassifiedSplit =>
  status === "not_reported" ? NOT_REPORTED : { status, positive: p, negative: n, unknown: u };

/**
 * Roll one-minute trade aggregates of ONE mapping up to a feature timeframe.
 * A bar's measurements exist only when every constituent minute is present
 * and volume-complete; otherwise the bar carries the most severe state and
 * null measurements (never a partial sum presented as the window total).
 */
export function barsFromAggregates(identity: SeriesIdentity, aggregates: readonly OneMinuteAggregate[], timeframe: FeatureTimeframe, range: { fromMs: number; toMs: number }): FeatureSeries {
  if (identity.seriesKind !== "trade_aggregate") throw new RangeError("barsFromAggregates needs a trade_aggregate series identity.");
  const tf = TIMEFRAME_MS[timeframe];
  if (range.fromMs % tf !== 0 || range.toMs % tf !== 0 || range.toMs <= range.fromMs) throw new RangeError("Range must be aligned to the " + timeframe + " UTC grid.");
  const byMinute = new Map<number, OneMinuteAggregate>();
  for (const a of aggregates) {
    if (a.series.mappingId !== identity.seriesRef || a.series.venue !== identity.venue || a.series.productType !== identity.productType ||
      a.series.venueInstrumentId !== identity.instrument || a.series.quoteAsset !== identity.quoteAsset) {
      throw new RangeError("Aggregate from another series (" + a.series.venue + ":" + a.series.productType + ":" + a.series.venueInstrumentId + "); series are never pooled.");
    }
    if (identity.mappingVersion !== null && a.series.mappingVersion !== identity.mappingVersion) {
      throw new RangeError("Aggregate mapping version " + a.series.mappingVersion + " differs from the series mapping version " + identity.mappingVersion + ".");
    }
    if (byMinute.has(a.windowStartMs)) throw new RangeError("Duplicate aggregate window " + new Date(a.windowStartMs).toISOString() + ".");
    byMinute.set(a.windowStartMs, a);
  }
  const per = tf / ONE_MINUTE_MS;
  const bars = new Map<number, FeatureBar>();
  for (let t = range.fromMs; t < range.toMs; t += tf) {
    const minutes: OneMinuteAggregate[] = [];
    for (let k = 0; k < per; k += 1) {
      const m = byMinute.get(t + k * ONE_MINUTE_MS);
      if (m !== undefined) minutes.push(m);
    }
    const states = minutes.map(minuteState);
    let state: BarState;
    if (states.includes("unverified_mapping")) state = "unverified_mapping";
    else if (states.includes("sequence_gap")) state = "sequence_gap";
    else if (states.includes("stale")) state = "stale";
    else if (minutes.length === 0) state = "missing";
    else if (minutes.length < per || states.includes("incomplete")) state = "incomplete";
    else if (states.includes("degraded")) state = "degraded";
    else state = "complete";
    const reasons = [...new Set(minutes.flatMap(m => m.qualityReasons))].sort();
    if (minutes.length < per && minutes.length > 0) reasons.push("missing_minutes:" + (per - minutes.length));
    const measured = state === "complete" || state === "degraded";
    const sorted = [...minutes].sort((a, b) => a.windowStartMs - b.windowStartMs);
    const quotes = sorted.map(m => m.quoteTurnover);
    const bases = sorted.map(m => m.baseQuantity);
    const prices = sorted.filter(m => m.openPrice !== null);
    // Exact decimal comparison: distinct prices that collapse to the same IEEE-754 double must stay distinct.
    const pick = (f: (m: OneMinuteAggregate) => string | null, want: 1 | -1): string | null => {
      let best: string | null = null;
      for (const m of prices) {
        const v = f(m);
        if (v !== null && (best === null || decCmp(v, best) === want)) best = v;
      }
      return best;
    };
    bars.set(t, {
      openTimeMs: t,
      closeTimeMs: t + tf,
      state,
      reasons,
      open: measured ? (prices[0]?.openPrice ?? null) : null,
      high: measured ? pick(m => m.highPrice, 1) : null,
      low: measured ? pick(m => m.lowPrice, -1) : null,
      close: measured ? (prices.at(-1)?.closePrice ?? null) : null,
      quoteTurnover: measured && quotes.every(q => q !== null) ? decSum(quotes as string[]) : null,
      baseQuantity: measured && bases.every(q => q !== null) ? decSum(bases as string[]) : null,
      tradeCount: measured && sorted.every(m => m.tradeCount !== null) ? sorted.reduce((s, m) => s + (m.tradeCount as number), 0) : null,
      flow: measured ? combineFlow(sorted.map(aggregateFlow)) : FLOW_NOT_REPORTED,
      rpi: measured ? combineSplit(sorted.map(m => split(m.rpiClassificationStatus, m.rpiQuoteTurnover, m.nonRpiQuoteTurnover, m.rpiUnclassifiedQuoteTurnover))) : NOT_REPORTED,
      block: measured ? combineSplit(sorted.map(m => split(m.blockTradeClassificationStatus, m.blockTradeQuoteTurnover, m.nonBlockTradeQuoteTurnover, m.blockTradeUnclassifiedQuoteTurnover))) : NOT_REPORTED,
      duplicateEvents: sorted.every(m => typeof m.duplicateEventCount === "number") ? sorted.reduce((s, m) => s + m.duplicateEventCount, 0) : null,
      constituentsExpected: per,
      constituentsPresent: minutes.length,
      inputHash: hashObject({ kind: "trade_aggregate_bar", seriesRef: identity.seriesRef, timeframe, openTimeMs: t, minutes: sorted.map(minuteContent) })
    });
  }
  return finishSeries(identity, timeframe, bars, range.fromMs);
}

/**
 * Candles of ONE series as feature bars (the candle timeframe is the feature
 * timeframe). Candle-derived turnover never carries aggressor, RPI or block
 * classification: those splits are "not_reported".
 */
export function barsFromCandles(identity: SeriesIdentity, candles: readonly Candle[], range: { fromMs: number; toMs: number }): FeatureSeries {
  if (identity.seriesKind !== "candle") throw new RangeError("barsFromCandles needs a candle series identity.");
  const timeframe = candles[0]?.series.timeframe;
  if (timeframe === undefined) throw new RangeError("No candles.");
  if (timeframe === "1d") throw new RangeError("1d is not a VIE feature timeframe (the VIE-001 proposal marks it unsupported).");
  const tf = TIMEFRAME_MS[timeframe];
  if (range.fromMs % tf !== 0 || range.toMs % tf !== 0 || range.toMs <= range.fromMs) throw new RangeError("Range must be aligned to the " + timeframe + " UTC grid.");
  const byOpen = new Map<number, Candle>();
  for (const c of candles) {
    if (c.series.venue !== identity.venue || c.series.productType !== identity.productType || c.series.symbol !== identity.instrument || c.series.timeframe !== timeframe) {
      throw new RangeError("Candle from another series or timeframe; series are never pooled.");
    }
    if (!c.isFinal) throw new RangeError("Only completed candles are feature inputs.");
    if (c.openTimeMs % tf !== 0) throw new RangeError("Candle open time " + new Date(c.openTimeMs).toISOString() + " is not aligned to the " + timeframe + " UTC grid.");
    // Never choose silently between two candles for the same window: conflicting inputs are an error.
    if (byOpen.has(c.openTimeMs)) throw new RangeError("Duplicate candle " + new Date(c.openTimeMs).toISOString() + ".");
    byOpen.set(c.openTimeMs, c);
  }
  const bars = new Map<number, FeatureBar>();
  for (let t = range.fromMs; t < range.toMs; t += tf) {
    const c = byOpen.get(t);
    bars.set(t, c === undefined
      ? { openTimeMs: t, closeTimeMs: t + tf, state: "missing", reasons: ["candle_missing"], open: null, high: null, low: null, close: null, quoteTurnover: null,
        baseQuantity: null, tradeCount: null, flow: FLOW_NOT_REPORTED, rpi: NOT_REPORTED, block: NOT_REPORTED, duplicateEvents: null, constituentsExpected: 1,
        constituentsPresent: 0, inputHash: hashObject({ kind: "candle_bar", seriesRef: identity.seriesRef, openTimeMs: t, absent: true }) }
      : { openTimeMs: t, closeTimeMs: t + tf, state: "complete", reasons: [], open: c.open, high: c.high, low: c.low, close: c.close, quoteTurnover: c.quoteVolume,
        baseQuantity: c.baseVolume, tradeCount: c.tradeCount, flow: FLOW_NOT_REPORTED, rpi: NOT_REPORTED, block: NOT_REPORTED, duplicateEvents: null,
        constituentsExpected: 1, constituentsPresent: 1,
        inputHash: hashObject({ kind: "candle_bar", seriesRef: identity.seriesRef, openTimeMs: t, c: [c.open, c.high, c.low, c.close, c.baseVolume, c.quoteVolume, c.tradeCount, c.source] }) });
  }
  return finishSeries(identity, timeframe, bars, range.fromMs);
}

function finishSeries(identity: SeriesIdentity, timeframe: FeatureTimeframe, bars: Map<number, FeatureBar>, historyStartMs: number): FeatureSeries {
  const ordered = [...bars.values()].sort((a, b) => a.openTimeMs - b.openTimeMs);
  return { identity, timeframe, bars, historyStartMs, snapshotHash: hashObject({ identity, timeframe, bars: ordered.map(b => b.inputHash) }) };
}

/** The same series restricted to bars that closed at or before `asOfCloseMs` (no future data). */
export function visibleUpTo(series: FeatureSeries, asOfCloseMs: number): FeatureSeries {
  const bars = new Map<number, FeatureBar>();
  for (const [t, b] of series.bars) if (b.closeTimeMs <= asOfCloseMs) bars.set(t, b);
  return finishSeries(series.identity, series.timeframe, bars, series.historyStartMs);
}
