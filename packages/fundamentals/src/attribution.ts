import { FundamentalsError, PRIMARY_SOURCE_CLASSES, parseInstant, sha256Hex, stableJson } from "./common.js";

/**
 * Retrospective, point-in-time fundamental context for a scanner surge.
 * Provenance: adapted from Synodos PR #10 fundamentalAttribution.ts + vieSurgeAttribution.ts.
 * SPATIUM changes: (1) strict as-of filtering of versions, links and evidence (the source query used the
 * latest event version regardless of as-of); (2) surge input comes from vie.volume_surge_events;
 * (3) a newer retraction/supersession recorded by as-of always dominates.
 *
 * A matching event is not proof of causality: causality is always NOT_ESTABLISHED and directional impact
 * NOT_INFERRED. Nothing here is a signal, a forecast or a recommendation.
 */
export const SURGE_ATTRIBUTION_METHODOLOGY = "cfie-surge-context-v1" as const;

export type AttributionTiming = "SCANNER_KNOWN_BEFORE_MOVE" | "PUBLISHED_PRE_MOVE_NOT_READY" | "PUBLISHED_AFTER_MOVE" | "UNKNOWN";
export type AttributionTier =
  | "POTENTIAL_CATALYST" | "PRE_MOVE_RELATED_CONTEXT" | "PUBLISHED_PRE_MOVE_NOT_READY"
  | "PUBLISHED_AFTER_MOVE_CONTEXT" | "TIMING_UNKNOWN" | "RETRACTED_OR_SUPERSEDED";
export type SurgeContextStatus = "POTENTIAL_CATALYST_CANDIDATE" | "RELATED_CONTEXT_ONLY" | "NO_MATCHING_EVENT_CONTEXT";

export interface EvidenceTimestamps {
  readonly publishedAt: string | null;
  readonly firstSeenAt: string;
  readonly ingestedAt: string;
  readonly sourceUpdatedAt: string | null;
  readonly eventVersionRecordedAt: string;
  readonly assetLinkRecordedAt: string;
}

/**
 * Being published before a move is not enough to say the scanner knew: the evidence must also have been
 * first seen, ingested, normalised into the event version and linked to the verified asset before the move.
 */
export function classifyAttributionTiming(e: EvidenceTimestamps, moveStartedAt: string): AttributionTiming {
  const move = parseInstant(moveStartedAt, "moveStartedAt");
  if (e.publishedAt === null) return "UNKNOWN";
  if (parseInstant(e.publishedAt, "publishedAt") > move) return "PUBLISHED_AFTER_MOVE";
  const available = [
    parseInstant(e.firstSeenAt, "firstSeenAt"), parseInstant(e.ingestedAt, "ingestedAt"),
    e.sourceUpdatedAt === null ? Number.NEGATIVE_INFINITY : parseInstant(e.sourceUpdatedAt, "sourceUpdatedAt"),
    parseInstant(e.eventVersionRecordedAt, "eventVersionRecordedAt"), parseInstant(e.assetLinkRecordedAt, "assetLinkRecordedAt"),
  ];
  return available.every(t => t <= move) ? "SCANNER_KNOWN_BEFORE_MOVE" : "PUBLISHED_PRE_MOVE_NOT_READY";
}

export interface ContextEvidence {
  readonly observationId: string;
  readonly sourceId: string;
  readonly sourceClass: string;
  readonly lineageType: string;
  readonly rightsVersion: number;
  readonly publishedAt: string | null;
  readonly firstSeenAt: string;
  readonly ingestedAt: string;
  readonly sourceUpdatedAt: string | null;
  readonly recordedAt: string;
}
export interface ContextLink {
  readonly linkId: string;
  readonly relationship: "DIRECT" | "INDIRECT" | "SPECULATIVE";
  readonly confidence: "HIGH" | "MEDIUM" | "LOW";
  readonly recordedAt: string;
  readonly evidence: readonly ContextEvidence[];
}
export interface ContextEventVersion {
  readonly eventId: string;
  readonly version: number;
  readonly category: string;
  readonly status: string;
  readonly sourceConfidence: string;
  readonly eventOccurredAt: string | null;
  readonly recordedAt: string;
  /** Links from this exact version to the investigated asset (empty when this version is unlinked). */
  readonly links: readonly ContextLink[];
  /** Every source behind this version (lineage), for rights checks. */
  readonly sourceIds: readonly string[];
}

export function hasPreMoveConfidenceEvidence(sourceConfidence: string, evidence: ReadonlyArray<{ sourceId: string; sourceClass: string; lineageType: string; timing: AttributionTiming }>): boolean {
  const known = evidence.filter(i => i.timing === "SCANNER_KNOWN_BEFORE_MOVE");
  if (sourceConfidence === "PRIMARY_CONFIRMED") return known.some(i => PRIMARY_SOURCE_CLASSES.has(i.sourceClass) && i.lineageType === "ORIGINATES");
  if (sourceConfidence === "INDEPENDENTLY_CORROBORATED") {
    return new Set(known.filter(i => i.lineageType === "ORIGINATES" || i.lineageType === "INDEPENDENT_CORROBORATION").map(i => i.sourceId)).size >= 2;
  }
  return false;
}

function aggregateTiming(timings: readonly AttributionTiming[]): AttributionTiming {
  for (const t of ["SCANNER_KNOWN_BEFORE_MOVE", "PUBLISHED_PRE_MOVE_NOT_READY", "PUBLISHED_AFTER_MOVE"] as const) if (timings.includes(t)) return t;
  return "UNKNOWN";
}

const TIER_ORDER: Record<AttributionTier, number> = {
  POTENTIAL_CATALYST: 0, PRE_MOVE_RELATED_CONTEXT: 1, PUBLISHED_PRE_MOVE_NOT_READY: 2,
  PUBLISHED_AFTER_MOVE_CONTEXT: 3, TIMING_UNKNOWN: 4, RETRACTED_OR_SUPERSEDED: 5,
};

export function classifyTier(i: {
  readonly eventStatus: string; readonly sourceConfidence: string; readonly relationship: string; readonly linkConfidence: string;
  readonly timing: AttributionTiming; readonly confidenceEvidenceReady: boolean;
}): AttributionTier {
  if (i.eventStatus === "RETRACTED" || i.eventStatus === "SUPERSEDED") return "RETRACTED_OR_SUPERSEDED";
  if (i.timing === "PUBLISHED_PRE_MOVE_NOT_READY") return "PUBLISHED_PRE_MOVE_NOT_READY";
  if (i.timing === "PUBLISHED_AFTER_MOVE") return "PUBLISHED_AFTER_MOVE_CONTEXT";
  if (i.timing === "UNKNOWN") return "TIMING_UNKNOWN";
  const strong = i.eventStatus !== "REPORTED_UNCONFIRMED" && i.relationship === "DIRECT" && i.linkConfidence === "HIGH"
    && (i.sourceConfidence === "PRIMARY_CONFIRMED" || i.sourceConfidence === "INDEPENDENTLY_CORROBORATED") && i.confidenceEvidenceReady;
  return strong ? "POTENTIAL_CATALYST" : "PRE_MOVE_RELATED_CONTEXT";
}

export interface SurgeAttributionInput {
  readonly surgeEventId: string;
  readonly assetId: string;
  readonly moveStartedAt: string;
  readonly observedAt: string;
  readonly attributionAsOf: string;
  /** How far before the move an event may have occurred/been published and still be context. */
  readonly lookbackMs?: number;
  /** All versions of candidate events for the asset; the function applies as-of filtering itself. */
  readonly versions: readonly ContextEventVersion[];
  /** Current rights decision per source for DERIVE (null = permitted); missing sources are refused. */
  readonly deriveRefusalBySource: Readonly<Record<string, string | null>>;
}

export interface SurgeAttributionItem {
  readonly eventId: string;
  readonly version: number;
  readonly category: string;
  readonly status: string;
  readonly sourceConfidence: string;
  readonly tier: AttributionTier;
  readonly timing: AttributionTiming;
  readonly relationship: "DIRECT" | "INDIRECT" | "SPECULATIVE";
  readonly linkConfidence: "HIGH" | "MEDIUM" | "LOW";
  readonly reasonCodes: readonly string[];
  readonly firstPublishedAt: string | null;
  readonly firstSeenAt: string | null;
  readonly versionRecordedAt: string;
  readonly linkRecordedAt: string;
}

export interface SurgeAttributionResult {
  readonly label: "FUNDAMENTAL / RIGHTS-CHECKED / RETROSPECTIVE-CONTEXT";
  readonly methodologyVersion: typeof SURGE_ATTRIBUTION_METHODOLOGY;
  readonly surgeEventId: string;
  readonly assetId: string;
  readonly moveStartedAt: string;
  readonly observedAt: string;
  readonly attributionAsOf: string;
  readonly causality: "NOT_ESTABLISHED";
  readonly directionalImpact: "NOT_INFERRED";
  readonly status: SurgeContextStatus;
  readonly items: readonly SurgeAttributionItem[];
  readonly excluded: Readonly<Record<string, number>>;
  readonly sourcePolicyVersions: ReadonlyArray<{ readonly sourceId: string; readonly rightsVersion: number }>;
  readonly attributionHash: string;
}

const iso = (t: number): string => new Date(t).toISOString();

export function attributeSurge(input: SurgeAttributionInput): SurgeAttributionResult {
  const move = parseInstant(input.moveStartedAt, "moveStartedAt");
  const observed = parseInstant(input.observedAt, "observedAt");
  const asOf = parseInstant(input.attributionAsOf, "attributionAsOf");
  if (!(observed > move)) throw new FundamentalsError("INVALID_SURGE_WINDOW", "observedAt must follow moveStartedAt.");
  if (asOf < observed) throw new FundamentalsError("INVALID_AS_OF", "attributionAsOf must not precede observedAt.");
  const lookback = input.lookbackMs ?? 72 * 3_600_000;
  if (!Number.isFinite(lookback) || lookback < 0 || lookback > 30 * 86_400_000) throw new FundamentalsError("INVALID_LOOKBACK", "lookbackMs must be 0–30 days.");

  const excluded: Record<string, number> = {};
  const exclude = (code: string): void => { excluded[code] = (excluded[code] ?? 0) + 1; };
  const policy = new Map<string, number>();

  const byEvent = new Map<string, ContextEventVersion[]>();
  for (const v of input.versions) {
    if (parseInstant(v.recordedAt, "recordedAt") > asOf) continue; // not known at as-of: invisible
    byEvent.set(v.eventId, [...(byEvent.get(v.eventId) ?? []), v]);
  }

  const items: SurgeAttributionItem[] = [];
  for (const [, versions] of [...byEvent.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    versions.sort((a, b) => b.version - a.version);
    const newest = versions[0]!;
    const asOfLinks = (v: ContextEventVersion): ContextLink[] => v.links
      .filter(l => parseInstant(l.recordedAt, "linkRecordedAt") <= asOf)
      .map(l => ({ ...l, evidence: l.evidence.filter(e => parseInstant(e.recordedAt, "evidenceRecordedAt") <= asOf) }))
      .filter(l => l.evidence.length > 0);
    const linked = versions.find(v => asOfLinks(v).length > 0);
    if (linked === undefined) { exclude("NOT_LINKED_TO_ASSET_AS_OF"); continue; }
    const refused = linked.sourceIds.map(s => input.deriveRefusalBySource[s] === undefined ? "rights_unknown" : input.deriveRefusalBySource[s]).find(r => r !== null);
    if (refused !== undefined) { exclude("SOURCE_RIGHTS_" + String(refused).toUpperCase().replace(/[^A-Z0-9]+/gu, "_")); continue; }
    const links = asOfLinks(linked);
    const evidence = links.flatMap(l => l.evidence);
    const occurred = linked.eventOccurredAt === null ? null : parseInstant(linked.eventOccurredAt, "eventOccurredAt");
    const published = evidence.map(e => e.publishedAt).filter((p): p is string => p !== null).map(p => parseInstant(p, "publishedAt"));
    const anchor = occurred ?? (published.length > 0 ? Math.min(...published) : Math.min(...evidence.map(e => parseInstant(e.firstSeenAt, "firstSeenAt"))));
    if (anchor < move - lookback || anchor > asOf) { exclude("OUTSIDE_CONTEXT_WINDOW"); continue; }

    const superseded = newest.version !== linked.version && (newest.status === "RETRACTED" || newest.status === "SUPERSEDED");
    const linkRecordedAt = Math.min(...links.map(l => parseInstant(l.recordedAt, "linkRecordedAt")));
    let best: SurgeAttributionItem | null = null;
    for (const link of links) {
      const timed = link.evidence.map(e => ({
        ...e, timing: classifyAttributionTiming({ publishedAt: e.publishedAt, firstSeenAt: e.firstSeenAt, ingestedAt: e.ingestedAt,
          sourceUpdatedAt: e.sourceUpdatedAt, eventVersionRecordedAt: linked.recordedAt, assetLinkRecordedAt: link.recordedAt }, input.moveStartedAt),
      }));
      for (const e of timed) policy.set(e.sourceId, Math.max(policy.get(e.sourceId) ?? 0, e.rightsVersion));
      const timing = aggregateTiming(timed.map(e => e.timing));
      const ready = hasPreMoveConfidenceEvidence(linked.sourceConfidence, timed);
      const status = superseded ? newest.status : linked.status;
      const tier = classifyTier({ eventStatus: status, sourceConfidence: linked.sourceConfidence, relationship: link.relationship, linkConfidence: link.confidence, timing, confidenceEvidenceReady: ready });
      const reasonCodes = [
        "CAUSALITY_NOT_ESTABLISHED", "DIRECTIONAL_IMPACT_NOT_INFERRED", timing, "ASSET_LINK_" + link.relationship,
        "LINK_CONFIDENCE_" + link.confidence, "EVENT_SOURCE_" + linked.sourceConfidence, "EVENT_STATUS_" + status,
        ready ? "QUALIFYING_SOURCE_EVIDENCE_PRE_MOVE" : "NO_QUALIFYING_SOURCE_EVIDENCE_PRE_MOVE",
        ...(newest.version !== linked.version ? ["NEWER_UNLINKED_VERSION_EXISTS"] : []),
      ];
      const firstSeen = Math.min(...link.evidence.map(e => parseInstant(e.firstSeenAt, "firstSeenAt")));
      const pubs = link.evidence.map(e => e.publishedAt).filter((p): p is string => p !== null).map(p => parseInstant(p, "publishedAt"));
      const candidate: SurgeAttributionItem = {
        eventId: linked.eventId, version: linked.version, category: linked.category, status, sourceConfidence: linked.sourceConfidence,
        tier, timing, relationship: link.relationship, linkConfidence: link.confidence, reasonCodes,
        firstPublishedAt: pubs.length > 0 ? iso(Math.min(...pubs)) : null, firstSeenAt: iso(firstSeen),
        versionRecordedAt: iso(parseInstant(linked.recordedAt, "recordedAt")), linkRecordedAt: iso(linkRecordedAt),
      };
      if (best === null || TIER_ORDER[candidate.tier] < TIER_ORDER[best.tier]) best = candidate;
    }
    items.push(best!);
  }
  items.sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || a.eventId.localeCompare(b.eventId));
  const status: SurgeContextStatus = items.some(i => i.tier === "POTENTIAL_CATALYST") ? "POTENTIAL_CATALYST_CANDIDATE"
    : items.length > 0 ? "RELATED_CONTEXT_ONLY" : "NO_MATCHING_EVENT_CONTEXT";
  const body = {
    label: "FUNDAMENTAL / RIGHTS-CHECKED / RETROSPECTIVE-CONTEXT" as const, methodologyVersion: SURGE_ATTRIBUTION_METHODOLOGY,
    surgeEventId: input.surgeEventId, assetId: input.assetId, moveStartedAt: iso(move), observedAt: iso(observed), attributionAsOf: iso(asOf),
    causality: "NOT_ESTABLISHED" as const, directionalImpact: "NOT_INFERRED" as const, status, items,
    excluded: Object.fromEntries(Object.entries(excluded).sort(([a], [b]) => a.localeCompare(b))),
    sourcePolicyVersions: [...policy.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([sourceId, rightsVersion]) => ({ sourceId, rightsVersion })),
  };
  // The hash excludes the as-of instant so re-running with unchanged evidence is idempotent.
  const { attributionAsOf: _ignored, ...hashed } = body;
  return { ...body, attributionHash: sha256Hex(stableJson(hashed)) };
}
