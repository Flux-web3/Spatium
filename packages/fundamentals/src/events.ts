import {
  ASSET_ID, EVENT_LIFECYCLE_STATES, FUNDAMENTAL_EVENT_CATEGORIES, FundamentalsError, PRIMARY_SOURCE_CLASSES,
  SOURCE_LINEAGE_TYPES, boundedText, oneOf, optionalInstant, optionalText, sha256Hex, stableJson,
  type EventLifecycleState, type FundamentalEventCategory, type SourceConfidence, type SourceLineageType,
} from "./common.js";

export const EVENT_KEY_VERSION = "event-key-v1";

/**
 * Canonical event identity: NFKC-lower-cased alphanumeric title + category + event day + sorted verified
 * asset ids. Returns null when there is neither a date nor an asset (too weak to merge on).
 */
export function canonicalEventFingerprint(input: {
  readonly category: string; readonly title: string; readonly eventOccurredAt?: string | null; readonly assetIds: readonly string[];
}): string | null {
  const title = input.title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (title === "" || ((input.eventOccurredAt ?? null) === null && input.assetIds.length === 0)) return null;
  const occurred = optionalInstant(input.eventOccurredAt, "eventOccurredAt");
  const eventDay = occurred === null ? null : new Date(occurred).toISOString().slice(0, 10);
  const assetIds = [...new Set(input.assetIds)].sort();
  return sha256Hex(stableJson({ version: EVENT_KEY_VERSION, category: input.category, title, eventDay, assetIds }));
}

export interface LineageSource {
  readonly observationId: string;
  readonly sourceId: string;
  readonly sourceClass: string;
}
export interface LineageItem {
  readonly observationId: string;
  readonly lineageType: SourceLineageType;
}

/**
 * Confidence from lineage. Syndicated copies never count as independent; only ORIGINATES and
 * INDEPENDENT_CORROBORATION from distinct sources do. An official primary ORIGINATES is primary confirmation.
 */
export function confidenceFromLineage(sources: readonly LineageSource[], lineage: readonly LineageItem[]): SourceConfidence {
  const byObservation = new Map(sources.map(s => [s.observationId, s]));
  const independent = new Set<string>();
  let primary = false;
  for (const item of lineage) {
    const source = byObservation.get(item.observationId);
    if (source === undefined) throw new FundamentalsError("SOURCE_OBSERVATION_MISSING", "Source observation is not available.");
    if (item.lineageType === "ORIGINATES" || item.lineageType === "INDEPENDENT_CORROBORATION") independent.add(source.sourceId);
    if (item.lineageType === "ORIGINATES" && PRIMARY_SOURCE_CLASSES.has(source.sourceClass)) primary = true;
  }
  if (primary) return "PRIMARY_CONFIRMED";
  if (independent.size >= 2) return "INDEPENDENTLY_CORROBORATED";
  if (independent.size === 1) return "SINGLE_SOURCE";
  return "UNVERIFIED";
}

export interface EventFact {
  readonly factType: string;
  readonly subject: string;
  readonly valueText: string;
  readonly observationId: string;
}

export interface CanonicalEventInput {
  readonly category: FundamentalEventCategory;
  readonly status: EventLifecycleState;
  readonly severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" | "UNKNOWN";
  readonly title: string;
  readonly summary?: string | null;
  readonly eventOccurredAt?: string | null;
  readonly timePrecision: "EXACT" | "DATE" | "ESTIMATED" | "UNKNOWN";
  readonly facts: readonly EventFact[];
  readonly geographies: readonly string[];
  readonly sourceObservations: readonly LineageItem[];
  readonly assetIdsForFingerprint: readonly string[];
}

export interface PreparedEventVersion {
  readonly canonicalKey: string;
  readonly sourceConfidence: SourceConfidence;
  readonly contentSha256: string;
  readonly content: {
    readonly category: FundamentalEventCategory; readonly status: EventLifecycleState; readonly severity: CanonicalEventInput["severity"];
    readonly sourceConfidence: SourceConfidence; readonly title: string; readonly summary: string | null;
    readonly eventOccurredAt: string | null; readonly timePrecision: CanonicalEventInput["timePrecision"];
    readonly facts: readonly EventFact[]; readonly geographies: readonly string[];
  };
}

/**
 * Pure preparation of an event version: validates fields, computes identity, confidence and the content
 * hash that makes re-recording identical content idempotent. CORROBORATED requires independent or primary
 * sources; every fact must cite an observation linked to this event.
 */
export function prepareEventVersion(input: CanonicalEventInput, sources: readonly LineageSource[]): PreparedEventVersion {
  const category = oneOf(FUNDAMENTAL_EVENT_CATEGORIES, input.category, "category");
  const status = oneOf(EVENT_LIFECYCLE_STATES, input.status, "status");
  const severity = oneOf(["LOW", "MEDIUM", "HIGH", "CRITICAL", "UNKNOWN"] as const, input.severity, "severity");
  const timePrecision = oneOf(["EXACT", "DATE", "ESTIMATED", "UNKNOWN"] as const, input.timePrecision, "timePrecision");
  const title = boundedText(input.title, "title", 1, 500);
  const summary = optionalText(input.summary, "summary", 4000);
  if (input.sourceObservations.length < 1 || input.sourceObservations.length > 100) throw new FundamentalsError("INVALID_LINEAGE", "An event needs 1–100 source observations.");
  for (const item of input.sourceObservations) oneOf(SOURCE_LINEAGE_TYPES, item.lineageType, "lineageType");
  const ids = input.sourceObservations.map(s => s.observationId);
  if (new Set(ids).size !== ids.length) throw new FundamentalsError("DUPLICATE_EVENT_OBSERVATION", "Each source observation can be linked only once per event version.");
  if (input.facts.some(f => !ids.includes(f.observationId))) throw new FundamentalsError("FACT_WITHOUT_SOURCE", "Every fact must cite an observation linked to this event.");
  for (const a of input.assetIdsForFingerprint) if (!ASSET_ID.test(a)) throw new FundamentalsError("INVALID_FIELD", "Invalid asset id " + a + ".");
  const occurredAt = optionalInstant(input.eventOccurredAt, "eventOccurredAt");
  const eventOccurredAt = occurredAt === null ? null : new Date(occurredAt).toISOString();
  const canonicalKey = canonicalEventFingerprint({ category, title, eventOccurredAt, assetIds: input.assetIdsForFingerprint });
  if (canonicalKey === null) throw new FundamentalsError("INSUFFICIENT_CANONICAL_IDENTITY", "A canonical event needs an event date or a verified asset.");
  const sourceConfidence = confidenceFromLineage(sources, input.sourceObservations);
  if (status === "CORROBORATED" && sourceConfidence !== "INDEPENDENTLY_CORROBORATED" && sourceConfidence !== "PRIMARY_CONFIRMED") {
    throw new FundamentalsError("CORROBORATION_NOT_INDEPENDENT", "A corroborated event requires independent sources or an official primary origin.");
  }
  const content = { category, status, severity, sourceConfidence, title, summary, eventOccurredAt, timePrecision, facts: input.facts, geographies: input.geographies };
  return { canonicalKey, sourceConfidence, contentSha256: sha256Hex(stableJson(content)), content };
}

export function eventAssetLinkFingerprint(input: {
  readonly eventId: string; readonly eventVersion: number; readonly assetId: string; readonly relationship: string;
  readonly mechanism: string; readonly confidence: string; readonly evidenceObservationIds: readonly string[];
}): string {
  return sha256Hex(stableJson({ version: "event-asset-link-v1", ...input, mechanism: input.mechanism.trim(), evidenceObservationIds: [...new Set(input.evidenceObservationIds)].sort() }));
}
