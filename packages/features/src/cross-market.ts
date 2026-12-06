import { decCmp, decSub, dec } from "@vie-mavi/domain";
import type { FeatureTimeframe, SeriesIdentity } from "./bars.js";
import { makeObservation, scopeKeyOf, type Availability, type FeatureObservation, type FeatureValue, type InputRef } from "./engine.js";
import { getFeature } from "./registry.js";
import { hashObject } from "@vie-mavi/research";

/**
 * Cross-market layer. Inputs are FEATURE OBSERVATIONS computed separately per
 * series (each normalised by its own VIE-001 baseline); raw turnover from
 * different venues, products or instruments is never pooled or compared.
 * Alignment: identical window open time on the shared UTC grid and identical
 * timeframe (tolerance 0). A missing counterpart is never divergence.
 */
export const CROSS_MARKET_ALLOWLIST = ["BTCUSDT", "ETHUSDT", "SOLUSDT"] as const;

export type PairKind = "spot_vs_perpetual" | "venue_vs_venue" | "asset_vs_asset";

export function pairKind(a: SeriesIdentity, b: SeriesIdentity): PairKind | null {
  if (a.seriesKind !== b.seriesKind) return null;
  if (a.venue === b.venue && a.instrument === b.instrument && a.productType !== b.productType) return "spot_vs_perpetual";
  if (a.productType === b.productType && a.instrument === b.instrument && a.venue !== b.venue) return "venue_vs_venue";
  if (a.venue === b.venue && a.productType === b.productType && a.instrument !== b.instrument && a.quoteAsset === b.quoteAsset) return "asset_vs_asset";
  return null;
}

const ref = (o: FeatureObservation): InputRef => ({ kind: "feature_observation", ref: o.identityHash, firstOpenTimeMs: o.observationOpenTimeMs, lastOpenTimeMs: o.observationOpenTimeMs, count: 1, hash: o.observationHash });

interface PairCheck { readonly availability: Availability; readonly reasons: string[]; readonly kind: PairKind | null }

function checkPair(featureId: string, a: FeatureObservation | undefined, b: FeatureObservation | undefined, sa: SeriesIdentity, sb: SeriesIdentity, timeframe: FeatureTimeframe, openTimeMs: number): PairCheck {
  const kind = pairKind(sa, sb);
  if (kind === null) return { availability: "incompatible_pair", reasons: ["incompatible_pair:" + scopeKeyOf([sa]) + "~" + scopeKeyOf([sb])], kind };
  for (const s of [sa, sb]) {
    if (!(CROSS_MARKET_ALLOWLIST as readonly string[]).includes(s.instrument)) return { availability: "not_in_allowlist", reasons: ["not_in_allowlist:" + s.instrument], kind };
  }
  if (sa.dataClass !== sb.dataClass) return { availability: "mixed_data_class", reasons: ["mixed_data_class:" + sa.dataClass + "/" + sb.dataClass], kind };
  for (const [o, s] of [[a, sa], [b, sb]] as const) {
    if (o === undefined) return { availability: "missing_counterpart", reasons: ["missing_counterpart:" + scopeKeyOf([s])], kind };
    if (o.featureId !== featureId || o.timeframe !== timeframe || o.observationOpenTimeMs !== openTimeMs || o.scopeKey !== scopeKeyOf([s])) {
      return { availability: "incompatible_pair", reasons: ["misaligned_input:" + o.featureId + "@" + o.timeframe + "@" + o.observationOpenTimeMs], kind };
    }
    if (o.availability !== "available") return { availability: "missing_counterpart", reasons: ["counterpart_unavailable:" + scopeKeyOf([s]) + ":" + o.availability], kind };
  }
  if (a!.definitionHash !== b!.definitionHash) return { availability: "incompatible_pair", reasons: ["different_feature_definitions"], kind };
  return { availability: "available", reasons: [], kind };
}

/** Smallest current-window trade count among the given rvol observations; null if any is unknown (no evidence). */
function minTrades(obs: readonly FeatureObservation[]): number | null {
  let m: number | null = null;
  for (const o of obs) {
    const n = o.values["tradeCount"];
    if (typeof n !== "number") return null;
    m = m === null ? n : Math.min(m, n);
  }
  return m;
}

function regime(rvol: string, p: Record<string, string | number>): "quiet" | "contracting" | "normal" | "expanding" {
  if (decCmp(rvol, String(p["expansionRvol"])) >= 0) return "expanding";
  if (decCmp(rvol, String(p["quietRvol"])) <= 0) return "quiet";
  if (decCmp(rvol, String(p["contractionRvol"])) <= 0) return "contracting";
  return "normal";
}

/** vie.xm_activity: compare two series' own vie.rvol at one window. */
export function crossMarketActivity(sa: SeriesIdentity, sb: SeriesIdentity, a: FeatureObservation | undefined, b: FeatureObservation | undefined, timeframe: FeatureTimeframe, openTimeMs: number): FeatureObservation {
  const d = getFeature("vie.xm_activity");
  const c = checkPair("vie.rvol", a, b, sa, sb, timeframe, openTimeMs);
  const inputs = [a, b].filter((o): o is FeatureObservation => o !== undefined).map(ref);
  if (c.availability !== "available") {
    return makeObservation({ definition: d, series: [sa, sb], timeframe, openTimeMs, availability: c.availability, reasons: c.reasons,
      values: { pairKind: c.kind, agreement: null, divergence: false, rvolA: null, rvolB: null, rvolDifference: null, minTradeCount: null }, inputs, baseline: null });
  }
  const ra = a!.values["rvol"] as string;
  const rb = b!.values["rvol"] as string;
  const ga = regime(ra, d.parameters);
  const gb = regime(rb, d.parameters);
  const agreement = ga === "expanding" && gb === "expanding" ? "both_expanding"
    : (ga === "contracting" || ga === "quiet") && (gb === "contracting" || gb === "quiet") ? "both_contracting"
    : ga === "expanding" ? "a_only_expanding" : gb === "expanding" ? "b_only_expanding" : "neither";
  const diff = dec(decSub(ra, rb));
  const oneExpanding = (ga === "expanding") !== (gb === "expanding");
  const gap = decCmp(diff, "0") < 0 ? diff.slice(1) : diff;
  const divergence = oneExpanding && decCmp(gap, String(d.parameters["minRvolGap"])) >= 0;
  return makeObservation({ definition: d, series: [sa, sb], timeframe, openTimeMs, availability: "available", reasons: [],
    values: { pairKind: c.kind, agreement, divergence, rvolA: ra, rvolB: rb, rvolDifference: diff, minTradeCount: minTrades([a!, b!]) }, inputs, baseline: null });
}

/** vie.xm_flow: compare eligible normalised delta and window returns of two trade-aggregate series. */
export function crossMarketFlow(sa: SeriesIdentity, sb: SeriesIdentity, a: FeatureObservation | undefined, b: FeatureObservation | undefined, timeframe: FeatureTimeframe, openTimeMs: number): FeatureObservation {
  const d = getFeature("vie.xm_flow");
  const c = checkPair("vie.flow_price", a, b, sa, sb, timeframe, openTimeMs);
  const inputs = [a, b].filter((o): o is FeatureObservation => o !== undefined).map(ref);
  const empty = { pairKind: c.kind, flowAgreement: null, priceAgreement: null, deltaRatioA: null, deltaRatioB: null, returnA: null, returnB: null };
  if (c.availability !== "available") return makeObservation({ definition: d, series: [sa, sb], timeframe, openTimeMs, availability: c.availability, reasons: c.reasons, values: empty, inputs, baseline: null });
  const k = String(d.parameters["strongDeltaRatio"]);
  const m = String(d.parameters["minMove"]);
  const sign = (v: string, th: string): -1 | 0 | 1 => (decCmp(v, th) >= 0 ? 1 : decCmp(v, "-" + th) <= 0 ? -1 : 0);
  const da = a!.values["deltaRatio"] as string;
  const db = b!.values["deltaRatio"] as string;
  const ra = a!.values["priceReturn"] as string;
  const rb = b!.values["priceReturn"] as string;
  const fs = [sign(da, k), sign(db, k)];
  const ps = [sign(ra, m), sign(rb, m)];
  const agree = (x: number[], weak: string): string => (x[0] === 0 || x[1] === 0 ? weak : x[0] === x[1] ? "same" : "opposite");
  return makeObservation({ definition: d, series: [sa, sb], timeframe, openTimeMs, availability: "available", reasons: [],
    values: { pairKind: c.kind, flowAgreement: agree(fs, "weak"), priceAgreement: agree(ps, "flat"), deltaRatioA: da, deltaRatioB: db, returnA: ra, returnB: rb }, inputs, baseline: null });
}

/** vie.xm_synchronized: synchronised vs isolated expansion across separately computed series at one window. */
export function crossMarketSynchronized(entries: readonly { series: SeriesIdentity; rvol: FeatureObservation | undefined }[], timeframe: FeatureTimeframe, openTimeMs: number): FeatureObservation {
  const d = getFeature("vie.xm_synchronized");
  const excluded: { series: string; reason: string }[] = [];
  const qualified: { series: SeriesIdentity; rvol: string; obs: FeatureObservation }[] = [];
  const classes = new Set(entries.map(e => e.series.dataClass));
  for (const e of entries) {
    const key = scopeKeyOf([e.series]);
    if (!(CROSS_MARKET_ALLOWLIST as readonly string[]).includes(e.series.instrument)) { excluded.push({ series: key, reason: "not_in_allowlist" }); continue; }
    if (e.rvol === undefined) { excluded.push({ series: key, reason: "missing" }); continue; }
    if (e.rvol.featureId !== "vie.rvol" || e.rvol.timeframe !== timeframe || e.rvol.observationOpenTimeMs !== openTimeMs || e.rvol.scopeKey !== key) { excluded.push({ series: key, reason: "misaligned_input" }); continue; }
    if (e.rvol.availability !== "available") { excluded.push({ series: key, reason: e.rvol.availability }); continue; }
    qualified.push({ series: e.series, rvol: e.rvol.values["rvol"] as string, obs: e.rvol });
  }
  const series = entries.map(e => e.series);
  const inputs = entries.map(e => e.rvol).filter((o): o is FeatureObservation => o !== undefined).map(ref);
  const base: Record<string, FeatureValue> = { qualified: qualified.length, expanding: 0, pattern: null, expandingSeries: [], excluded, minTradeCount: null };
  if (classes.size > 1) return makeObservation({ definition: d, series, timeframe, openTimeMs, availability: "mixed_data_class", reasons: ["mixed_data_class"], values: base, inputs, baseline: null });
  if (qualified.length < Number(d.parameters["minQualified"])) {
    return makeObservation({ definition: d, series, timeframe, openTimeMs, availability: "insufficient_qualified_series", reasons: ["qualified_" + qualified.length + "_below_" + String(d.parameters["minQualified"])], values: base, inputs, baseline: null });
  }
  const expanding = qualified.filter(q => decCmp(q.rvol, String(d.parameters["expansionRvol"])) >= 0);
  const fraction = expanding.length / qualified.length;
  const pattern = fraction >= Number(d.parameters["syncFraction"]) && expanding.length >= 2 ? "synchronised" : expanding.length === 1 ? "isolated" : "none";
  return makeObservation({ definition: d, series, timeframe, openTimeMs, availability: "available", reasons: [],
    values: { qualified: qualified.length, expanding: expanding.length, pattern, expandingSeries: expanding.map(e => scopeKeyOf([e.series])).sort(), excluded,
      // Trade evidence of EVERY contributing (qualified) series, not only the expanding ones: the weakest one bounds it.
      minTradeCount: minTrades(qualified.map(e => e.obs)) }, inputs, baseline: null });
}

/**
 * vie.xm_lead_lag: lagged Pearson correlation of window returns (diagnostic,
 * IEEE double). Only windows complete in BOTH series are used. No leading
 * relationship is ever claimed by this feature.
 */
/** One window's return for vie.xm_lead_lag, with the hash of the bar it was computed from (provenance). */
export interface LeadLagReturn {
  readonly ret: string;
  readonly barHash: string;
}

/**
 * vie.xm_lead_lag: lagged return correlations between two compatible, allowlisted series of the same data class.
 * DIAGNOSTIC ONLY: never claims predictive leadership or causality. Only windows at or before t are read, and
 * every source window used is referenced (range, count and a hash over window, return and bar hash per series).
 */
export function crossMarketLeadLag(sa: SeriesIdentity, sb: SeriesIdentity, returnsA: ReadonlyMap<number, LeadLagReturn>, returnsB: ReadonlyMap<number, LeadLagReturn>, timeframe: FeatureTimeframe, openTimeMs: number, tfMs: number): FeatureObservation {
  const d = getFeature("vie.xm_lead_lag");
  const maxLag = Number(d.parameters["maxLag"]);
  const look = Number(d.parameters["lookbackWindows"]);
  const series = [sa, sb];
  // Timestamps must lie on one timeframe grid: an off-grid window is malformed input, never silently realigned or dropped.
  if (!Number.isInteger(tfMs) || tfMs <= 0 || openTimeMs % tfMs !== 0) throw new RangeError("Lead/lag window " + openTimeMs + " is not aligned to the " + timeframe + " grid.");
  for (const [label, m] of [["A", returnsA], ["B", returnsB]] as const) {
    for (const t of m.keys()) if (t % tfMs !== 0) throw new RangeError("Lead/lag series " + label + " return at " + new Date(t).toISOString() + " is not aligned to the " + timeframe + " grid.");
  }
  const empty = { alignedObservations: 0, alignedFirstOpenTimeMs: null, alignedLastOpenTimeMs: null, correlations: [], bestLag: null, claim: "none" };
  // Same pair, allowlist and data-class rules as the other cross-market features.
  const kind = pairKind(sa, sb);
  let refusal: { availability: Availability; reason: string } | null = null;
  if (kind === null) refusal = { availability: "incompatible_pair", reason: "incompatible_pair:" + scopeKeyOf([sa]) + "~" + scopeKeyOf([sb]) };
  else {
    const outside = [sa, sb].find(s => !(CROSS_MARKET_ALLOWLIST as readonly string[]).includes(s.instrument));
    if (outside !== undefined) refusal = { availability: "not_in_allowlist", reason: "not_in_allowlist:" + outside.instrument };
    else if (sa.dataClass !== sb.dataClass) refusal = { availability: "mixed_data_class", reason: "mixed_data_class:" + sa.dataClass + "/" + sb.dataClass };
  }
  if (refusal !== null) {
    return makeObservation({ definition: d, series, timeframe, openTimeMs, availability: refusal.availability, reasons: [refusal.reason], values: empty, inputs: [], baseline: null });
  }
  // Source windows read: A over [t-(look-1), t]; B additionally maxLag earlier for negative lags; never after t.
  const firstA = openTimeMs - (look - 1) * tfMs;
  const firstB = firstA - maxLag * tfMs;
  const sourceRef = (s: SeriesIdentity, m: ReadonlyMap<number, LeadLagReturn>, from: number): InputRef => {
    const used = [...m.entries()].filter(([t]) => t >= from && t <= openTimeMs).sort((x, y) => x[0] - y[0]);
    return { kind: s.seriesKind === "candle" ? "candle_bars" : "trade_aggregate_bars", ref: scopeKeyOf([s]), firstOpenTimeMs: used[0]?.[0] ?? null, lastOpenTimeMs: used.at(-1)?.[0] ?? null,
      count: used.length, hash: hashObject({ windows: used.map(([t, r]) => [t, r.ret, r.barHash]) }) };
  };
  const inputs: InputRef[] = [sourceRef(sa, returnsA, firstA), sourceRef(sb, returnsB, firstB)];
  const times: number[] = [];
  for (let k = look - 1; k >= 0; k -= 1) times.push(openTimeMs - k * tfMs);
  const aligned = times.filter(t => returnsA.has(t) && returnsB.has(t));
  const alignedRange = { alignedObservations: aligned.length, alignedFirstOpenTimeMs: aligned[0] ?? null, alignedLastOpenTimeMs: aligned.at(-1) ?? null };
  if (aligned.length < Number(d.parameters["minAlignedObservations"])) {
    return makeObservation({ definition: d, series, timeframe, openTimeMs, availability: "insufficient_aligned_observations",
      reasons: ["aligned_" + aligned.length + "_below_" + String(d.parameters["minAlignedObservations"])], values: { ...empty, ...alignedRange }, inputs, baseline: null });
  }
  const correlations: Record<string, unknown>[] = [];
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const t of times) {
      const tb = t + lag * tfMs;
      if (tb > openTimeMs) continue; // never look past t
      const ra = returnsA.get(t);
      const rb = returnsB.get(tb);
      if (ra !== undefined && rb !== undefined) { xs.push(Number(ra.ret)); ys.push(Number(rb.ret)); }
    }
    correlations.push({ lag, observations: xs.length, corr: pearson(xs, ys) });
  }
  const valid = correlations.filter(c => c["corr"] !== null);
  const best = valid.length === 0 ? null : valid.reduce((x, y) => (Math.abs(Number(y["corr"])) > Math.abs(Number(x["corr"])) ? y : x));
  return makeObservation({ definition: d, series, timeframe, openTimeMs, availability: "available", reasons: ["diagnostic_only_no_causal_or_leading_claim"],
    values: { ...alignedRange, correlations, bestLag: best === null ? null : Number(best["lag"]), claim: "none" }, inputs, baseline: null });
}

function pearson(x: readonly number[], y: readonly number[]): string | null {
  const n = x.length;
  if (n < 3) return null;
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i += 1) {
    sxy += (x[i]! - mx) * (y[i]! - my);
    sxx += (x[i]! - mx) ** 2;
    syy += (y[i]! - my) ** 2;
  }
  if (sxx === 0 || syy === 0) return null;
  return (sxy / Math.sqrt(sxx * syy)).toFixed(6);
}
