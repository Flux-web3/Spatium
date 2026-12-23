import { FundamentalsError, parseInstant, type EventLifecycleState, type FundamentalEventCategory, type SourceConfidence, type SourceLineageType } from "./common.js";
import { normalizeTitleTokens, titleSimilarity } from "./dedup.js";
import type { EventStudyMetrics, MatchedControlResult } from "./event-study.js";

/**
 * CFIE intelligence layer (Build 17): a finer event taxonomy, verification status, evidence quality,
 * clustering, entity resolution, relevance, point-in-time alignment, event-study controls and the
 * structured analysis. Deterministic and rule-based; every output is research context.
 *
 * Invariants: causality is NOT_ESTABLISHED and direction NOT_INFERRED in every output; nothing here
 * fabricates events, comparables or forecasts (comparables are only those supplied by the caller from
 * stored records); a missing measurement is reported as NOT_MEASURED, never as zero.
 */
export const INTELLIGENCE_VERSION = "cfie-intelligence-v1" as const;

// ---------------------------------------------------------------------------------------------------
// Taxonomy
// ---------------------------------------------------------------------------------------------------

export type RelevanceScope = "ASSET" | "EXCHANGE" | "SECTOR" | "MARKET_WIDE";
/** DIRECT: the event acts on the instrument itself; INDIRECT: through a counterparty/ecosystem;
 * REQUIRES_EVIDENCE: no market connection is assumed unless one is documented for this event. */
export type MarketConnection = "DIRECT" | "INDIRECT" | "REQUIRES_EVIDENCE";

export interface EventTypeDefinition {
  readonly type: string;
  /** Stored category (fi_event_versions.category). Types without a dedicated category map to the closest one or OTHER. */
  readonly category: FundamentalEventCategory;
  readonly family: "EXCHANGE" | "TOKEN" | "PROTOCOL" | "SECURITY" | "CAPITAL" | "POLICY" | "MACRO" | "WORLD" | "OTHER";
  readonly scope: RelevanceScope;
  readonly marketConnection: MarketConnection;
  readonly rule: RegExp;
}

/** Ordered: the first matching rule wins, so specific types precede general ones. */
export const EVENT_TYPES: readonly EventTypeDefinition[] = Object.freeze([
  { type: "CEX_DELISTING", category: "CEX_DELISTING", family: "EXCHANGE", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(delist(s|ed|ing)?|removal of (spot )?trading pairs?|will cease trading)\b/iu },
  { type: "CEX_LISTING", category: "CEX_LISTING", family: "EXCHANGE", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(will list|lists|new listing|listing of|launch(es)? (spot|perpetual|futures|margin) trading|new trading pairs?)\b/iu },
  { type: "EXCHANGE_OUTAGE", category: "OUTAGE", family: "EXCHANGE", scope: "EXCHANGE", marketConnection: "DIRECT", rule: /\b(exchange|trading|matching engine|withdrawals?|deposits?)\b[^.]{0,40}\b(outage|downtime|unavailable|degraded|halted|suspended)\b/iu },
  { type: "EXCHANGE_RESTRICTION", category: "CEX_RESTRICTION", family: "EXCHANGE", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(suspend(s|ed)? (deposits?|withdrawals?)|trading halt|restrict(s|ed|ion)|monitoring tag|seed tag)\b/iu },
  { type: "EXCHANGE_ANNOUNCEMENT", category: "OTHER", family: "EXCHANGE", scope: "EXCHANGE", marketConnection: "INDIRECT", rule: /\b(binance|bybit|coinbase|okx|kraken)\b[^.]{0,40}\b(announces?|announcement|update(s|d)? (its|the) (fee|margin|leverage)|maintenance)\b/iu },
  { type: "SECURITY_EXPLOIT", category: "EXPLOIT", family: "SECURITY", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(exploit(ed)?|hack(ed)?|drain(ed)?|attack(er)?|stolen|breach(ed)?|compromised|private key leak)\b/iu },
  { type: "NETWORK_OUTAGE", category: "OUTAGE", family: "PROTOCOL", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(outage|downtime|network (halt|stall)|chain halt(ed)?|block production (halted|stopped))\b/iu },
  { type: "TOKEN_UNLOCK", category: "TOKEN_UNLOCK", family: "TOKEN", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(token unlock|unlock(s|ing)?|vesting cliff)\b/iu },
  { type: "TOKEN_LAUNCH", category: "TOKEN_LAUNCH", family: "TOKEN", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(token (launch|generation event)|TGE|airdrop)\b/iu },
  { type: "TOKEN_BURN", category: "TOKEN_BURN", family: "TOKEN", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(burn(s|ed|ing)?)\b/iu },
  { type: "TOKEN_BUYBACK", category: "TOKEN_BUYBACK", family: "TOKEN", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(buyback|buy-back|repurchase)\b/iu },
  { type: "PROTOCOL_UPGRADE", category: "PROTOCOL_UPGRADE", family: "PROTOCOL", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(hard ?fork|upgrade|network upgrade|mainnet upgrade)\b/iu },
  { type: "ECOSYSTEM_RELEASE", category: "PROTOCOL_LAUNCH", family: "PROTOCOL", scope: "SECTOR", marketConnection: "INDIRECT", rule: /\b(mainnet (launch|goes live)|testnet|launches|release(s|d)? v?\d|goes live)\b/iu },
  { type: "GOVERNANCE_DECISION", category: "GOVERNANCE", family: "PROTOCOL", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(proposal (passes|passed|approved|executed|rejected)|vote (passes|passed|approved)|governance (approves|approved))\b/iu },
  { type: "GOVERNANCE_PROPOSAL", category: "GOVERNANCE", family: "PROTOCOL", scope: "ASSET", marketConnection: "INDIRECT", rule: /\b(governance|proposal|vote|DAO|snapshot)\b/iu },
  { type: "FUNDING_ROUND", category: "OTHER", family: "CAPITAL", scope: "ASSET", marketConnection: "INDIRECT", rule: /\b(raises?|raised|funding round|seed round|series [a-d]|led by)\b[^.]{0,30}(\$|million|billion|\bm\b)/iu },
  { type: "INSTITUTIONAL_FLOW", category: "INSTITUTIONAL_FLOW", family: "CAPITAL", scope: "ASSET", marketConnection: "DIRECT", rule: /\b(ETF (inflows?|outflows?|flows?|approval)|treasury purchase|institutional)\b/iu },
  { type: "PARTNERSHIP", category: "INTEGRATION", family: "PROTOCOL", scope: "ASSET", marketConnection: "INDIRECT", rule: /\b(partnership|partners with|strategic alliance)\b/iu },
  { type: "INTEGRATION", category: "INTEGRATION", family: "PROTOCOL", scope: "ASSET", marketConnection: "INDIRECT", rule: /\b(integrat(es|ion|ed)|now supports|adds support)\b/iu },
  { type: "REGULATORY_ACTION", category: "REGULATORY", family: "POLICY", scope: "SECTOR", marketConnection: "INDIRECT", rule: /\b(SEC|CFTC|FCA|MiCA|regulator(y|s)?|lawsuit|enforcement|licen[cs]e|ban(s|ned)?|sanction(s|ed)?)\b/u },
  { type: "MACRO_RELEASE", category: "MACRO", family: "MACRO", scope: "MARKET_WIDE", marketConnection: "INDIRECT", rule: /\b(CPI|inflation|FOMC|interest rates?|payrolls|unemployment|federal reserve|rate decision|GDP)\b/iu },
  { type: "NATURAL_DISASTER", category: "NATURAL_HAZARD", family: "WORLD", scope: "MARKET_WIDE", marketConnection: "REQUIRES_EVIDENCE", rule: /\b(earthquake|hurricane|typhoon|flood(s|ing)?|wildfire|tsunami|power grid failure)\b/iu },
  { type: "GEOPOLITICAL", category: "GEOPOLITICAL", family: "WORLD", scope: "MARKET_WIDE", marketConnection: "REQUIRES_EVIDENCE", rule: /\b(war|invasion|military|coup|embargo|missile|conflict escalat\w*)\b/iu },
]);

export interface EventTypeSuggestion {
  readonly type: string;
  readonly category: FundamentalEventCategory;
  readonly family: EventTypeDefinition["family"];
  readonly scope: RelevanceScope;
  readonly marketConnection: MarketConnection;
  readonly requiresReview: true;
}

/** Rule-based type suggestion for a headline a source is licensed to process. Always requires review. */
export function suggestEventType(headline: string): EventTypeSuggestion {
  const text = headline.normalize("NFKC");
  const d = EVENT_TYPES.find(t => t.rule.test(text));
  if (d === undefined) return { type: "OTHER", category: "OTHER", family: "OTHER", scope: "ASSET", marketConnection: "REQUIRES_EVIDENCE", requiresReview: true };
  return { type: d.type, category: d.category, family: d.family, scope: d.scope, marketConnection: d.marketConnection, requiresReview: true };
}

export function eventTypeDefinition(type: string): EventTypeDefinition | null {
  return EVENT_TYPES.find(t => t.type === type) ?? null;
}

// ---------------------------------------------------------------------------------------------------
// Verification status and evidence quality
// ---------------------------------------------------------------------------------------------------

export type VerificationStatus = "CONFIRMED" | "REPORTED" | "RUMOUR" | "UNVERIFIED_CLAIM" | "RETRACTED";

const HEDGES = /\b(rumou?r(ed|s)?|reportedly|allegedly|sources? (say|said|familiar)|unconfirmed|could|may be|is said to|speculat\w+|leak(ed)?)\b/iu;

/**
 * CONFIRMED needs a primary source or independent corroboration and no hedging in the primary claim;
 * hedged language from non-primary sources is a RUMOUR; a single licensed report is REPORTED; user
 * submissions and unverified sources are UNVERIFIED_CLAIM. Retraction overrides everything.
 */
export function deriveVerificationStatus(i: { readonly confidence: SourceConfidence; readonly lifecycle: EventLifecycleState; readonly headline: string }): VerificationStatus {
  if (i.lifecycle === "RETRACTED") return "RETRACTED";
  const hedged = HEDGES.test(i.headline.normalize("NFKC"));
  if (i.confidence === "PRIMARY_CONFIRMED") return "CONFIRMED";
  if (i.confidence === "INDEPENDENTLY_CORROBORATED") return hedged ? "REPORTED" : "CONFIRMED";
  if (hedged) return "RUMOUR";
  if (i.confidence === "SINGLE_SOURCE") return "REPORTED";
  return "UNVERIFIED_CLAIM";
}

export type EvidenceGrade = "A" | "B" | "C" | "D";
export type TimestampPrecision = "EXACT" | "MINUTE" | "HOUR" | "DAY" | "UNKNOWN";

export interface SourceEvidenceInput {
  readonly sourceId: string;
  readonly sourceClass: string;
  readonly lineageType: SourceLineageType;
  readonly publishedAt: string | null;
  readonly firstSeenAt: string;
  readonly timestampPrecision: TimestampPrecision;
  readonly url: string | null;
}
export interface SourceEvidenceAssessment extends SourceEvidenceInput {
  readonly grade: EvidenceGrade;
  readonly countsAsIndependent: boolean;
  readonly reasons: readonly string[];
}

const CLASS_POINTS: Readonly<Record<string, number>> = { OFFICIAL_PRIMARY: 3, MACRO_OFFICIAL: 3, HAZARD_OFFICIAL: 3, LICENSED_NEWS: 2, ONCHAIN_PROVIDER: 2, AGGREGATOR: 1, USER_SUBMITTED: 0, SYNTHETIC_FIXTURE: 0 };

export function assessSourceEvidence(e: SourceEvidenceInput): SourceEvidenceAssessment {
  const reasons: string[] = [];
  let points = CLASS_POINTS[e.sourceClass] ?? 0;
  reasons.push("class:" + e.sourceClass);
  if (e.lineageType === "SYNDICATED_COPY") { points -= 1; reasons.push("syndicated_copy"); }
  if (e.lineageType === "RETRACTS" || e.lineageType === "CORRECTS") reasons.push("lineage:" + e.lineageType.toLowerCase());
  if (e.timestampPrecision === "EXACT" || e.timestampPrecision === "MINUTE") points += 1;
  else if (e.timestampPrecision === "DAY" || e.timestampPrecision === "UNKNOWN") { points -= 1; reasons.push("coarse_timestamp"); }
  if (e.publishedAt === null) { points -= 1; reasons.push("no_publication_time"); }
  if (e.url === null) reasons.push("no_link");
  const grade: EvidenceGrade = points >= 4 ? "A" : points >= 3 ? "B" : points >= 1 ? "C" : "D";
  const countsAsIndependent = e.lineageType === "ORIGINATES" || e.lineageType === "INDEPENDENT_CORROBORATION";
  if (e.sourceClass === "SYNTHETIC_FIXTURE") reasons.push("synthetic_not_market_evidence");
  return { ...e, grade, countsAsIndependent: countsAsIndependent && e.sourceClass !== "SYNTHETIC_FIXTURE", reasons };
}

// ---------------------------------------------------------------------------------------------------
// Entity resolution
// ---------------------------------------------------------------------------------------------------

export type EntityKind = "TOKEN" | "EXCHANGE" | "PROTOCOL" | "ORGANISATION";
export interface EntityAlias {
  readonly entityId: string;
  readonly kind: EntityKind;
  readonly alias: string;
  /** TICKER aliases match only as $TICKER or (TICKER), never as a bare word. */
  readonly aliasType: "NAME" | "TICKER";
  readonly verified: boolean;
  readonly validFrom: string | null;
  readonly validTo: string | null;
}
export interface EntityMention {
  readonly surface: string;
  readonly kind: EntityKind | null;
  readonly status: "RESOLVED" | "AMBIGUOUS" | "UNRESOLVED";
  readonly entityIds: readonly string[];
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Finds alias mentions in text. Name aliases match on word boundaries (case-insensitive); ticker aliases
 * only in explicit ticker form. Two verified entities sharing a surface form are AMBIGUOUS and never
 * resolved automatically; unverified entities never resolve.
 */
export function resolveEntities(text: string, at: string, aliases: readonly EntityAlias[]): EntityMention[] {
  const t = parseInstant(at, "at");
  const norm = text.normalize("NFKC");
  const live = aliases.filter(a => (a.validFrom === null || parseInstant(a.validFrom, "validFrom") <= t) && (a.validTo === null || t < parseInstant(a.validTo, "validTo")));
  const bySurface = new Map<string, EntityAlias[]>();
  for (const a of live) {
    const re = a.aliasType === "TICKER"
      ? new RegExp("(?:\\$" + escapeRe(a.alias) + "\\b|\\(" + escapeRe(a.alias) + "\\))", "u")
      : new RegExp("(?<![\\p{L}\\p{N}])" + escapeRe(a.alias) + "(?![\\p{L}\\p{N}])", "iu");
    if (!re.test(norm)) continue;
    const key = a.alias.toUpperCase();
    bySurface.set(key, [...(bySurface.get(key) ?? []), a]);
  }
  const out: EntityMention[] = [];
  for (const [surface, list] of [...bySurface].sort(([x], [y]) => x.localeCompare(y))) {
    const verified = [...new Set(list.filter(a => a.verified).map(a => a.entityId))].sort();
    const kinds = [...new Set(list.map(a => a.kind))];
    const kind = kinds.length === 1 ? kinds[0]! : null;
    if (verified.length === 1) out.push({ surface, kind, status: "RESOLVED", entityIds: verified });
    else if (verified.length > 1) out.push({ surface, kind, status: "AMBIGUOUS", entityIds: verified });
    else out.push({ surface, kind, status: "UNRESOLVED", entityIds: [] });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Clustering (same real-world event reported by several observations)
// ---------------------------------------------------------------------------------------------------

export interface ClusterItem {
  readonly id: string;
  readonly sourceId: string;
  readonly headline: string;
  readonly type: string;
  readonly entityIds: readonly string[];
  readonly firstSeenAt: string;
  readonly contentSha256: string;
  readonly lineageType: SourceLineageType;
}
export interface EventCluster {
  readonly clusterId: string;
  readonly memberIds: readonly string[];
  readonly representativeId: string;
  readonly entityIds: readonly string[];
  readonly firstSeenAt: string;
  readonly distinctSources: number;
  /** Sources that originate or independently corroborate; syndicated copies never count. */
  readonly independentSources: number;
}

/**
 * Union-find over pairs within `windowMs` that share an entity and either the same content hash, or the
 * same event family and similar titles. Shared entities are required so two unrelated exploits on the
 * same day are not merged. The earliest observation represents the cluster.
 */
export function clusterEvents(items: readonly ClusterItem[], windowMs = 12 * 3_600_000, similarity = 0.45): EventCluster[] {
  const sorted = [...items].sort((a, b) => parseInstant(a.firstSeenAt, "firstSeenAt") - parseInstant(b.firstSeenAt, "firstSeenAt") || a.id.localeCompare(b.id));
  const parent = sorted.map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; } return i; };
  const family = (type: string): string => eventTypeDefinition(type)?.family ?? type;
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!;
    const ta = parseInstant(a.firstSeenAt, "firstSeenAt");
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]!;
      if (parseInstant(b.firstSeenAt, "firstSeenAt") - ta > windowMs) break;
      const shared = a.entityIds.some(e => b.entityIds.includes(e));
      if (!shared) continue;
      const same = a.contentSha256 === b.contentSha256
        || (family(a.type) === family(b.type) && titleSimilarity(a.headline, b.headline) >= similarity)
        || (a.type === b.type && a.type !== "OTHER");
      if (same) parent[find(j)] = find(i);
    }
  }
  const groups = new Map<number, ClusterItem[]>();
  sorted.forEach((it, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), it]));
  return [...groups.values()].map(members => {
    const rep = members[0]!;
    const indep = new Set(members.filter(m => m.lineageType === "ORIGINATES" || m.lineageType === "INDEPENDENT_CORROBORATION").map(m => m.sourceId));
    return {
      clusterId: "cl:" + rep.id,
      memberIds: members.map(m => m.id),
      representativeId: rep.id,
      entityIds: [...new Set(members.flatMap(m => m.entityIds))].sort(),
      firstSeenAt: rep.firstSeenAt,
      distinctSources: new Set(members.map(m => m.sourceId)).size,
      independentSources: indep.size
    };
  });
}

/** Token overlap helper kept public for diagnostics. */
export const headlineTokens = normalizeTitleTokens;

// ---------------------------------------------------------------------------------------------------
// Relevance
// ---------------------------------------------------------------------------------------------------

export interface RelevanceInput {
  readonly eventType: string;
  /** How the asset was linked: named directly, a verified ticker, through an exchange/protocol, or only sector-wide. */
  readonly linkage: "DIRECT_NAME" | "VERIFIED_TICKER" | "VIA_EXCHANGE" | "VIA_PROTOCOL" | "SECTOR_ONLY";
  readonly verification: VerificationStatus;
  /** Required for REQUIRES_EVIDENCE types (disasters, geopolitics): a documented market connection. */
  readonly documentedMarketConnection: string | null;
  /** For exchange-scoped events: whether the asset trades on that exchange. */
  readonly tradesOnAffectedExchange: boolean | null;
}
export interface RelevanceAssessment {
  readonly score: number;
  readonly band: "HIGH" | "MEDIUM" | "LOW" | "NONE";
  readonly components: Readonly<Record<string, number>>;
  readonly reasons: readonly string[];
}

/** Potential relevance of an event to an asset (0–1). Not a prediction of price impact or direction. */
export function scoreAssetRelevance(i: RelevanceInput): RelevanceAssessment {
  const def = eventTypeDefinition(i.eventType);
  const reasons: string[] = [];
  const linkage = { DIRECT_NAME: 1, VERIFIED_TICKER: 0.9, VIA_PROTOCOL: 0.6, VIA_EXCHANGE: 0.5, SECTOR_ONLY: 0.25 }[i.linkage];
  const connection = def === null ? 0.3 : def.marketConnection === "DIRECT" ? 1 : def.marketConnection === "INDIRECT" ? 0.6 : 0.2;
  const verification = { CONFIRMED: 1, REPORTED: 0.7, RUMOUR: 0.35, UNVERIFIED_CLAIM: 0.2, RETRACTED: 0 }[i.verification];
  let score = linkage * connection * verification;
  if (def?.marketConnection === "REQUIRES_EVIDENCE") {
    if (i.documentedMarketConnection === null || i.documentedMarketConnection.trim() === "") { score = Math.min(score, 0.1); reasons.push("no_documented_market_connection"); }
    else reasons.push("documented_connection:" + i.documentedMarketConnection.slice(0, 80));
  }
  if (def?.scope === "EXCHANGE") {
    if (i.tradesOnAffectedExchange === false) { score = 0; reasons.push("asset_not_traded_on_affected_exchange"); }
    else if (i.tradesOnAffectedExchange === null) { score *= 0.5; reasons.push("exchange_listing_unknown"); }
  }
  if (i.verification === "RETRACTED") reasons.push("retracted");
  score = Math.round(Math.max(0, Math.min(1, score)) * 1000) / 1000;
  const band = score >= 0.6 ? "HIGH" : score >= 0.3 ? "MEDIUM" : score > 0 ? "LOW" : "NONE";
  return { score, band, components: { linkage, connection, verification }, reasons };
}

// ---------------------------------------------------------------------------------------------------
// Point-in-time alignment
// ---------------------------------------------------------------------------------------------------

const PRECISION_MS: Readonly<Record<TimestampPrecision, number>> = { EXACT: 0, MINUTE: 60_000, HOUR: 3_600_000, DAY: 86_400_000, UNKNOWN: Number.POSITIVE_INFINITY };

export interface AlignmentInput {
  readonly occurredAt: string | null;
  readonly publishedAt: string | null;
  readonly discoveredAt: string;
  readonly scheduled: boolean;
  readonly precision: TimestampPrecision;
  readonly barMs: number;
}
export interface TemporalAlignment {
  /** When the information became public: scheduled events at their scheduled time, others at publication (or discovery when unpublished). */
  readonly informationAt: string;
  /** First bar that opens at or after informationAt + precision: no bar that could precede the news is attributed to it. */
  readonly firstEligibleBarOpen: string | null;
  readonly uncertaintyMs: number | null;
  readonly discoveryLagMs: number;
  readonly flags: readonly string[];
}

export function alignEventToMarket(i: AlignmentInput): TemporalAlignment {
  if (!Number.isInteger(i.barMs) || i.barMs < 60_000) throw new FundamentalsError("INVALID_TIMEFRAME", "barMs must be at least one minute.");
  const discovered = parseInstant(i.discoveredAt, "discoveredAt");
  const published = i.publishedAt === null ? null : parseInstant(i.publishedAt, "publishedAt");
  const occurred = i.occurredAt === null ? null : parseInstant(i.occurredAt, "occurredAt");
  const flags: string[] = [];
  let info: number;
  if (i.scheduled && occurred !== null) { info = published !== null ? Math.min(occurred, published) : occurred; flags.push("scheduled"); }
  else if (published !== null) info = published;
  else { info = discovered; flags.push("publication_time_unknown_using_discovery"); }
  if (published !== null && occurred !== null && occurred > published && !i.scheduled) flags.push("occurred_after_publication_check_source");
  if (discovered < info) flags.push("discovered_before_publication");
  const uncertainty = PRECISION_MS[i.precision];
  const lag = discovered - info;
  if (lag > 6 * 3_600_000) flags.push("discovered_late");
  let firstBar: string | null = null;
  if (Number.isFinite(uncertainty)) {
    const start = info + uncertainty;
    firstBar = new Date(Math.ceil(start / i.barMs) * i.barMs).toISOString();
  } else flags.push("timestamp_precision_unknown_no_bar_alignment");
  if (uncertainty >= 86_400_000) flags.push("day_precision_too_coarse_for_intraday");
  return { informationAt: new Date(info).toISOString(), firstEligibleBarOpen: firstBar, uncertaintyMs: Number.isFinite(uncertainty) ? uncertainty : null, discoveryLagMs: lag, flags };
}

// ---------------------------------------------------------------------------------------------------
// Event-study controls
// ---------------------------------------------------------------------------------------------------

export interface EventStudyControlInput {
  readonly metrics: EventStudyMetrics;
  readonly controls: MatchedControlResult | null;
  /** Benchmark (e.g. BTC or the venue index) post-window return over the same bars, when measured. */
  readonly benchmarkPostReturn: number | null;
  /** Other events linked to the same asset inside the study window. */
  readonly overlappingEventIds: readonly string[];
  /** Number of event/asset/window hypotheses examined in the same study run (multiple testing). */
  readonly hypothesesTested: number;
  readonly alignment: TemporalAlignment;
}
export interface EventStudyControlAssessment {
  readonly label: "ASSOCIATION_OBSERVED" | "NO_DISTINGUISHABLE_RESPONSE" | "INCONCLUSIVE" | "NOT_MEASURED";
  readonly controlsPassed: boolean;
  readonly adjustedTailProbability: number | null;
  readonly warnings: readonly string[];
  readonly causality: "NOT_ESTABLISHED";
  readonly directionalImpact: "NOT_INFERRED";
}

/**
 * Applies confound controls before any response is described. A response is at most an ASSOCIATION, and
 * only when: the window is valid, matched controls exist, the abnormal return survives a Bonferroni
 * adjustment for the hypotheses tested, there is no overlapping event, no pre-event drift of comparable
 * size (anticipation or leakage), the move is not just the benchmark, and timing is precise enough.
 */
export function assessEventStudyControls(i: EventStudyControlInput): EventStudyControlAssessment {
  const base = { causality: "NOT_ESTABLISHED" as const, directionalImpact: "NOT_INFERRED" as const };
  const w: string[] = [];
  if (i.metrics.qualityStatus !== "VALID" || i.metrics.postReturn === null) return { ...base, label: "NOT_MEASURED", controlsPassed: false, adjustedTailProbability: null, warnings: ["window_" + i.metrics.qualityStatus.toLowerCase(), ...i.metrics.reasonCodes] };
  if (i.controls === null || i.controls.status !== "MATCHED" || i.controls.empiricalTailProbability === null || i.controls.abnormalReturn === null) w.push("no_matched_controls");
  if (i.overlappingEventIds.length > 0) w.push("overlapping_events:" + i.overlappingEventIds.length);
  if (i.alignment.firstEligibleBarOpen === null || (i.alignment.uncertaintyMs ?? Infinity) >= 3_600_000) w.push("timing_too_imprecise");
  if (i.metrics.preReturn !== null && Math.abs(i.metrics.preReturn) >= 0.5 * Math.abs(i.metrics.postReturn) && Math.abs(i.metrics.preReturn) > 0.005) w.push("pre_event_drift");
  if (i.benchmarkPostReturn === null) w.push("benchmark_not_measured");
  else if (Math.sign(i.benchmarkPostReturn) === Math.sign(i.metrics.postReturn) && Math.abs(i.benchmarkPostReturn) >= 0.7 * Math.abs(i.metrics.postReturn)) w.push("market_wide_move");
  const n = Math.max(1, Math.floor(i.hypothesesTested));
  const p = i.controls?.empiricalTailProbability ?? null;
  const adjusted = p === null ? null : Math.min(1, p * n);
  if (n > 1) w.push("bonferroni_adjusted_for_" + n);
  const blocking = w.filter(x => !x.startsWith("bonferroni"));
  if (blocking.length > 0) return { ...base, label: "INCONCLUSIVE", controlsPassed: false, adjustedTailProbability: adjusted, warnings: w };
  return { ...base, label: adjusted !== null && adjusted <= 0.05 ? "ASSOCIATION_OBSERVED" : "NO_DISTINGUISHABLE_RESPONSE", controlsPassed: true, adjustedTailProbability: adjusted, warnings: w };
}

// ---------------------------------------------------------------------------------------------------
// Structured analysis
// ---------------------------------------------------------------------------------------------------

export interface HistoricalComparable {
  /** A stored event id; comparables are never generated. */
  readonly eventId: string;
  readonly eventType: string;
  readonly assetId: string;
  readonly occurredAt: string;
  readonly label: EventStudyControlAssessment["label"];
  readonly abnormalReturn: number | null;
}

export interface FundamentalAnalysisInput {
  readonly eventId: string;
  readonly eventVersion: number;
  readonly headline: string;
  readonly eventType: string;
  readonly lifecycle: EventLifecycleState;
  readonly confidence: SourceConfidence;
  readonly sources: readonly SourceEvidenceInput[];
  readonly affectedAssets: ReadonlyArray<{ readonly assetId: string; readonly relevance: RelevanceInput }>;
  readonly alignment: AlignmentInput;
  /** Measured response per asset (event study + controls), if computed. */
  readonly responses: ReadonlyArray<{ readonly assetId: string; readonly control: EventStudyControlInput }>;
  readonly comparables: readonly HistoricalComparable[];
}

export interface FundamentalAnalysis {
  readonly version: typeof INTELLIGENCE_VERSION;
  readonly eventId: string;
  readonly eventVersion: number;
  readonly classification: { readonly type: string; readonly category: FundamentalEventCategory; readonly family: string; readonly scope: RelevanceScope; readonly marketConnection: MarketConnection };
  readonly verificationStatus: VerificationStatus;
  readonly confidence: SourceConfidence;
  readonly eventTimestamp: string | null;
  readonly discoveryTimestamp: string;
  readonly alignment: TemporalAlignment;
  readonly sourceEvidence: readonly SourceEvidenceAssessment[];
  readonly independentSources: number;
  readonly affectedAssets: ReadonlyArray<{ readonly assetId: string; readonly relevance: RelevanceAssessment }>;
  readonly observedResponse: ReadonlyArray<{
    readonly assetId: string; readonly status: EventStudyControlAssessment["label"]; readonly postReturn: number | null; readonly turnoverRatio: number | null;
    readonly abnormalReturn: number | null; readonly adjustedTailProbability: number | null; readonly warnings: readonly string[];
  }>;
  readonly historicalComparables: { readonly status: "AVAILABLE" | "NONE_STORED"; readonly items: readonly HistoricalComparable[] };
  readonly alternativeExplanations: readonly string[];
  readonly uncertainty: readonly string[];
  readonly causality: "NOT_ESTABLISHED";
  readonly directionalImpact: "NOT_INFERRED";
}

export function buildFundamentalAnalysis(i: FundamentalAnalysisInput): FundamentalAnalysis {
  const def = eventTypeDefinition(i.eventType);
  const classification = def === null
    ? { type: "OTHER", category: "OTHER" as FundamentalEventCategory, family: "OTHER", scope: "ASSET" as RelevanceScope, marketConnection: "REQUIRES_EVIDENCE" as MarketConnection }
    : { type: def.type, category: def.category, family: def.family, scope: def.scope, marketConnection: def.marketConnection };
  const verificationStatus = deriveVerificationStatus({ confidence: i.confidence, lifecycle: i.lifecycle, headline: i.headline });
  const evidence = i.sources.map(assessSourceEvidence);
  const independent = new Set(evidence.filter(e => e.countsAsIndependent).map(e => e.sourceId)).size;
  const alignment = alignEventToMarket(i.alignment);
  const assets = i.affectedAssets.map(a => ({ assetId: a.assetId, relevance: scoreAssetRelevance({ ...a.relevance, eventType: classification.type, verification: verificationStatus }) }))
    .sort((a, b) => b.relevance.score - a.relevance.score || a.assetId.localeCompare(b.assetId));
  const responses = i.affectedAssets.map(a => {
    const r = i.responses.find(x => x.assetId === a.assetId);
    if (r === undefined) return { assetId: a.assetId, status: "NOT_MEASURED" as const, postReturn: null, turnoverRatio: null, abnormalReturn: null, adjustedTailProbability: null, warnings: ["no_event_study"] };
    const c = assessEventStudyControls(r.control);
    return { assetId: a.assetId, status: c.label, postReturn: r.control.metrics.postReturn, turnoverRatio: r.control.metrics.turnoverRatio,
      abnormalReturn: r.control.controls?.abnormalReturn ?? null, adjustedTailProbability: c.adjustedTailProbability, warnings: c.warnings };
  });
  const alternatives = new Set<string>();
  for (const r of responses) {
    if (r.warnings.includes("market_wide_move")) alternatives.add("A market-wide move of similar size over the same bars.");
    if (r.warnings.some(w => w.startsWith("overlapping_events"))) alternatives.add("Other events linked to the same asset inside the window.");
    if (r.warnings.includes("pre_event_drift")) alternatives.add("Price moved before publication (anticipation, leakage or an unrelated trend).");
    if (r.warnings.includes("benchmark_not_measured")) alternatives.add("Broad market conditions were not measured for this window.");
  }
  alternatives.add("Liquidity, order-flow or positioning effects unrelated to the event.");
  if (classification.marketConnection === "REQUIRES_EVIDENCE") alternatives.add("No documented market mechanism links this event type to crypto prices.");
  const uncertainty: string[] = [];
  if (verificationStatus !== "CONFIRMED") uncertainty.push("Event status is " + verificationStatus.toLowerCase().replace(/_/gu, " ") + ".");
  if (independent < 2 && i.confidence !== "PRIMARY_CONFIRMED") uncertainty.push("Fewer than two independent sources.");
  for (const f of alignment.flags) uncertainty.push("Timing: " + f.replace(/_/gu, " ") + ".");
  if (responses.every(r => r.status === "NOT_MEASURED")) uncertainty.push("No market response has been measured.");
  if (i.comparables.length === 0) uncertainty.push("No comparable stored events.");
  return {
    version: INTELLIGENCE_VERSION, eventId: i.eventId, eventVersion: i.eventVersion, classification, verificationStatus, confidence: i.confidence,
    eventTimestamp: i.alignment.occurredAt, discoveryTimestamp: i.alignment.discoveredAt, alignment, sourceEvidence: evidence, independentSources: independent,
    affectedAssets: assets, observedResponse: responses,
    historicalComparables: { status: i.comparables.length === 0 ? "NONE_STORED" : "AVAILABLE", items: [...i.comparables].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, 10) },
    alternativeExplanations: [...alternatives], uncertainty, causality: "NOT_ESTABLISHED", directionalImpact: "NOT_INFERRED"
  };
}
