import { FundamentalsError, type SourceClass } from "./common.js";
import type { FundamentalAnalysis, HistoricalComparable } from "./intelligence.js";
import { grantIngestPermit, type IngestPermit } from "./official-feeds.js";
import type { SourceRightsPolicy } from "./rights.js";

/**
 * Build 26: evidence-backed event reports on top of CFIE (intelligence.ts, market-context.ts).
 *
 * Adds point-in-time source reliability, cross-venue reaction comparison, confounder detection and a
 * per-event report that keeps six kinds of statement apart: verified facts, unverified claims,
 * historical observations, statistical associations, possible explanations and unknown causes. Nothing
 * here publishes or alerts; reports carry `publication: "NOT_PUBLISHED"` and `alerts: "DISABLED"`.
 * External providers sit behind a replaceable interface that refuses to fetch without recorded rights
 * and an explicit enable flag; only fixture providers are exercised in tests.
 */
export const EVENT_REPORT_VERSION = "spatium-event-report-v1" as const;

// ---------------------------------------------------------------------------------------------------
// Source reliability (point in time)
// ---------------------------------------------------------------------------------------------------

export interface SourceOutcome {
  readonly sourceId: string;
  readonly reportedAt: string;
  /** When the claim was resolved (confirmed by a primary source or retracted); null while unresolved. */
  readonly resolvedAt: string | null;
  readonly outcome: "confirmed" | "retracted" | "unresolved";
}

export interface SourceReliability {
  readonly sourceId: string;
  readonly asOf: string;
  readonly resolved: number;
  readonly confirmed: number;
  readonly retracted: number;
  /** Beta(1,1) posterior mean of the confirmation rate; null below the minimum history. */
  readonly score: number | null;
  readonly status: "INSUFFICIENT_HISTORY" | "RELIABLE" | "MIXED" | "UNRELIABLE";
}

/** Only outcomes resolved at or before `asOf` count, so a report never uses a later confirmation. */
export function sourceReliability(sourceId: string, history: readonly SourceOutcome[], asOf: string, minResolved = 5): SourceReliability {
  const t = Date.parse(asOf);
  if (!Number.isFinite(t)) throw new FundamentalsError("INVALID_INSTANT", "asOf is not a valid instant.");
  const known = history.filter(h => h.sourceId === sourceId && h.outcome !== "unresolved" && h.resolvedAt !== null && Date.parse(h.resolvedAt) <= t);
  const confirmed = known.filter(h => h.outcome === "confirmed").length, retracted = known.length - confirmed;
  if (known.length < minResolved) return { sourceId, asOf, resolved: known.length, confirmed, retracted, score: null, status: "INSUFFICIENT_HISTORY" };
  const score = (confirmed + 1) / (known.length + 2);
  return { sourceId, asOf, resolved: known.length, confirmed, retracted, score, status: score >= 0.8 ? "RELIABLE" : score >= 0.5 ? "MIXED" : "UNRELIABLE" };
}

// ---------------------------------------------------------------------------------------------------
// Cross-venue reaction comparison
// ---------------------------------------------------------------------------------------------------

export interface VenueReaction {
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  /** Return from event alignment to the end of the window; null when not measured. */
  readonly postReturn: number | null;
  readonly turnoverRatio: number | null;
}

export interface VenueComparison {
  readonly status: "NOT_MEASURED" | "SINGLE_VENUE" | "CONSISTENT" | "DIVERGENT";
  readonly venuesMeasured: number;
  readonly signAgreement: number | null;
  readonly dispersion: number | null;
  readonly largestMove: { readonly venue: string; readonly productType: string; readonly postReturn: number } | null;
  readonly note: string;
}

export function compareVenueReactions(reactions: readonly VenueReaction[], minMove = 0.005): VenueComparison {
  const m = reactions.filter((r): r is VenueReaction & { postReturn: number } => r.postReturn !== null && Number.isFinite(r.postReturn));
  if (m.length === 0) return { status: "NOT_MEASURED", venuesMeasured: 0, signAgreement: null, dispersion: null, largestMove: null, note: "No venue reaction was measured." };
  const largest = [...m].sort((a, b) => Math.abs(b.postReturn) - Math.abs(a.postReturn) || a.venue.localeCompare(b.venue))[0]!;
  const lm = { venue: largest.venue, productType: largest.productType, postReturn: largest.postReturn };
  if (m.length === 1) return { status: "SINGLE_VENUE", venuesMeasured: 1, signAgreement: null, dispersion: null, largestMove: lm, note: "Only one venue measured; cross-venue consistency is unknown." };
  const sign = Math.sign(largest.postReturn);
  const agree = m.filter(r => Math.sign(r.postReturn) === sign || Math.abs(r.postReturn) < minMove).length / m.length;
  const mean = m.reduce((a, r) => a + r.postReturn, 0) / m.length;
  const dispersion = Math.sqrt(m.reduce((a, r) => a + (r.postReturn - mean) ** 2, 0) / (m.length - 1));
  const moved = m.filter(r => Math.abs(r.postReturn) >= minMove).length;
  const consistent = agree === 1 && (moved === m.length || moved === 0);
  return { status: consistent ? "CONSISTENT" : "DIVERGENT", venuesMeasured: m.length, signAgreement: agree, dispersion, largestMove: lm,
    note: consistent ? "Venues moved in the same direction." : moved < m.length && moved > 0 ? "Only some venues moved: a venue-specific cause (listing, outage, liquidity) is possible." : "Venues moved in different directions." };
}

// ---------------------------------------------------------------------------------------------------
// Confounders
// ---------------------------------------------------------------------------------------------------

export interface ConfounderInput {
  readonly eventId: string;
  readonly assetIds: readonly string[];
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly otherEvents: ReadonlyArray<{ readonly eventId: string; readonly assetIds: readonly string[]; readonly scope: string; readonly occurredAt: string | null; readonly discoveredAt: string }>;
  /** Benchmark (market) return over the same window, if measured. */
  readonly benchmarkReturn: number | null;
  readonly assetReturn: number | null;
}

export interface Confounder { readonly kind: "OVERLAPPING_ASSET_EVENT" | "MARKET_WIDE_EVENT" | "MARKET_MOVE" | "BENCHMARK_NOT_MEASURED"; readonly detail: string; readonly eventId?: string }

export function detectConfounders(i: ConfounderInput, marketMoveShare = 0.5): Confounder[] {
  const a = Date.parse(i.windowStart), b = Date.parse(i.windowEnd);
  if (!(b > a)) throw new FundamentalsError("INVALID_WINDOW", "window must be non-empty.");
  const out: Confounder[] = [];
  for (const e of i.otherEvents) {
    if (e.eventId === i.eventId) continue;
    const t = Date.parse(e.occurredAt ?? e.discoveredAt);
    if (!(t >= a && t <= b)) continue;
    if (e.scope === "MARKET_WIDE") out.push({ kind: "MARKET_WIDE_EVENT", detail: "A market-wide event falls inside the window.", eventId: e.eventId });
    else if (e.assetIds.some(x => i.assetIds.includes(x))) out.push({ kind: "OVERLAPPING_ASSET_EVENT", detail: "Another event on the same asset falls inside the window.", eventId: e.eventId });
  }
  if (i.benchmarkReturn === null) out.push({ kind: "BENCHMARK_NOT_MEASURED", detail: "Broad market movement over the window was not measured." });
  else if (i.assetReturn !== null && Math.abs(i.assetReturn) > 0 && Math.sign(i.benchmarkReturn) === Math.sign(i.assetReturn)
    && Math.abs(i.benchmarkReturn) >= marketMoveShare * Math.abs(i.assetReturn)) {
    out.push({ kind: "MARKET_MOVE", detail: `The market moved ${(i.benchmarkReturn * 100).toFixed(2)}% in the same direction over the window.` });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Structured event report
// ---------------------------------------------------------------------------------------------------

export interface EventReport {
  readonly version: typeof EVENT_REPORT_VERSION;
  readonly eventId: string;
  readonly eventVersion: number;
  readonly verifiedFacts: readonly string[];
  readonly unverifiedClaims: readonly string[];
  readonly historicalObservations: readonly string[];
  readonly statisticalAssociations: readonly string[];
  readonly possibleExplanations: readonly string[];
  readonly unknownCauses: readonly string[];
  readonly venueComparison: VenueComparison;
  readonly sourceReliability: readonly SourceReliability[];
  readonly causality: "NOT_ESTABLISHED";
  readonly publication: "NOT_PUBLISHED";
  readonly alerts: "DISABLED";
}

function pct(x: number): string { return (x * 100).toFixed(2) + "%"; }

export function buildEventReport(i: {
  readonly analysis: FundamentalAnalysis;
  readonly headline: string;
  readonly venueReactions: readonly VenueReaction[];
  readonly confounders: readonly Confounder[];
  readonly sourceHistory: readonly SourceOutcome[];
  readonly asOf: string;
}): EventReport {
  const a = i.analysis;
  const verified: string[] = [], claims: string[] = [], history: string[] = [], assoc: string[] = [], explanations: string[] = [], unknown: string[] = [];
  const primary = a.sourceEvidence.filter(e => e.lineageType === "ORIGINATES" && /OFFICIAL/u.test(e.sourceClass));
  if (a.verificationStatus === "CONFIRMED") {
    verified.push(`Event type ${a.classification.type} confirmed (${primary.length} primary source${primary.length === 1 ? "" : "s"}, ${a.independentSources} independent).`);
    if (a.eventTimestamp !== null) verified.push(`Event time ${a.eventTimestamp}; first seen ${a.discoveryTimestamp}.`);
  } else {
    claims.push(`"${i.headline}" — status ${a.verificationStatus.toLowerCase().replace(/_/gu, " ")}; not confirmed by a primary source.`);
    if (a.eventTimestamp !== null) claims.push(`Reported event time ${a.eventTimestamp} (not verified).`);
  }
  verified.push(`Discovered by SPATIUM at ${a.discoveryTimestamp}.`);
  const items: readonly HistoricalComparable[] = a.historicalComparables.items;
  if (items.length === 0) history.push("No comparable events are stored.");
  else {
    const ars = items.map(c => c.abnormalReturn).filter((x): x is number => x !== null).sort((x, y) => x - y);
    const assocCount = items.filter(c => c.label === "ASSOCIATION_OBSERVED").length;
    history.push(`${items.length} stored comparable event${items.length === 1 ? "" : "s"} of this type; ${assocCount} showed an association after controls.`);
    if (ars.length > 0) history.push(`Median abnormal return of comparables: ${pct(ars[Math.floor(ars.length / 2)]!)} (n=${ars.length}). Past reactions do not predict this one.`);
  }
  for (const r of a.observedResponse) {
    if (r.status === "NOT_MEASURED") continue;
    const p = r.adjustedTailProbability === null ? "" : `, adjusted p=${r.adjustedTailProbability.toFixed(3)}`;
    const ar = r.abnormalReturn === null ? "" : `, abnormal return ${pct(r.abnormalReturn)}`;
    assoc.push(`${r.assetId}: ${r.status.toLowerCase().replace(/_/gu, " ")}${ar}${p}. An association is not a cause.`);
  }
  for (const e of a.alternativeExplanations) explanations.push(e);
  for (const c of i.confounders) explanations.push(c.detail);
  const venueComparison = compareVenueReactions(i.venueReactions);
  if (venueComparison.status === "DIVERGENT") explanations.push(venueComparison.note);
  const measuredAssociation = a.observedResponse.some(r => r.status === "ASSOCIATION_OBSERVED");
  if (!measuredAssociation) unknown.push("No price or volume response distinguishable from controls has been established for this event.");
  if (a.verificationStatus !== "CONFIRMED") unknown.push("Whether the event happened as described is not established.");
  unknown.push("The cause of any market move around this event is not established.");
  const sources = [...new Set(a.sourceEvidence.map(e => e.sourceId))].sort();
  return {
    version: EVENT_REPORT_VERSION, eventId: a.eventId, eventVersion: a.eventVersion,
    verifiedFacts: verified, unverifiedClaims: claims, historicalObservations: history, statisticalAssociations: assoc,
    possibleExplanations: [...new Set(explanations)], unknownCauses: unknown, venueComparison,
    sourceReliability: sources.map(s => sourceReliability(s, i.sourceHistory, i.asOf)),
    causality: "NOT_ESTABLISHED", publication: "NOT_PUBLISHED", alerts: "DISABLED",
  };
}

// ---------------------------------------------------------------------------------------------------
// Replaceable providers (rights-gated, disabled by default)
// ---------------------------------------------------------------------------------------------------

export interface ProviderItem {
  readonly externalId: string;
  readonly title: string;
  readonly url: string | null;
  readonly publishedAt: string | null;
  readonly firstSeenAt: string;
}

export interface EventProvider {
  readonly sourceId: string;
  readonly sourceClass: SourceClass;
  /** Implementations receive a permit; they cannot be called without one. */
  fetchSince(permit: IngestPermit, sinceIso: string): Promise<readonly ProviderItem[]>;
}

/** Test-only provider that replays recorded fixtures. It asserts nothing about commercial permission. */
export class FixtureEventProvider implements EventProvider {
  public calls = 0;
  public constructor(public readonly sourceId: string, public readonly sourceClass: SourceClass, private readonly items: readonly ProviderItem[]) {}
  public async fetchSince(permit: IngestPermit, sinceIso: string): Promise<readonly ProviderItem[]> {
    if (permit.sourceId !== this.sourceId) throw new FundamentalsError("SOURCE_ID_MISMATCH", "Permit is for another source.");
    this.calls++;
    const t = Date.parse(sinceIso);
    return this.items.filter(x => Date.parse(x.firstSeenAt) > t);
  }
}

/**
 * Fetches only when (1) the provider is explicitly enabled and (2) a current rights policy grants
 * ingestion. Unapproved sources stay off: the provider is never called and the result says why.
 */
export async function fetchFromProvider(p: EventProvider, opts: { readonly enabled: boolean; readonly policy: SourceRightsPolicy | null; readonly sinceIso: string; readonly now: Date }):
  Promise<{ readonly status: "FETCHED"; readonly items: readonly ProviderItem[] } | { readonly status: "REFUSED"; readonly reason: string }> {
  if (!opts.enabled) return { status: "REFUSED", reason: "provider_disabled" };
  let permit: IngestPermit;
  try { permit = grantIngestPermit(opts.policy, { sourceId: p.sourceId, sourceClass: p.sourceClass, enabled: opts.enabled }, opts.now); }
  catch (e) { return { status: "REFUSED", reason: "rights:" + (e instanceof FundamentalsError ? e.code : (e as Error).message) }; }
  return { status: "FETCHED", items: await p.fetchSince(permit, opts.sinceIso) };
}
