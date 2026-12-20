import type { EventStudyControlAssessment } from "./intelligence.js";

/**
 * Shared event-to-market context model (Build 18). It joins three things that are measured separately:
 * the market move (a scanner volume surge and its price change), the move's scope across instruments
 * and venues, and the rights-checked fundamental context already attributed to the surge (attribution.ts).
 *
 * The output distinguishes three answers and never more:
 *  - EVENT_CONTEXT_CONFIRMED: a verified event, public and known before the move, directly linked to the asset,
 *    and consistent with the move's scope. "Confirmed" describes the EVENT, not causation.
 *  - POSSIBLE_EXPLANATION: weaker or scope-inconsistent context.
 *  - NO_DRIVER_ESTABLISHED: nothing qualifies. An unexplained surge stays unexplained.
 * plus NOT_INVESTIGATED when no investigation exists (never rendered as "no news").
 * Causality is NOT_ESTABLISHED and direction NOT_INFERRED in every case.
 */
export const MARKET_CONTEXT_VERSION = "spatium-market-context-v1" as const;

export type MoveScope = "ASSET_SPECIFIC" | "CROSS_VENUE_ASSET" | "EXCHANGE_SPECIFIC" | "MARKET_WIDE" | "UNDETERMINED";
export type MoveKind = "VOLUME_SURGE" | "VOLUME_AND_PRICE_MOVE";

export interface MarketConcurrency {
  readonly sameInstrumentOtherVenues: number;
  readonly sameVenueOtherInstruments: number;
  readonly otherInstruments: number;
  readonly venuesWithSurges: number;
}

/** Engineering defaults, not owner-approved; reported with every classification. */
export const MOVE_SCOPE_THRESHOLDS = Object.freeze({
  marketWideInstruments: 10,
  marketWideVenues: 2,
  exchangeInstruments: 5,
  priceMovePct: 1.0,
  approval: "engineering defaults; not owner-approved",
});

export interface MoveClassification {
  readonly scope: MoveScope;
  readonly kind: MoveKind;
  readonly reasons: readonly string[];
  readonly thresholds: typeof MOVE_SCOPE_THRESHOLDS;
}

const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/** Reads the 048 concurrency summary defensively; anything malformed or absent is null (scope UNDETERMINED). */
export function parseConcurrency(raw: unknown): MarketConcurrency | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const a = count(r["sameInstrumentOtherVenues"]), b = count(r["sameVenueOtherInstruments"]), c = count(r["otherInstruments"]), d = count(r["venuesWithSurges"]);
  return a === null || b === null || c === null || d === null ? null
    : { sameInstrumentOtherVenues: a, sameVenueOtherInstruments: b, otherInstruments: c, venuesWithSurges: d };
}

export function classifyMove(concurrency: MarketConcurrency | null, priceChangePct: number | null, t = MOVE_SCOPE_THRESHOLDS): MoveClassification {
  const reasons: string[] = [];
  let kind: MoveKind = "VOLUME_SURGE";
  if (priceChangePct === null || !Number.isFinite(priceChangePct)) reasons.push("price_change_not_measured");
  else if (Math.abs(priceChangePct) >= t.priceMovePct) kind = "VOLUME_AND_PRICE_MOVE";
  if (concurrency === null) return { scope: "UNDETERMINED", kind, reasons: [...reasons, "concurrency_not_available"], thresholds: t };
  const elsewhere = concurrency.otherInstruments - concurrency.sameVenueOtherInstruments;
  let scope: MoveScope;
  if (concurrency.otherInstruments >= t.marketWideInstruments && concurrency.venuesWithSurges >= t.marketWideVenues) {
    scope = "MARKET_WIDE"; reasons.push("many_instruments_across_venues:" + concurrency.otherInstruments);
  } else if (concurrency.sameVenueOtherInstruments >= t.exchangeInstruments && elsewhere < t.exchangeInstruments) {
    scope = "EXCHANGE_SPECIFIC"; reasons.push("concentrated_on_one_venue:" + concurrency.sameVenueOtherInstruments);
  } else if (concurrency.sameInstrumentOtherVenues > 0) {
    scope = "CROSS_VENUE_ASSET"; reasons.push("same_instrument_on_other_venues:" + concurrency.sameInstrumentOtherVenues);
  } else {
    scope = "ASSET_SPECIFIC";
  }
  return { scope, kind, reasons, thresholds: t };
}

/** An event attributed to the surge, as stored by the investigation (vie_app.v_fi_surge_explanations.events). */
export interface AttributedEvent {
  readonly eventId: string;
  readonly tier: string;
  readonly category: string;
  readonly status: string;
  readonly sourceConfidence: string;
  readonly relationship: string;
  readonly title?: string | null;
}

export type ExplanationStatus = "EVENT_CONTEXT_CONFIRMED" | "POSSIBLE_EXPLANATION" | "NO_DRIVER_ESTABLISHED" | "NOT_INVESTIGATED";

export interface SurgeExplanation {
  readonly version: typeof MARKET_CONTEXT_VERSION;
  readonly status: ExplanationStatus;
  readonly move: MoveClassification;
  readonly primaryEventId: string | null;
  readonly supportingEventIds: readonly string[];
  readonly afterMoveEventIds: readonly string[];
  readonly reasons: readonly string[];
  readonly statement: string;
  readonly causality: "NOT_ESTABLISHED";
  readonly directionalImpact: "NOT_INFERRED";
}

const MARKET_WIDE_CATEGORIES: ReadonlySet<string> = new Set(["MACRO", "REGULATORY", "GEOPOLITICAL", "NATURAL_HAZARD", "INSTITUTIONAL_FLOW"]);
const EXCHANGE_CATEGORIES: ReadonlySet<string> = new Set(["OUTAGE", "CEX_RESTRICTION", "CEX_LISTING", "CEX_DELISTING"]);
const CONFIRMED_EVENT_STATUSES: ReadonlySet<string> = new Set(["CORROBORATED", "ESCALATED", "UPDATED", "RESOLVED", "SCHEDULED"]);
const PRE_MOVE_TIERS: ReadonlySet<string> = new Set(["POTENTIAL_CATALYST", "PRE_MOVE_RELATED_CONTEXT"]);

function scopeConsistent(scope: MoveScope, category: string): boolean {
  if (scope === "MARKET_WIDE") return MARKET_WIDE_CATEGORIES.has(category);
  if (scope === "EXCHANGE_SPECIFIC") return EXCHANGE_CATEGORIES.has(category);
  return true;
}

export function explainSurge(i: { readonly investigated: boolean; readonly events: readonly AttributedEvent[]; readonly move: MoveClassification }): SurgeExplanation {
  const base = { version: MARKET_CONTEXT_VERSION, move: i.move, causality: "NOT_ESTABLISHED" as const, directionalImpact: "NOT_INFERRED" as const };
  if (!i.investigated) {
    return { ...base, status: "NOT_INVESTIGATED", primaryEventId: null, supportingEventIds: [], afterMoveEventIds: [], reasons: ["no_investigation"],
      statement: "This surge has not been checked against fundamental events." };
  }
  const pre = i.events.filter(e => PRE_MOVE_TIERS.has(e.tier));
  const after = i.events.filter(e => e.tier === "PUBLISHED_AFTER_MOVE_CONTEXT").map(e => e.eventId);
  const reasons: string[] = [];
  if (after.length > 0) reasons.push("events_published_after_move_are_not_explanations:" + after.length);
  if (pre.length === 0) {
    return { ...base, status: "NO_DRIVER_ESTABLISHED", primaryEventId: null, supportingEventIds: [], afterMoveEventIds: after,
      reasons: [...reasons, "no_event_known_before_move"],
      statement: i.move.scope === "MARKET_WIDE"
        ? "No fundamental driver established. Many markets moved together in this window."
        : "No fundamental driver established for this surge." };
  }
  const strong = pre.filter(e => e.tier === "POTENTIAL_CATALYST" && e.relationship === "DIRECT" && CONFIRMED_EVENT_STATUSES.has(e.status)
    && (e.sourceConfidence === "PRIMARY_CONFIRMED" || e.sourceConfidence === "INDEPENDENTLY_CORROBORATED"));
  const consistent = strong.filter(e => scopeConsistent(i.move.scope, e.category));
  if (consistent.length > 0) {
    const p = consistent[0]!;
    return { ...base, status: "EVENT_CONTEXT_CONFIRMED", primaryEventId: p.eventId, supportingEventIds: pre.filter(e => e !== p).map(e => e.eventId),
      afterMoveEventIds: after, reasons: [...reasons, "verified_direct_event_known_before_move", "scope_consistent:" + i.move.scope],
      statement: "A verified event linked to this asset was public before the move. It is context; it is not shown to have caused the move." };
  }
  if (strong.length > 0) reasons.push("verified_event_inconsistent_with_move_scope:" + i.move.scope);
  else reasons.push("pre_move_context_not_verified_or_not_direct");
  const p = (strong[0] ?? pre[0])!;
  return { ...base, status: "POSSIBLE_EXPLANATION", primaryEventId: p.eventId, supportingEventIds: pre.filter(e => e !== p).map(e => e.eventId),
    afterMoveEventIds: after, reasons,
    statement: "A related event was known before the move, but the evidence does not establish it as the driver." };
}

/** News without a measured market reaction is not a confirmed catalyst. */
export type EventMarketReaction = "REACTION_ASSOCIATED" | "NO_REACTION_OBSERVED" | "REACTION_INCONCLUSIVE" | "REACTION_NOT_MEASURED";
export function eventMarketReaction(a: EventStudyControlAssessment | null): EventMarketReaction {
  if (a === null || a.label === "NOT_MEASURED") return "REACTION_NOT_MEASURED";
  if (a.label === "ASSOCIATION_OBSERVED") return "REACTION_ASSOCIATED";
  if (a.label === "NO_DISTINGUISHABLE_RESPONSE") return "NO_REACTION_OBSERVED";
  return "REACTION_INCONCLUSIVE";
}

/** One short line suitable for a notification; never directional, never causal. */
export function explanationLine(e: SurgeExplanation): string {
  switch (e.status) {
    case "EVENT_CONTEXT_CONFIRMED": return "Context: a verified event was public before this move (not shown to be the cause).";
    case "POSSIBLE_EXPLANATION": return "Context: a related event was known before this move; no driver established.";
    case "NO_DRIVER_ESTABLISHED": return e.move.scope === "MARKET_WIDE" ? "No driver established; many markets moved together." : "No driver established.";
    case "NOT_INVESTIGATED": return "Not checked against fundamental events.";
  }
}
