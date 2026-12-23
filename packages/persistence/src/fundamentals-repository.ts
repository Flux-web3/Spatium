import type pg from "pg";
import {
  EVENT_STUDY_TIMEFRAMES,
  calculateEventStudy,
  matchEventStudyControls,
  sha256Hex,
  stableJson,
  type ControlCandidate,
  type ForecastEvaluation,
  type ForecastSample,
  type EventStudyBar,
  type EventStudyTimeframe,
  attributeSurge,
  prepareEventVersion,
  type ContextEventVersion,
  type SourceRightsPolicy,
  type SurgeAttributionResult,
  type ValidatedSourceObservation,
  type CanonicalEventInput,
  type SourceClass,
  type LineageSource
} from "@vie-mavi/fundamentals";
import type { Database, Queryable } from "./database.js";
import { candleReadRelation } from "./candle-source.js";

/**
 * Crypto Fundamental Intelligence Engine persistence (migrations 042–044).
 *
 * Every invariant is enforced twice: by @vie-mavi/fundamentals before any write and by the database
 * triggers at write time (rights at the DB clock, recorded_at stamped by the DB, append-only evidence,
 * causality/direction pinned). This repository never enables a source on its own and never fetches.
 */

/** Version of the event-study procedure; a change produces new studies, never edits old ones. */
export const EVENT_STUDY_METHODOLOGY = "cfie-event-study-v1";

export interface EventStudyCandidate {
  readonly eventId: string; readonly eventVersion: number; readonly assetId: string; readonly crosswalkId: string; readonly marketId: number;
  readonly venue: string; readonly productType: string; readonly seriesId: string; readonly anchorAt: string; readonly sourceIds: readonly string[];
}
export type EventStudyOutcome =
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "unchanged"; readonly fingerprint: string }
  | { readonly status: "recorded"; readonly studyId: string; readonly quality: string; readonly fingerprint: string };

export class FundamentalsConflictError extends Error {
  public constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "FundamentalsConflictError";
  }
}

const pgCode = (e: unknown): string | undefined => (e as { code?: string } | null)?.code;
const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

export interface SourceRecord {
  readonly sourceId: string;
  readonly displayName: string;
  readonly sourceClass: SourceClass;
  readonly homepageUrl: string | null;
  readonly enabled: boolean;
}

export interface RightsInput {
  readonly sourceId: string;
  readonly status: "APPROVED" | "SUSPENDED" | "REVOKED";
  readonly effectiveAt: string;
  readonly expiresAt: string;
  readonly revokedAt?: string | null;
  readonly permissions: Readonly<Record<RightsFlag, boolean>>;
  readonly retentionDays?: number | null;
  readonly attributionText?: string | null;
  readonly maxExcerptChars?: number;
  readonly termsReference: string;
  readonly termsEvidenceSha256: string;
  readonly reviewer: string;
  readonly reviewNotes?: string | null;
}

export const RIGHTS_FLAGS = [
  "canIngest", "canStoreMetadata", "canStoreHeadline", "canStoreExcerpt", "canDerive", "canModelProcess", "canDisplayTitle",
  "canDisplayExcerpt", "canDisplayDerived", "canAlert", "canExport", "canRetainHistory", "canHistoricalReplay"
] as const;
export type RightsFlag = (typeof RIGHTS_FLAGS)[number];
const FLAG_COLUMNS: Readonly<Record<RightsFlag, string>> = {
  canIngest: "can_ingest", canStoreMetadata: "can_store_metadata", canStoreHeadline: "can_store_headline", canStoreExcerpt: "can_store_excerpt",
  canDerive: "can_derive", canModelProcess: "can_model_process", canDisplayTitle: "can_display_title", canDisplayExcerpt: "can_display_excerpt",
  canDisplayDerived: "can_display_derived", canAlert: "can_alert", canExport: "can_export", canRetainHistory: "can_retain_history",
  canHistoricalReplay: "can_historical_replay"
};

export interface IngestionRunOutcome {
  readonly status: "succeeded" | "failed" | "refused";
  readonly fetchedCount?: number;
  readonly insertedCount?: number;
  readonly duplicateCount?: number;
  readonly rejectedCount?: number;
  readonly refusalReason?: string | null;
  readonly errorClass?: string | null;
  readonly errorMessage?: string | null;
  readonly responseSha256?: string | null;
}

export interface SurgeCandidate {
  readonly surgeEventId: string;
  readonly marketId: number;
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly multiple: number;
  readonly crosswalkId: string;
  readonly assetId: string;
}

export type InvestigationOutcome =
  | { readonly status: "recorded"; readonly investigationId: string; readonly result: SurgeAttributionResult }
  | { readonly status: "unchanged"; readonly investigationId: string; readonly result: SurgeAttributionResult }
  | { readonly status: "refused"; readonly reason: string };

/** Round a timestamptz up to the next whole millisecond in SQL so JS comparisons are conservative (never earlier than the DB). */
const CEIL_MS = (col: string): string => `to_char((date_trunc('milliseconds', ${col}) + CASE WHEN ${col} > date_trunc('milliseconds', ${col}) THEN interval '1 millisecond' ELSE interval '0' END) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

export class FundamentalsRepository {
  public constructor(private readonly db: Database) {}

  // ---------------------------------------------------------------- sources and rights (owner actions)

  public async registerSource(input: { sourceId: string; displayName: string; sourceClass: SourceClass; homepageUrl?: string | null }): Promise<SourceRecord> {
    try {
      await this.db.query(
        "INSERT INTO vie.fi_content_sources (source_id, display_name, source_class, homepage_url) VALUES ($1, $2, $3, $4)",
        [input.sourceId, input.displayName, input.sourceClass, input.homepageUrl ?? null]);
    } catch (e) {
      if (pgCode(e) === "23505") throw new FundamentalsConflictError("SOURCE_EXISTS", "Source " + input.sourceId + " is already registered; identity is immutable.");
      throw e;
    }
    return (await this.source(input.sourceId))!;
  }

  public async source(sourceId: string, q: Queryable = this.db): Promise<SourceRecord | null> {
    const r = (await q.query<{ source_id: string; display_name: string; source_class: SourceClass; homepage_url: string | null; enabled: boolean }>(
      "SELECT source_id, display_name, source_class, homepage_url, enabled FROM vie.fi_content_sources WHERE source_id = $1", [sourceId])).rows[0];
    return r === undefined ? null : { sourceId: r.source_id, displayName: r.display_name, sourceClass: r.source_class, homepageUrl: r.homepage_url, enabled: r.enabled };
  }

  /** Append the next rights version (the database requires contiguous versions and consistent flags). */
  public async recordRights(input: RightsInput): Promise<number> {
    const flags = RIGHTS_FLAGS.map(f => input.permissions[f] === true);
    const cols = RIGHTS_FLAGS.map(f => FLAG_COLUMNS[f]);
    const values: unknown[] = [input.sourceId, input.status, input.effectiveAt, input.expiresAt, input.revokedAt ?? null, input.retentionDays ?? null,
      input.attributionText ?? null, input.maxExcerptChars ?? 0, input.termsReference, input.termsEvidenceSha256, input.reviewer, input.reviewNotes ?? null, ...flags];
    const row = (await this.db.query<{ version: number }>(
      `INSERT INTO vie.fi_source_rights (source_id, version, status, effective_at, expires_at, revoked_at, retention_days, attribution_text, max_excerpt_chars,
         terms_reference, terms_evidence_sha256, reviewer, review_notes, ${cols.join(", ")})
       VALUES ($1, (SELECT coalesce(max(version), 0) + 1 FROM vie.fi_source_rights WHERE source_id = $1), ${values.slice(1).map((_, i) => "$" + (i + 2)).join(", ")})
       RETURNING version`, values)).rows[0]!;
    return row.version;
  }

  public async currentRights(sourceId: string, q: Queryable = this.db): Promise<SourceRightsPolicy | null> {
    const r = (await q.query<Record<string, unknown>>(
      `SELECT * FROM vie.fi_source_rights WHERE source_id = $1 ORDER BY version DESC LIMIT 1`, [sourceId])).rows[0];
    if (r === undefined) return null;
    const out: Record<string, unknown> = {
      sourceId: r.source_id, version: r.version, status: r.status, effectiveAt: (r.effective_at as Date).toISOString(),
      expiresAt: (r.expires_at as Date).toISOString(), revokedAt: iso((r.revoked_at as Date | null) ?? null),
      maxExcerptChars: r.max_excerpt_chars, retentionDays: r.retention_days ?? null, attributionText: r.attribution_text ?? null,
      termsReference: r.terms_reference, termsEvidenceSha256: r.terms_evidence_sha256, reviewer: r.reviewer
    };
    for (const f of RIGHTS_FLAGS) out[f] = r[FLAG_COLUMNS[f]] === true;
    return out as unknown as SourceRightsPolicy;
  }

  /** The database refuses enabling unless the current rights version is APPROVED, in window, with ingest + history. */
  public async setSourceEnabled(sourceId: string, enabled: boolean, actor: string): Promise<SourceRecord> {
    const n = (await this.db.query(
      "UPDATE vie.fi_content_sources SET enabled = $2, enabled_changed_at = clock_timestamp(), enabled_changed_by = $3 WHERE source_id = $1",
      [sourceId, enabled, actor])).rowCount;
    if (n !== 1) throw new FundamentalsConflictError("UNKNOWN_SOURCE", "No source " + sourceId + ".");
    return (await this.source(sourceId))!;
  }

  public async rightsRefusal(sourceId: string, purpose: string, q: Queryable = this.db): Promise<string | null> {
    return (await q.query<{ r: string | null }>("SELECT vie.fi_source_rights_refusal($1, $2, clock_timestamp()) AS r", [sourceId, purpose])).rows[0]?.r ?? null;
  }

  // ---------------------------------------------------------------- identity (owner actions)

  public async registerAsset(input: { assetId: string; symbol: string; name: string; chainId?: string | null; contractAddress?: string | null;
    identityStatus: "VERIFIED" | "AMBIGUOUS" | "UNVERIFIED"; identityEvidence: string; reviewer: string }): Promise<void> {
    await this.db.query(
      `INSERT INTO vie.fi_assets (asset_id, symbol, name, chain_id, contract_address, identity_status, identity_evidence, reviewer)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [input.assetId, input.symbol, input.name, input.chainId ?? null, input.contractAddress ?? null, input.identityStatus, input.identityEvidence, input.reviewer]);
  }

  public async addAlias(input: { assetId: string; alias: string; aliasType: "TICKER" | "NAME" | "EXCHANGE_SYMBOL" | "CONTRACT" | "LEGACY_SYMBOL";
    sourceId?: string | null; validFrom?: string | null; validTo?: string | null }): Promise<string> {
    return (await this.db.query<{ alias_id: string }>(
      `INSERT INTO vie.fi_asset_aliases (asset_id, alias, alias_type, source_id, valid_from, valid_to) VALUES ($1, $2, $3, $4, $5, $6) RETURNING alias_id`,
      [input.assetId, input.alias, input.aliasType, input.sourceId ?? null, input.validFrom ?? null, input.validTo ?? null])).rows[0]!.alias_id;
  }

  public async retireAlias(input: { aliasId: string; retiredAt: string; reason: string; evidenceUrl: string }): Promise<void> {
    await this.db.query("INSERT INTO vie.fi_asset_alias_retirements (alias_id, retired_at, reason, evidence_url) VALUES ($1, $2, $3, $4)",
      [input.aliasId, input.retiredAt, input.reason, input.evidenceUrl]);
  }

  /** Map a verified asset to an existing scanner market (vie.scan_markets). The database checks product type and base asset. */
  public async addCrosswalk(input: { assetId: string; marketId: number; relationship: "SAME_ASSET_SPOT" | "SAME_ASSET_PERPETUAL";
    verificationStatus: "VERIFIED" | "REJECTED"; evidenceUrl: string; evidenceSha256: string; reviewer: string; validFrom: string; validTo?: string | null }): Promise<string> {
    return (await this.db.query<{ crosswalk_id: string }>(
      `INSERT INTO vie.fi_asset_market_crosswalk (asset_id, market_id, relationship, verification_status, evidence_url, evidence_sha256, reviewer, valid_from, valid_to)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING crosswalk_id`,
      [input.assetId, input.marketId, input.relationship, input.verificationStatus, input.evidenceUrl, input.evidenceSha256, input.reviewer,
        input.validFrom, input.validTo ?? null])).rows[0]!.crosswalk_id;
  }

  public async retireCrosswalk(input: { crosswalkId: string; reason: string; evidenceUrl: string; evidenceSha256: string; reviewer: string }): Promise<void> {
    await this.db.query(
      "INSERT INTO vie.fi_asset_market_crosswalk_retirements (crosswalk_id, reason, evidence_url, evidence_sha256, reviewer) VALUES ($1, $2, $3, $4, $5)",
      [input.crosswalkId, input.reason, input.evidenceUrl, input.evidenceSha256, input.reviewer]);
  }

  /** Link a stored event version to a verified asset, citing observations already in that version's lineage. */
  public async linkEventAsset(input: { eventId: string; eventVersion: number; assetId: string; relationship: "DIRECT" | "INDIRECT" | "SPECULATIVE";
    mechanism: string; confidence: "HIGH" | "MEDIUM" | "LOW"; evidenceObservationIds: readonly string[]; fingerprint: string }): Promise<{ linkId: string; created: boolean }> {
    if (input.evidenceObservationIds.length === 0) throw new FundamentalsConflictError("LINK_WITHOUT_EVIDENCE", "An asset link must cite at least one observation.");
    return this.db.withTransaction(async c => {
      const inserted = (await c.query<{ link_id: string }>(
        `INSERT INTO vie.fi_event_asset_links (link_fingerprint, event_id, event_version, asset_id, relationship, mechanism, confidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (link_fingerprint) DO NOTHING RETURNING link_id`,
        [input.fingerprint, input.eventId, input.eventVersion, input.assetId, input.relationship, input.mechanism, input.confidence])).rows[0];
      if (inserted === undefined) {
        const existing = (await c.query<{ link_id: string }>("SELECT link_id FROM vie.fi_event_asset_links WHERE link_fingerprint = $1", [input.fingerprint])).rows[0]!;
        return { linkId: existing.link_id, created: false };
      }
      for (const o of [...new Set(input.evidenceObservationIds)].sort()) {
        await c.query("INSERT INTO vie.fi_event_asset_link_evidence (link_id, observation_id) VALUES ($1, $2)", [inserted.link_id, o]);
      }
      return { linkId: inserted.link_id, created: true };
    });
  }

  // ---------------------------------------------------------------- bounded ingestion

  /** Start a run; at most one runs per source (unique partial index). */
  public async startRun(sourceId: string, triggerKind: "manual" | "scheduled" | "replay" | "test"): Promise<string> {
    try {
      return (await this.db.query<{ run_id: string }>(
        "INSERT INTO vie.fi_ingestion_runs (source_id, trigger_kind) VALUES ($1, $2) RETURNING run_id", [sourceId, triggerKind])).rows[0]!.run_id;
    } catch (e) {
      if (pgCode(e) === "23505") throw new FundamentalsConflictError("RUN_IN_PROGRESS", "An ingestion run for " + sourceId + " is already running.");
      throw e;
    }
  }

  public async finishRun(runId: string, o: IngestionRunOutcome): Promise<void> {
    const n = (await this.db.query(
      `UPDATE vie.fi_ingestion_runs SET status = $2, fetched_count = $3, inserted_count = $4, duplicate_count = $5, rejected_count = $6,
         refusal_reason = $7, error_class = $8, error_message = $9, response_sha256 = $10, finished_at = clock_timestamp()
       WHERE run_id = $1 AND status = 'running'`,
      [runId, o.status, o.fetchedCount ?? 0, o.insertedCount ?? 0, o.duplicateCount ?? 0, o.rejectedCount ?? 0, o.refusalReason ?? null,
        o.errorClass ?? null, o.errorMessage === undefined || o.errorMessage === null ? null : o.errorMessage.slice(0, 1000), o.responseSha256 ?? null])).rowCount;
    if (n !== 1) throw new FundamentalsConflictError("RUN_NOT_RUNNING", "Run " + runId + " is not running.");
  }

  /** Close runs left 'running' by a crashed process (bounded runs never legitimately exceed the limit). */
  public async failStaleRuns(olderThanMinutes = 30): Promise<number> {
    return (await this.db.query(
      `UPDATE vie.fi_ingestion_runs SET status = 'failed', error_class = 'stale_run', error_message = 'run did not finish within the bound', finished_at = clock_timestamp()
       WHERE status = 'running' AND started_at < clock_timestamp() - make_interval(mins => $1)`, [olderThanMinutes])).rowCount ?? 0;
  }

  /**
   * Store a validated observation and its event version in one transaction. Idempotent: a duplicate
   * observation (same source, source event id, update time and content) stores nothing new.
   */
  public async storeObservationWithEvent(obs: ValidatedSourceObservation, event: Omit<CanonicalEventInput, "sourceObservations" | "facts"> & { readonly factText: string },
    sourceClass: SourceClass, runId: string | null): Promise<{ readonly observationId: string; readonly inserted: boolean; readonly eventId: string | null; readonly eventVersion: number | null }> {
    return this.db.withTransaction(async c => {
      const row = (await c.query<{ observation_id: string }>(
        `INSERT INTO vie.fi_source_observations (source_id, rights_version, source_event_id, canonical_url, publisher, headline, excerpt, content_sha256, language,
           observed_category, published_at, event_occurred_at, source_updated_at, first_seen_at, ingested_at, data_class, ingestion_run_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         ON CONFLICT DO NOTHING RETURNING observation_id`,
        [obs.sourceId, obs.rightsVersion, obs.sourceEventId, obs.canonicalUrl, obs.publisher, obs.headline, obs.excerpt, obs.contentSha256, obs.language,
          obs.observedCategory, obs.publishedAt, obs.eventOccurredAt, obs.sourceUpdatedAt, obs.firstSeenAt, obs.ingestedAt, obs.dataClass, runId])).rows[0];
      if (row === undefined) {
        const existing = (await c.query<{ observation_id: string }>(
          `SELECT observation_id FROM vie.fi_source_observations WHERE source_id = $1 AND source_event_id = $2
             AND COALESCE(source_updated_at, '-infinity'::timestamptz) = COALESCE($3::timestamptz, '-infinity'::timestamptz) AND content_sha256 = $4`,
          [obs.sourceId, obs.sourceEventId, obs.sourceUpdatedAt, obs.contentSha256])).rows[0]!;
        return { observationId: existing.observation_id, inserted: false, eventId: null, eventVersion: null };
      }
      // Events are derived data: refuse derivation (but keep the stored observation) when DERIVE is not permitted.
      const derive = (await c.query<{ r: string | null }>("SELECT vie.fi_source_rights_refusal($1, 'DERIVE', clock_timestamp()) AS r", [obs.sourceId])).rows[0]?.r ?? null;
      if (derive !== null) return { observationId: row.observation_id, inserted: true, eventId: null, eventVersion: null };
      const sources: LineageSource[] = [{ observationId: row.observation_id, sourceId: obs.sourceId, sourceClass }];
      const prepared = prepareEventVersion({ ...event, facts: [{ factType: "SOURCE_STATEMENT", subject: obs.publisher ?? obs.sourceId, valueText: event.factText.slice(0, 500), observationId: row.observation_id }],
        sourceObservations: [{ observationId: row.observation_id, lineageType: "ORIGINATES" }] }, sources);
      const { eventId, version } = await this.appendEventVersion(c, prepared);
      if (version === null) return { observationId: row.observation_id, inserted: true, eventId, eventVersion: null };
      await c.query("INSERT INTO vie.fi_event_observations (event_id, event_version, observation_id, lineage_type) VALUES ($1, $2, $3, 'ORIGINATES')",
        [eventId, version, row.observation_id]);
      return { observationId: row.observation_id, inserted: true, eventId, eventVersion: version };
    });
  }

  private async appendEventVersion(c: pg.PoolClient, p: ReturnType<typeof prepareEventVersion>): Promise<{ eventId: string; version: number | null }> {
    await c.query("INSERT INTO vie.fi_events (canonical_key, canonical_key_version) VALUES ($1, 'event-key-v1') ON CONFLICT DO NOTHING", [p.canonicalKey]);
    const eventId = (await c.query<{ event_id: string }>("SELECT event_id FROM vie.fi_events WHERE canonical_key_version = 'event-key-v1' AND canonical_key = $1", [p.canonicalKey])).rows[0]!.event_id;
    const same = (await c.query("SELECT 1 FROM vie.fi_event_versions WHERE event_id = $1 AND content_sha256 = $2", [eventId, p.contentSha256])).rowCount;
    if (same !== null && same > 0) return { eventId, version: null };
    const k = p.content;
    const version = (await c.query<{ version: number }>(
      `INSERT INTO vie.fi_event_versions (event_id, version, category, status, severity, source_confidence, title, summary, event_occurred_at, time_precision,
         facts, geographies, content_sha256)
       SELECT $1, coalesce(max(version), 0) + 1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12 FROM vie.fi_event_versions WHERE event_id = $1
       RETURNING version`,
      [eventId, k.category, k.status, k.severity, k.sourceConfidence, k.title, k.summary, k.eventOccurredAt, k.timePrecision,
        JSON.stringify(k.facts), JSON.stringify(k.geographies), p.contentSha256])).rows[0]!.version;
    return { eventId, version };
  }

  // ---------------------------------------------------------------- surge investigations (Build C)

  /**
   * Surges with exactly one verified crosswalk asset valid at the move start and no investigation yet, newest first.
   * Market-data display rights are checked by the product view at read time; this only selects work.
   */
  public async pendingSurges(limit: number, sinceIso: string): Promise<readonly SurgeCandidate[]> {
    const rows = (await this.db.query<{ event_id: string; market_id: number; venue: string; product_type: string; symbol: string; window_start: Date; window_end: Date;
      multiple: string; crosswalk_id: string; asset_id: string }>(
      `SELECT s.event_id, s.market_id, s.venue, s.product_type, s.symbol, s.window_start, s.window_end, s.multiple::text AS multiple, x.crosswalk_id, x.asset_id
         FROM vie.volume_surge_events s
         CROSS JOIN LATERAL (SELECT array_agg(DISTINCT c.asset_id) AS assets, min(c.crosswalk_id::text)::uuid AS crosswalk_id, min(c.asset_id) AS asset_id
                               FROM vie.fi_market_crosswalks_at(s.market_id, s.window_start, clock_timestamp()) c) x
        WHERE s.window_end >= $2::timestamptz AND cardinality(x.assets) = 1
          AND NOT EXISTS (SELECT 1 FROM vie.fi_surge_investigations i WHERE i.surge_event_id = s.event_id)
        ORDER BY s.window_end DESC, s.event_id LIMIT $1`, [Math.max(1, Math.min(limit, 200)), sinceIso])).rows;
    return rows.map(r => ({ surgeEventId: r.event_id, marketId: r.market_id, venue: r.venue, productType: r.product_type, symbol: r.symbol,
      windowStart: r.window_start.toISOString(), windowEnd: r.window_end.toISOString(), multiple: Number(r.multiple), crosswalkId: r.crosswalk_id, assetId: r.asset_id }));
  }

  /** Every version of every event linked to the asset whose occurrence or first sighting is within [from, to]. Times rounded up to whole ms. */
  public async contextVersions(assetId: string, fromIso: string, toIso: string, q: Queryable = this.db): Promise<ContextEventVersion[]> {
    const versions = (await q.query<{ event_id: string; version: number; category: string; status: string; source_confidence: string;
      event_occurred_at: Date | null; recorded_at: string; source_ids: string[] }>(
      `SELECT v.event_id, v.version, v.category, v.status, v.source_confidence, v.event_occurred_at, ${CEIL_MS("v.recorded_at")} AS recorded_at,
              coalesce((SELECT array_agg(DISTINCT o.source_id) FROM vie.fi_event_observations eo JOIN vie.fi_source_observations o ON o.observation_id = eo.observation_id
                         WHERE eo.event_id = v.event_id AND eo.event_version = v.version), '{}') AS source_ids
         FROM vie.fi_event_versions v
        WHERE v.event_id IN (SELECT DISTINCT l.event_id FROM vie.fi_event_asset_links l WHERE l.asset_id = $1)
          AND v.event_id IN (SELECT eo.event_id FROM vie.fi_event_observations eo JOIN vie.fi_source_observations o ON o.observation_id = eo.observation_id
                              WHERE coalesce(o.event_occurred_at, o.published_at, o.first_seen_at) BETWEEN $2::timestamptz AND $3::timestamptz)
        ORDER BY v.event_id, v.version LIMIT 2000`, [assetId, fromIso, toIso])).rows;
    if (versions.length === 0) return [];
    const links = (await q.query<{ link_id: string; event_id: string; event_version: number; relationship: "DIRECT" | "INDIRECT" | "SPECULATIVE";
      confidence: "HIGH" | "MEDIUM" | "LOW"; recorded_at: string }>(
      `SELECT link_id, event_id, event_version, relationship, confidence, ${CEIL_MS("recorded_at")} AS recorded_at
         FROM vie.fi_event_asset_links WHERE asset_id = $1 AND event_id = ANY($2::uuid[])`, [assetId, [...new Set(versions.map(v => v.event_id))]])).rows;
    const evidence = links.length === 0 ? [] : (await q.query<{ link_id: string; observation_id: string; source_id: string; source_class: string; lineage_type: string | null;
      rights_version: number; published_at: string | null; first_seen_at: string; ingested_at: string; source_updated_at: string | null; recorded_at: string }>(
      `SELECT e.link_id, o.observation_id, o.source_id, s.source_class,
              (SELECT eo.lineage_type FROM vie.fi_event_observations eo WHERE eo.event_id = l.event_id AND eo.event_version = l.event_version AND eo.observation_id = o.observation_id
                ORDER BY eo.lineage_type LIMIT 1) AS lineage_type,
              o.rights_version,
              CASE WHEN o.published_at IS NULL THEN NULL ELSE ${CEIL_MS("o.published_at")} END AS published_at,
              ${CEIL_MS("o.first_seen_at")} AS first_seen_at, ${CEIL_MS("o.ingested_at")} AS ingested_at,
              CASE WHEN o.source_updated_at IS NULL THEN NULL ELSE ${CEIL_MS("o.source_updated_at")} END AS source_updated_at,
              ${CEIL_MS("o.recorded_at")} AS recorded_at
         FROM vie.fi_event_asset_link_evidence e
         JOIN vie.fi_event_asset_links l ON l.link_id = e.link_id
         JOIN vie.fi_source_observations o ON o.observation_id = e.observation_id
         JOIN vie.fi_content_sources s ON s.source_id = o.source_id
        WHERE e.link_id = ANY($1::uuid[])`, [links.map(l => l.link_id)])).rows;
    return versions.map(v => ({
      eventId: v.event_id, version: v.version, category: v.category, status: v.status, sourceConfidence: v.source_confidence,
      eventOccurredAt: iso(v.event_occurred_at), recordedAt: v.recorded_at, sourceIds: v.source_ids,
      links: links.filter(l => l.event_id === v.event_id && l.event_version === v.version).map(l => ({
        linkId: l.link_id, relationship: l.relationship, confidence: l.confidence, recordedAt: l.recorded_at,
        evidence: evidence.filter(e => e.link_id === l.link_id).map(e => ({
          observationId: e.observation_id, sourceId: e.source_id, sourceClass: e.source_class, lineageType: e.lineage_type ?? "UNLINKED",
          rightsVersion: e.rights_version, publishedAt: e.published_at, firstSeenAt: e.first_seen_at, ingestedAt: e.ingested_at,
          sourceUpdatedAt: e.source_updated_at, recordedAt: e.recorded_at
        }))
      }))
    }));
  }

  /**
   * Investigate one surge at the database clock and store the result. Refuses (stores nothing) when the
   * market-data entitlement for the scan does not permit research. Idempotent per (surge, methodology, hash).
   */
  public async investigateSurge(s: SurgeCandidate, opts: { lookbackMs?: number } = {}): Promise<InvestigationOutcome> {
    const market = (await this.db.query<{ r: string | null }>(
      "SELECT vie.scan_entitlement($1, $2, 'private_forward_research', clock_timestamp())::text AS r", [s.venue, s.productType])).rows[0]?.r ?? null;
    if (market === null) return { status: "refused", reason: "market_data_entitlement_missing" };
    return this.db.withTransaction(async c => {
      // As-of is the DB clock truncated to the millisecond (never ahead of the insert's created_at); evidence times are rounded up.
      const asOf = (await c.query<{ t: string }>(`SELECT to_char(date_trunc('milliseconds', clock_timestamp()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t`)).rows[0]!.t;
      if (Date.parse(asOf) < Date.parse(s.windowEnd)) return { status: "refused", reason: "surge_window_not_closed" } as const;
      const lookback = opts.lookbackMs ?? 72 * 3_600_000;
      const from = new Date(Date.parse(s.windowStart) - lookback).toISOString();
      const versions = await this.contextVersions(s.assetId, from, asOf, c);
      const sourceIds = [...new Set(versions.flatMap(v => v.sourceIds))];
      const refusals: Record<string, string | null> = {};
      for (const id of sourceIds) refusals[id] = (await c.query<{ r: string | null }>("SELECT vie.fi_source_rights_refusal($1, 'DERIVE', clock_timestamp()) AS r", [id])).rows[0]?.r ?? null;
      const result = attributeSurge({ surgeEventId: s.surgeEventId, assetId: s.assetId, moveStartedAt: s.windowStart, observedAt: s.windowEnd,
        attributionAsOf: asOf, versions, deriveRefusalBySource: refusals, lookbackMs: lookback });
      const existing = (await c.query<{ investigation_id: string }>(
        "SELECT investigation_id FROM vie.fi_surge_investigations WHERE surge_event_id = $1 AND methodology_version = $2 AND attribution_hash = $3",
        [s.surgeEventId, result.methodologyVersion, result.attributionHash])).rows[0];
      if (existing !== undefined) return { status: "unchanged", investigationId: existing.investigation_id, result } as const;
      const potential = result.items.filter(i => i.tier === "POTENTIAL_CATALYST").length;
      const id = (await c.query<{ investigation_id: string }>(
        `INSERT INTO vie.fi_surge_investigations (surge_event_id, market_id, crosswalk_id, asset_id, methodology_version, move_started_at, observed_at,
           attribution_as_of, status, event_count, potential_catalyst_count, source_policy_versions, input_metrics, attribution_hash)
         SELECT $1, s.market_id, $2, $3, $4, s.window_start, s.window_end, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11
           FROM vie.volume_surge_events s WHERE s.event_id = $1
         RETURNING investigation_id`,
        [s.surgeEventId, s.crosswalkId, s.assetId, result.methodologyVersion, result.attributionAsOf, result.status, result.items.length, potential,
          JSON.stringify(result.sourcePolicyVersions), JSON.stringify({ multiple: s.multiple, lookbackMs: lookback, excluded: result.excluded }), result.attributionHash])).rows[0]!.investigation_id;
      for (const it of result.items) {
        // Recording times are taken from the database itself (full precision); the guard re-checks them against as-of and the move start.
        await c.query(
          `INSERT INTO vie.fi_surge_investigation_events (investigation_id, event_id, event_version, tier, timing, relationship, link_confidence, reason_codes,
             first_published_at, first_seen_at, version_recorded_at, link_recorded_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
             (SELECT recorded_at FROM vie.fi_event_versions WHERE event_id = $2 AND version = $3),
             (SELECT min(recorded_at) FROM vie.fi_event_asset_links WHERE event_id = $2 AND event_version = $3 AND asset_id = $11))`,
          [id, it.eventId, it.version, it.tier, it.timing, it.relationship, it.linkConfidence, it.reasonCodes, it.firstPublishedAt, it.firstSeenAt, s.assetId]);
      }
      return { status: "recorded", investigationId: id, result } as const;
    });
  }

  // ---------------------------------------------------------------- status

  // ------------------------------------------------------------------------------------------- event studies

  /**
   * Linked events whose post-event window has fully closed, on markets with an exchange candle series for the
   * timeframe. Anchor = the earliest time SPATIUM saw the event (FIRST_SEEN): never earlier than it could have
   * been known, so no study uses information from before it existed.
   */
  public async eventStudyCandidates(timeframe: EventStudyTimeframe, postBars: number, limit: number): Promise<readonly EventStudyCandidate[]> {
    const stepMs = EVENT_STUDY_TIMEFRAMES[timeframe];
    if (stepMs === undefined) throw new FundamentalsConflictError("INVALID_TIMEFRAME", "Event studies use 5m, 15m or 1h bars only.");
    const rows = (await this.db.query<{ event_id: string; version: number; asset_id: string; crosswalk_id: string; market_id: number; venue: string;
      product_type: string; series_id: string; anchor: Date; source_ids: string[] }>(
      `WITH latest AS (
         SELECT DISTINCT ON (v.event_id) v.event_id, v.version FROM vie.fi_event_versions v ORDER BY v.event_id, v.version DESC)
       SELECT * FROM (
       SELECT DISTINCT ON (l.event_id, l.event_version, c.market_id)
              l.event_id, l.event_version AS version, l.asset_id, c.crosswalk_id, c.market_id, m.venue, m.product_type, cs.series_id,
              fs.anchor, fs.source_ids
         FROM latest lv
         JOIN vie.fi_event_asset_links l ON l.event_id = lv.event_id AND l.event_version = lv.version
         JOIN vie.fi_assets a ON a.asset_id = l.asset_id AND a.identity_status = 'VERIFIED'
         CROSS JOIN LATERAL (SELECT min(o.first_seen_at) AS anchor, array_agg(DISTINCT o.source_id) AS source_ids
                               FROM vie.fi_event_observations eo JOIN vie.fi_source_observations o ON o.observation_id = eo.observation_id
                              WHERE eo.event_id = l.event_id AND eo.event_version = l.event_version) fs
         JOIN vie.fi_asset_market_crosswalk c ON c.asset_id = l.asset_id AND c.verification_status = 'VERIFIED'
              AND c.valid_from <= fs.anchor AND (c.valid_to IS NULL OR c.valid_to > fs.anchor)
              AND NOT EXISTS (SELECT 1 FROM vie.fi_asset_market_crosswalk_retirements r WHERE r.crosswalk_id = c.crosswalk_id)
         JOIN vie.scan_markets m ON m.market_id = c.market_id
         JOIN vie.candle_series cs ON cs.venue = m.venue AND cs.product_type = m.product_type AND cs.symbol = m.symbol
              AND cs.timeframe = $1 AND cs.source_kind = 'exchange_rest'
        WHERE fs.anchor IS NOT NULL AND fs.anchor + ($2::bigint * interval '1 millisecond') <= clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM vie.fi_event_study_runs r WHERE r.event_id = l.event_id AND r.event_version = l.event_version
                           AND r.market_id = c.market_id AND r.timeframe = $1 AND r.methodology_version = $4)
        ORDER BY l.event_id, l.event_version, c.market_id, c.valid_from, c.crosswalk_id) d
        ORDER BY d.anchor DESC, d.event_id, d.market_id LIMIT $3`,
      [timeframe, (postBars + 1) * stepMs, Math.max(1, Math.min(limit, 50)), EVENT_STUDY_METHODOLOGY])).rows;
    return rows.map(r => ({ eventId: r.event_id, eventVersion: r.version, assetId: r.asset_id, crosswalkId: r.crosswalk_id, marketId: r.market_id,
      venue: r.venue, productType: r.product_type, seriesId: r.series_id, anchorAt: r.anchor.toISOString(), sourceIds: r.source_ids }));
  }

  /** Complete exchange bars of one or more series in [from, to] (close times), never filled. */
  private async bars(seriesIds: readonly string[], stepMs: number, fromMs: number, toMs: number, q: Queryable): Promise<Map<string, EventStudyBar[]>> {
    const rel = await candleReadRelation(q);
    const rows = (await q.query<{ series_id: string; open_ms: string; o: string; h: string; l: string; c: string; qv: string | null }>(
      `SELECT k.series_id, (extract(epoch FROM k.open_time) * 1000)::bigint::text AS open_ms, k.open_price::text AS o, k.high_price::text AS h,
              k.low_price::text AS l, k.close_price::text AS c, k.quote_volume::text AS qv
         FROM ${rel} k
        WHERE k.series_id = ANY($1::uuid[]) AND k.open_time >= $2::timestamptz AND k.open_time < $3::timestamptz AND k.close_time <= clock_timestamp()
        ORDER BY k.series_id, k.close_time`, [seriesIds, new Date(fromMs).toISOString(), new Date(toMs).toISOString()])).rows;
    const out = new Map<string, EventStudyBar[]>();
    for (const r of rows) {
      if (r.qv === null) continue; // a bar without quote turnover is incomplete for this study; it is skipped, never imputed
      // Bars are keyed on their closing boundary (open + interval), whatever millisecond convention close_time uses.
      const close = Number(r.open_ms) + stepMs;
      const list = out.get(r.series_id) ?? [];
      list.push({ closeTimeMs: close, open: Number(r.o), high: Number(r.h), low: Number(r.l), close: Number(r.c), quoteTurnover: Number(r.qv) });
      out.set(r.series_id, list);
    }
    return out;
  }

  /**
   * One bounded event study. Gates, in order: every source of the event version must currently permit DERIVE;
   * the scanner's market-data entitlement must exist (the insert trigger re-checks it at the DB clock). Controls
   * are other exchange series of the same venue, product and timeframe (Spot and derivatives never pooled).
   * Without ≥20 comparable controls the result abstains (INSUFFICIENT_CONTROLS) rather than report a raw return.
   */
  public async runEventStudy(c: EventStudyCandidate, o: { timeframe: EventStudyTimeframe; preBars: number; postBars: number; maxControls?: number }): Promise<EventStudyOutcome> {
    for (const sourceId of c.sourceIds) {
      const refusal = await this.rightsRefusal(sourceId, "DERIVE");
      if (refusal !== null) return { status: "refused", reason: "source_rights:" + sourceId + ":" + refusal };
    }
    const entitlement = (await this.db.query<{ id: string | null }>(
      "SELECT vie.scan_entitlement($1, $2, 'private_forward_research', clock_timestamp()) AS id", [c.venue, c.productType])).rows[0]?.id ?? null;
    if (entitlement === null) return { status: "refused", reason: "market_data_entitlement_missing" };
    const step = EVENT_STUDY_TIMEFRAMES[o.timeframe];
    const anchorMs = Date.parse(c.anchorAt);
    const fromMs = anchorMs - (o.preBars + 2) * step;
    const toMs = anchorMs + (o.postBars + 2) * step;
    const controls = (await this.db.query<{ series_id: string; market_id: number; asset_id: string }>(
      `SELECT cs.series_id, m.market_id, coalesce(x.asset_id, 'market:' || m.market_id) AS asset_id
         FROM vie.candle_series cs JOIN vie.scan_markets m ON m.venue = cs.venue AND m.product_type = cs.product_type AND m.symbol = cs.symbol
         LEFT JOIN LATERAL (SELECT min(f.asset_id) AS asset_id FROM vie.fi_market_crosswalks_at(m.market_id, $5::timestamptz, clock_timestamp()) f) x ON true
        WHERE cs.venue = $1 AND cs.product_type = $2 AND cs.timeframe = $3 AND cs.source_kind = 'exchange_rest' AND m.market_id <> $4
        ORDER BY cs.series_id LIMIT $6`,
      [c.venue, c.productType, o.timeframe, c.marketId, c.anchorAt, Math.max(20, Math.min(o.maxControls ?? 200, 400))])).rows;
    const bars = await this.bars([c.seriesId, ...controls.map(x => x.series_id)], step, fromMs, toMs, this.db);
    const treated = calculateEventStudy({ bars: bars.get(c.seriesId) ?? [], anchorMs, timeframe: o.timeframe, preBars: o.preBars, postBars: o.postBars });
    // Controls with their own linked event in the window are excluded (overlapping events).
    const overlapping = new Set((await this.db.query<{ asset_id: string }>(
      `SELECT DISTINCT l.asset_id FROM vie.fi_event_asset_links l JOIN vie.fi_event_observations eo ON eo.event_id = l.event_id AND eo.event_version = l.event_version
         JOIN vie.fi_source_observations so ON so.observation_id = eo.observation_id
        WHERE so.first_seen_at BETWEEN $1::timestamptz AND $2::timestamptz`, [new Date(fromMs).toISOString(), new Date(toMs).toISOString()])).rows.map(r => r.asset_id));
    const candidates: ControlCandidate[] = [];
    for (const x of controls) {
      const m = calculateEventStudy({ bars: bars.get(x.series_id) ?? [], anchorMs, timeframe: o.timeframe, preBars: o.preBars, postBars: o.postBars });
      if (m.qualityStatus !== "VALID" || m.preRealizedVol === null || m.preQuoteTurnover === null || m.postReturn === null) continue;
      candidates.push({ marketId: x.market_id, assetId: x.asset_id, venue: c.venue, productType: c.productType, preRealizedVol: m.preRealizedVol,
        preQuoteTurnover: m.preQuoteTurnover, postReturn: m.postReturn, overlappingEvent: overlapping.has(x.asset_id) });
    }
    const matched = treated.qualityStatus === "VALID" && treated.preRealizedVol !== null && treated.preQuoteTurnover !== null && treated.postReturn !== null
      ? matchEventStudyControls({ treated: { marketId: c.marketId, assetId: c.assetId, venue: c.venue, productType: c.productType,
          preRealizedVol: treated.preRealizedVol, preQuoteTurnover: treated.preQuoteTurnover, postReturn: treated.postReturn, overlappingEvent: false }, candidates })
      : null;
    const quality = treated.qualityStatus !== "VALID" ? treated.qualityStatus : matched?.status === "MATCHED" ? "VALID" : "INSUFFICIENT_CONTROLS";
    const policies = (await this.db.query<{ source_id: string; version: number }>(
      "SELECT source_id, max(version) AS version FROM vie.fi_source_rights WHERE source_id = ANY($1::text[]) GROUP BY source_id ORDER BY source_id", [c.sourceIds])).rows;
    const windowSpec = { preBars: o.preBars, postBars: o.postBars, stepMs: step, straddlingBarExcluded: true };
    const fingerprint = sha256Hex(stableJson({ methodology: EVENT_STUDY_METHODOLOGY, eventId: c.eventId, eventVersion: c.eventVersion, marketId: c.marketId,
      timeframe: o.timeframe, anchorAt: c.anchorAt, windowSpec, policies }));
    const valid = quality === "VALID";
    return this.db.withTransaction(async q => {
      const ins = (await q.query<{ study_id: string }>(
        `INSERT INTO vie.fi_event_study_runs (study_fingerprint, methodology_version, asset_id, event_id, event_version, market_id, crosswalk_id,
            market_entitlement_id, source_policy_versions, data_class, timeframe, event_anchor_at, anchor_basis, window_spec, quality)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'VENUE_API', $10, $11, 'FIRST_SEEN', $12::jsonb, $13::jsonb)
         ON CONFLICT (study_fingerprint) DO NOTHING RETURNING study_id`,
        [fingerprint, EVENT_STUDY_METHODOLOGY, c.assetId, c.eventId, c.eventVersion, c.marketId, c.crosswalkId, entitlement,
         JSON.stringify(policies.map(p => ({ sourceId: p.source_id, version: p.version }))), o.timeframe, c.anchorAt, JSON.stringify(windowSpec),
         JSON.stringify({ status: quality, treatedReasons: treated.reasonCodes, controls: matched?.controlMarketIds.length ?? 0, controlStatus: matched?.status ?? null })])).rows[0];
      if (ins === undefined) return { status: "unchanged", fingerprint };
      const num = (v: number | null | undefined): string | null => (v === null || v === undefined || !Number.isFinite(v) ? null : String(v));
      await q.query(
        `INSERT INTO vie.fi_event_study_results (study_id, horizon_bars, pre_return, post_return, abnormal_return, control_count, empirical_tail_p,
            pre_quote_turnover, post_quote_turnover, turnover_ratio, pre_realized_vol, post_realized_vol, realized_vol_ratio,
            max_favourable_excursion, max_adverse_excursion, pre_bar_count, post_bar_count, quality_status, reason_codes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::text[])`,
        [ins.study_id, o.postBars, num(treated.preReturn), valid ? num(treated.postReturn) : null, valid ? num(matched?.abnormalReturn) : null,
         matched?.controlMarketIds.length ?? 0, valid ? num(matched?.empiricalTailProbability) : null, num(treated.preQuoteTurnover), num(treated.postQuoteTurnover),
         num(treated.turnoverRatio), num(treated.preRealizedVol), num(treated.postRealizedVol), num(treated.realizedVolRatio),
         valid ? num(treated.maxFavourableExcursion) : null, valid ? num(treated.maxAdverseExcursion) : null, treated.preBarCount, treated.postBarCount, quality,
         [...treated.reasonCodes, ...(matched !== null && matched.status !== "MATCHED" ? [matched.status] : [])]]);
      return { status: "recorded", studyId: ins.study_id, quality, fingerprint };
    });
  }

  // ------------------------------------------------------------------------------------- forecast research

  /**
   * Store one forecast-research evaluation (research only). The run's release status is pinned to NOT_RELEASED by
   * the schema; there is no product view of these tables. The holdout boundaries are derived from the samples so a
   * training cut-off at or after the first issue time (cross-sample leakage) is refused by the database CHECK.
   */
  public async recordForecastEvaluation(e: ForecastEvaluation, samples: readonly ForecastSample[], sourcePolicyVersions: readonly { sourceId: string; version: number }[]):
    Promise<{ status: "recorded" | "unchanged"; runId: string | null; fingerprint: string }> {
    if (samples.length === 0 || e.dataClass === "NONE") throw new FundamentalsConflictError("NO_SAMPLES", "A forecast evaluation needs at least one sample.");
    const ms = (k: keyof ForecastSample): number[] => samples.map(x => Date.parse(String(x[k])));
    const at = (v: number): string => new Date(v).toISOString();
    const trainingEnded = Math.max(...ms("trainingCutoffAt"));
    const holdoutStart = Math.min(...ms("issuedAt"));
    const holdoutEnd = Math.max(...ms("targetWindowEnd"));
    const labels = Math.max(...ms("labelAvailableAt"));
    const clusters = new Set(samples.map(x => x.eventClusterId)).size;
    const fingerprint = sha256Hex(stableJson({ e, samples: [...samples].map(x => x.sampleId).sort(), sourcePolicyVersions }));
    return this.db.withTransaction(async q => {
      const ins = (await q.query<{ run_id: string }>(
        `INSERT INTO vie.fi_forecast_research_runs (fingerprint, model_version, methodology_version, data_class, training_ended_at, holdout_started_at,
            holdout_ended_at, labels_available_through, evaluated_at, sample_count, independent_event_clusters, source_policy_versions)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb) ON CONFLICT (fingerprint) DO NOTHING RETURNING run_id`,
        [fingerprint, e.modelVersion, e.methodologyVersion, e.dataClass, at(trainingEnded), at(holdoutStart), at(holdoutEnd), at(labels), e.evaluatedAt,
         e.sampleCount, clusters, JSON.stringify(sourcePolicyVersions)])).rows[0];
      if (ins === undefined) return { status: "unchanged", runId: null, fingerprint };
      for (const t of e.targets) {
        await q.query(
          `INSERT INTO vie.fi_forecast_research_target_metrics (run_id, target, sample_count, positives, negatives, independent_event_clusters, brier_score,
              log_loss, expected_calibration_error, brier_skill_score, roc_auc, calibration_bins, review_status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13)`,
          [ins.run_id, t.target, t.sampleCount, t.positives, t.negatives, t.independentEventClusters, t.brierScore, t.logLoss, t.expectedCalibrationError,
           t.brierSkillScore, t.rocAuc, JSON.stringify(t.calibrationBins), t.reviewStatus]);
      }
      return { status: "recorded", runId: ins.run_id, fingerprint };
    });
  }

  public async status(): Promise<Record<string, unknown>> {
    const sources = (await this.db.query(
      `SELECT s.source_id, s.source_class, s.enabled,
              vie.fi_source_rights_refusal(s.source_id, 'INGEST', clock_timestamp()) AS ingest_refusal,
              vie.fi_source_rights_refusal(s.source_id, 'DISPLAY_TITLE', clock_timestamp()) AS display_refusal,
              (SELECT max(version) FROM vie.fi_source_rights r WHERE r.source_id = s.source_id) AS rights_version,
              (SELECT row_to_json(x) FROM (SELECT run_id, status, refusal_reason, error_class, inserted_count, duplicate_count, rejected_count, started_at, finished_at
                 FROM vie.fi_ingestion_runs r WHERE r.source_id = s.source_id ORDER BY started_at DESC LIMIT 1) x) AS last_run
         FROM vie.fi_content_sources s ORDER BY s.source_id`)).rows;
    const counts = (await this.db.query(
      `SELECT (SELECT count(*) FROM vie.fi_source_observations)::int AS observations, (SELECT count(*) FROM vie.fi_events)::int AS events,
              (SELECT count(*) FROM vie.fi_assets WHERE identity_status = 'VERIFIED')::int AS verified_assets,
              (SELECT count(*) FROM vie.fi_asset_market_crosswalk WHERE verification_status = 'VERIFIED')::int AS crosswalks,
              (SELECT count(*) FROM vie.fi_surge_investigations)::int AS investigations`)).rows[0];
    return { label: "FUNDAMENTAL INTELLIGENCE — rights-gated; context only; causality NOT_ESTABLISHED", sources, counts };
  }
}
