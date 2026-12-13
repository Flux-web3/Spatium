import {
  FUNDAMENTAL_EVENT_CATEGORIES, FundamentalsError, OBSERVATION_DATA_CLASSES, SHA256, SOURCE_ID,
  boundedText, httpsUrl, oneOf, optionalInstant, optionalText, parseInstant,
  type FundamentalEventCategory, type ObservationDataClass, type SourceClass,
} from "./common.js";
import { assertRights, rightsRefusal, type SourceRightsPolicy } from "./rights.js";

/** One normalized provider record. No raw body, HTML, image or arbitrary payload is ever retained. */
export interface SourceObservationInput {
  readonly sourceId: string;
  readonly sourceEventId: string;
  readonly canonicalUrl?: string | null;
  readonly publisher?: string | null;
  readonly headline?: string | null;
  readonly excerpt?: string | null;
  readonly contentSha256: string;
  readonly language?: string | null;
  readonly observedCategory: FundamentalEventCategory;
  readonly publishedAt?: string | null;
  readonly eventOccurredAt?: string | null;
  readonly sourceUpdatedAt?: string | null;
  readonly firstSeenAt: string;
  readonly dataClass: ObservationDataClass;
}

export interface ValidatedSourceObservation {
  readonly sourceId: string;
  readonly sourceEventId: string;
  readonly canonicalUrl: string | null;
  readonly publisher: string | null;
  readonly headline: string | null;
  readonly excerpt: string | null;
  readonly contentSha256: string;
  readonly language: string | null;
  readonly observedCategory: FundamentalEventCategory;
  readonly publishedAt: string | null;
  readonly eventOccurredAt: string | null;
  readonly sourceUpdatedAt: string | null;
  readonly firstSeenAt: string;
  readonly ingestedAt: string;
  readonly dataClass: ObservationDataClass;
  readonly rightsVersion: number;
}

const LICENSED_CLASSES: ReadonlySet<string> = new Set(["OFFICIAL_PRIMARY", "LICENSED_NEWS", "AGGREGATOR", "ONCHAIN_PROVIDER", "MACRO_OFFICIAL", "HAZARD_OFFICIAL"]);
const PUBLIC_CLASSES: ReadonlySet<string> = new Set(["MACRO_OFFICIAL", "HAZARD_OFFICIAL", "OFFICIAL_PRIMARY"]);

/** Synthetic data comes only from fixture sources, and fixture sources produce only synthetic data. */
export function dataClassCompatible(sourceClass: SourceClass, dataClass: ObservationDataClass): boolean {
  switch (dataClass) {
    case "SYNTHETIC": return sourceClass === "SYNTHETIC_FIXTURE";
    case "LICENSED_EXTERNAL": return LICENSED_CLASSES.has(sourceClass);
    case "PUBLIC_EXTERNAL": return PUBLIC_CLASSES.has(sourceClass);
    case "REPLAY": return sourceClass !== "USER_SUBMITTED";
    case "USER_SUBMITTED": return sourceClass === "USER_SUBMITTED";
  }
}

const iso = (t: number | null): string | null => t === null ? null : new Date(t).toISOString();

/**
 * Validate an observation against the source's current rights at ingestion time. Refuses (throws) on any
 * rights, data-class, field or timestamp-order violation. Optional text the grant does not permit is
 * refused rather than silently dropped, so adapters must strip it explicitly (see stripUnlicensedText).
 */
export function validateSourceObservation(
  raw: SourceObservationInput, policy: SourceRightsPolicy | null, source: { readonly sourceClass: SourceClass; readonly enabled: boolean }, ingestedAt: Date,
): ValidatedSourceObservation {
  const p = assertRights(policy, ingestedAt, "INGEST", source.enabled);
  assertRights(p, ingestedAt, "HISTORY", source.enabled);
  if (!SOURCE_ID.test(raw.sourceId) || raw.sourceId !== p.sourceId) throw new FundamentalsError("SOURCE_ID_MISMATCH", "Observation and rights source IDs differ.");
  const dataClass = oneOf(OBSERVATION_DATA_CLASSES, raw.dataClass, "dataClass");
  if (dataClass === "REPLAY") assertRights(p, ingestedAt, "REPLAY", source.enabled);
  if (!dataClassCompatible(source.sourceClass, dataClass)) throw new FundamentalsError("SOURCE_DATA_CLASS_MISMATCH", dataClass + " is not compatible with " + source.sourceClass + ".");
  if (!SHA256.test(raw.contentSha256)) throw new FundamentalsError("INVALID_FIELD", "contentSha256 must be lowercase hex SHA-256.");
  const headline = optionalText(raw.headline, "headline", 500);
  const excerpt = optionalText(raw.excerpt, "excerpt", 4000);
  if (headline !== null && !p.canStoreHeadline) throw new FundamentalsError("SOURCE_HEADLINE_BLOCKED", "Headline storage is not permitted.");
  if (excerpt !== null && (!p.canStoreExcerpt || excerpt.length > p.maxExcerptChars)) throw new FundamentalsError("SOURCE_EXCERPT_BLOCKED", "Excerpt storage or its length is not permitted.");
  const language = raw.language ?? null;
  if (language !== null && !/^[a-z]{2,3}(?:-[A-Z]{2})?$/u.test(language)) throw new FundamentalsError("INVALID_FIELD", "language must be a BCP-47 primary tag.");
  const firstSeen = parseInstant(raw.firstSeenAt, "firstSeenAt");
  const published = optionalInstant(raw.publishedAt, "publishedAt");
  const updated = optionalInstant(raw.sourceUpdatedAt, "sourceUpdatedAt");
  const occurred = optionalInstant(raw.eventOccurredAt, "eventOccurredAt");
  const ingested = ingestedAt.getTime();
  if (firstSeen > ingested) throw new FundamentalsError("INVALID_TIMESTAMP_ORDER", "firstSeenAt must not follow ingestedAt.");
  if (published !== null && published > firstSeen) throw new FundamentalsError("INVALID_TIMESTAMP_ORDER", "publishedAt must not follow firstSeenAt.");
  if (updated !== null && updated > ingested) throw new FundamentalsError("INVALID_TIMESTAMP_ORDER", "sourceUpdatedAt must not follow ingestedAt.");
  return {
    sourceId: raw.sourceId,
    sourceEventId: boundedText(raw.sourceEventId, "sourceEventId", 1, 240),
    canonicalUrl: httpsUrl(raw.canonicalUrl, "canonicalUrl"),
    publisher: optionalText(raw.publisher, "publisher", 160),
    headline, excerpt,
    contentSha256: raw.contentSha256,
    language,
    observedCategory: oneOf(FUNDAMENTAL_EVENT_CATEGORIES, raw.observedCategory, "observedCategory"),
    publishedAt: iso(published), eventOccurredAt: iso(occurred), sourceUpdatedAt: iso(updated),
    firstSeenAt: new Date(firstSeen).toISOString(), ingestedAt: new Date(ingested).toISOString(),
    dataClass, rightsVersion: p.version,
  };
}

/** Remove text the grant does not let us store, before validation (never stores more than permitted). */
export function stripUnlicensedText(raw: SourceObservationInput, policy: SourceRightsPolicy | null, at: Date, enabled: boolean): SourceObservationInput {
  const headlineOk = rightsRefusal(policy, at, "STORE_HEADLINE", enabled) === null;
  const excerptOk = rightsRefusal(policy, at, "STORE_EXCERPT", enabled) === null && policy !== null;
  const excerpt = excerptOk && raw.excerpt != null ? raw.excerpt.trim().slice(0, policy!.maxExcerptChars) : null;
  return { ...raw, headline: headlineOk ? raw.headline ?? null : null, excerpt: excerpt === "" ? null : excerpt };
}
