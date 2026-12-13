import type { Venue, ProductType } from "@vie-mavi/domain";
import type pg from "pg";
import type { Database, Queryable } from "./database.js";

/**
 * Market-data rights register enforcement and qualification evidence
 * (migration 006). Nothing here approves anything by itself: approvals are
 * recorded by the owner with full evidence, and the database refuses
 * collection whenever the matching entitlement is absent, pending, expired,
 * revoked, overdue for review or out of scope.
 */

export type Permission = "permitted" | "not_permitted" | "pending_terms_review" | "pending_written_clarification" | "owner_acceptance_required" | "not_assessed";
export type RightsStatus = "unknown" | "pending" | "pending_terms_review" | "pending_written_clarification" | "owner_acceptance_required"
  | "approved" | "restricted" | "rejected" | "suspended" | "expired" | "revoked";
export type AccessChannel = "public_rest" | "public_websocket" | "public_websocket_and_rest" | "archive_download";
export type Purpose = "private_historical_research" | "private_forward_research" | "internal_derivation" | "internal_display" | "third_party_display" | "commercial_use";
export type Dataset = "klines" | "trades" | "risk_limits" | "funding_history" | "fee_schedule";
export type CollectionMode = "historical" | "forward";

export const PERMISSION_KEYS = [
  "storage", "retention", "historicalBacktesting", "forwardResearch", "internalSignal", "derivedData", "internalDisplay",
  "thirdPartyDisplay", "redistribution", "commercialUse", "serviceMonitoring"
] as const;
export type PermissionKey = typeof PERMISSION_KEYS[number];
export type Permissions = { readonly [K in PermissionKey]: Permission };

const PERMISSION_COLUMNS: { readonly [K in PermissionKey]: string } = {
  storage: "storage_permission", retention: "retention_permission", historicalBacktesting: "historical_backtesting_permission",
  forwardResearch: "forward_research_permission", internalSignal: "internal_signal_permission", derivedData: "derived_data_permission",
  internalDisplay: "internal_display_permission", thirdPartyDisplay: "third_party_display_permission", redistribution: "redistribution_permission",
  commercialUse: "commercial_use_permission", serviceMonitoring: "service_monitoring_permission"
};

export interface EntitlementInput {
  readonly provider: string;
  readonly legalEntity: string | null;
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly dataset: Dataset;
  readonly dataType: string;
  readonly accessChannel: AccessChannel;
  readonly endpoint: string;
  readonly purpose: Purpose;
  readonly territoryCode: string;
  readonly termsVersion: string;
  readonly termsDocument: string | null;
  readonly termsEffectiveAtMs: number | null;
  readonly termsRetrievedAtMs: number | null;
  readonly documentHash: string | null;
  readonly relevantClauses: readonly { readonly clause: string; readonly summary: string }[];
  readonly registerSourceId: string;
  readonly status: RightsStatus;
  readonly permissions: Permissions;
  readonly territorialConstraints: string | null;
  readonly attributionObligations: string | null;
  readonly clarificationRequired: string | null;
  readonly evidenceUri: string | null;
  readonly reviewer: string | null;
  readonly reviewedAtMs: number | null;
  readonly reviewDueAtMs: number | null;
  readonly effectiveAtMs: number | null;
  readonly expiresAtMs: number | null;
  readonly notes: string | null;
}

export class RightsRepository {
  public constructor(private readonly db: Database) {}

  /** Record where VIE operates (append-only; the latest row is current). */
  public async recordOperatingProfile(input: { territoryCode: string; locationLabel: string; locationKind: "owner_local" | "cloud_region" | "ci" | "test"; recordedBy: string }): Promise<void> {
    await this.db.query(
      "INSERT INTO vie.operating_profiles (territory_code, location_label, location_kind, purpose, recorded_by) VALUES ($1, $2, $3, 'private_research', $4)",
      [input.territoryCode, input.locationLabel, input.locationKind, input.recordedBy]
    );
  }

  public async currentTerritory(): Promise<string | null> {
    return (await this.db.query<{ t: string | null }>("SELECT vie.current_territory() AS t")).rows[0]?.t ?? null;
  }

  /** Record one granular entitlement decision (a new row; scope is immutable). */
  public async record(input: EntitlementInput): Promise<string> {
    const permissionColumns = PERMISSION_KEYS.map(k => PERMISSION_COLUMNS[k]);
    const base = [input.provider, input.legalEntity, input.venue, input.productType, input.dataset, input.dataType, input.accessChannel, input.endpoint,
      input.purpose, input.territoryCode, input.termsVersion, input.termsDocument, ms(input.termsEffectiveAtMs), ms(input.termsRetrievedAtMs),
      input.documentHash, JSON.stringify(input.relevantClauses), input.registerSourceId, input.status, input.territorialConstraints,
      input.attributionObligations, input.clarificationRequired, input.evidenceUri, input.reviewer, ms(input.reviewedAtMs), ms(input.reviewDueAtMs),
      ms(input.effectiveAtMs), ms(input.expiresAtMs), input.notes];
    const values = [...base, ...PERMISSION_KEYS.map(k => input.permissions[k])];
    const placeholders = values.map((_, i) => (i === 15 ? "$16::jsonb" : "$" + (i + 1))).join(",");
    const row = (await this.db.query<{ entitlement_id: string }>(
      `INSERT INTO vie.provider_entitlements (provider, legal_entity, venue, product_type, dataset, data_type, access_channel, endpoint, purpose, territory_code,
         terms_version, terms_document, terms_effective_at, terms_retrieved_at, document_hash, relevant_clauses, register_source_id, rights_status,
         territorial_constraints, attribution_obligations, clarification_required, evidence_uri, reviewer, reviewed_at, review_due_at, effective_at,
         expires_at, review_notes, ${permissionColumns.join(", ")})
       VALUES (${placeholders}) RETURNING entitlement_id`,
      values
    )).rows[0]!;
    return row.entitlement_id;
  }

  /**
   * Record an owner decision on an existing entitlement row (scope stays
   * immutable; the database keeps the full history). An approval must carry
   * the reviewer, retrieved terms, review date, storage permission and the
   * purpose-specific permission — the database refuses it otherwise.
   */
  public async decide(input: {
    entitlementId: string; status: RightsStatus; reviewer: string; reviewDueAtMs: number | null; evidenceUri: string | null;
    termsRetrievedAtMs: number | null; termsDocument: string | null; documentHash?: string | null;
    permissions?: Partial<Permissions>; clarification?: string | null; note: string;
  }): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [input.entitlementId, input.status, input.reviewer, ms(input.reviewDueAtMs), input.evidenceUri,
      ms(input.termsRetrievedAtMs), input.termsDocument, input.note, input.documentHash ?? null, input.clarification ?? null];
    for (const key of PERMISSION_KEYS) {
      const value = input.permissions?.[key];
      if (value !== undefined) {
        params.push(value);
        sets.push(PERMISSION_COLUMNS[key] + " = $" + params.length);
      }
    }
    const result = await this.db.query(
      `UPDATE vie.provider_entitlements SET rights_status = $2, reviewer = $3, review_due_at = coalesce($4, review_due_at),
              evidence_uri = coalesce($5, evidence_uri), terms_retrieved_at = coalesce($6, terms_retrieved_at), terms_document = coalesce($7, terms_document),
              document_hash = coalesce($9, document_hash), clarification_required = coalesce($10, clarification_required),
              reviewed_at = now(), review_notes = coalesce(review_notes || E'\n', '') || $8,
              -- 017: an approval recorded here rests on a terms review; it replaces any earlier owner risk acceptance.
              approval_basis = CASE WHEN $2 = 'approved' THEN 'terms_review' ELSE approval_basis END,
              risk_accepted_by = CASE WHEN $2 = 'approved' THEN NULL ELSE risk_accepted_by END,
              risk_accepted_at = CASE WHEN $2 = 'approved' THEN NULL ELSE risk_accepted_at END,
              risk_statement = CASE WHEN $2 = 'approved' THEN NULL ELSE risk_statement END${sets.length > 0 ? ", " + sets.join(", ") : ""}
        WHERE entitlement_id = $1`,
      params
    );
    if ((result.rowCount ?? 0) !== 1) throw new Error("Unknown entitlement " + input.entitlementId);
  }

  /**
   * Record the owner's acceptance of risk for a scanner source (migration 017): an approval that rests on the
   * owner's written decision, NOT on a review of the provider's terms, and is recorded and shown as such. The
   * database limits it to binance/bybit klines public_rest for private_forward_research, internal_display or
   * third_party_display, and only the database owner may call it.
   */
  public async acceptOwnerRisk(input: { entitlementId: string; owner: string; statement: string; reviewDueDays: number; actor: string; evidenceUri: string }): Promise<Record<string, unknown>> {
    return (await this.db.query<{ r: Record<string, unknown> }>(
      "SELECT vie.accept_owner_risk($1, $2, $3, $4, $5, $6) AS r",
      [input.entitlementId, input.owner, input.statement, input.reviewDueDays, input.actor, input.evidenceUri]
    )).rows[0]!.r;
  }

  /** Change a decision's status (e.g. revoke, suspend, expire). History is kept by the database. */
  public async setStatus(entitlementId: string, status: RightsStatus, note: string): Promise<void> {
    const result = await this.db.query(
      "UPDATE vie.provider_entitlements SET rights_status = $2, review_notes = coalesce(review_notes || E'\\n', '') || $3 WHERE entitlement_id = $1",
      [entitlementId, status, note]
    );
    if ((result.rowCount ?? 0) !== 1) throw new Error("Unknown entitlement " + entitlementId);
  }

  public async history(entitlementId: string): Promise<readonly { operation: string; status: string; changedAt: string }[]> {
    const rows = (await this.db.query<{ operation: string; status: string; changed_at: Date }>(
      "SELECT operation, row_after->>'rights_status' AS status, changed_at FROM vie.entitlement_history WHERE entitlement_id = $1 ORDER BY history_id",
      [entitlementId]
    )).rows;
    return rows.map(r => ({ operation: r.operation, status: r.status, changedAt: r.changed_at.toISOString() }));
  }

  /** NULL when permitted, otherwise the database's refusal reason. */
  public async refusal(entitlementId: string | null, scope: { venue: Venue; productType: ProductType; dataset: Dataset; channel: AccessChannel; purpose: Purpose }, atMs: number, c: Queryable = this.db): Promise<string | null> {
    return (await c.query<{ r: string | null }>(
      "SELECT vie.entitlement_refusal($1, $2, $3, $4, $5, $6, $7) AS r",
      [entitlementId, scope.venue, scope.productType, scope.dataset, scope.channel, scope.purpose, new Date(atMs)]
    )).rows[0]?.r ?? "unknown";
  }

  /** Why a candle series may not be collected in this mode right now (NULL = permitted). */
  public async seriesCollectionRefusal(seriesId: string, mode: CollectionMode, atMs: number): Promise<string | null> {
    const row = (await this.db.query<{ r: string | null }>("SELECT vie.series_collection_refusal($1, $2, $3) AS r", [seriesId, mode, new Date(atMs)])).rows[0];
    return row === undefined ? "unknown" : row.r;
  }

  /**
   * Record a provider's written clarification (the correspondence itself is
   * stored by the owner outside the database; this keeps its reference).
   * It does not approve anything: the owner still records a decision.
   */
  public async recordWrittenClarification(entitlementId: string, reference: string, receivedAtMs: number, summary: string): Promise<void> {
    const result = await this.db.query(
      `UPDATE vie.provider_entitlements SET written_clarification_ref = $2, written_clarification_at = $3,
              review_notes = coalesce(review_notes || E'\n', '') || $4 WHERE entitlement_id = $1`,
      [entitlementId, reference, new Date(receivedAtMs), "Written clarification " + reference + ": " + summary]
    );
    if ((result.rowCount ?? 0) !== 1) throw new Error("Unknown entitlement " + entitlementId);
  }

  /** Rights snapshot rows for the provider activity policy. */
  public async sourceSnapshots(): Promise<readonly {
    provider: string; venue: string; productType: string; dataset: string; accessChannel: string; purpose: string; rightsStatus: string;
    serviceMonitoringPermission: string; writtenClarificationEvidence: string | null; reviewDueAtMs: number | null; expiresAtMs: number | null;
  }[]> {
    const rows = (await this.db.query<{ provider: string; venue: string; product_type: string; dataset: string; access_channel: string; purpose: string;
      rights_status: string; service_monitoring_permission: string; written_clarification_ref: string | null; review_due_at: Date | null; expires_at: Date | null }>(
      `SELECT provider, venue, product_type, dataset, access_channel, purpose, rights_status, service_monitoring_permission, written_clarification_ref,
              review_due_at, expires_at FROM vie.provider_entitlements`
    )).rows;
    return rows.map(r => ({
      provider: r.provider, venue: r.venue, productType: r.product_type, dataset: r.dataset, accessChannel: r.access_channel, purpose: r.purpose,
      rightsStatus: r.rights_status, serviceMonitoringPermission: r.service_monitoring_permission, writtenClarificationEvidence: r.written_clarification_ref,
      reviewDueAtMs: r.review_due_at?.getTime() ?? null, expiresAtMs: r.expires_at?.getTime() ?? null
    }));
  }

  public async get(entitlementId: string): Promise<Record<string, unknown> | null> {
    return (await this.db.query("SELECT * FROM vie.entitlement_register WHERE entitlement_id = $1", [entitlementId])).rows[0] ?? null;
  }

  public async publicationRefusal(seriesId: string): Promise<string | null> {
    // NULL from the database means "no refusal"; only a missing row is unknown (previously NULL was also turned
    // into "unknown", which refused every production publication).
    const row = (await this.db.query<{ r: string | null }>("SELECT vie.series_publication_refusal($1) AS r", [seriesId])).rows[0];
    return row === undefined ? "unknown" : row.r;
  }

  public async list(): Promise<readonly Record<string, unknown>[]> {
    return (await this.db.query(
      `SELECT entitlement_id, register_source_id, provider, legal_entity, venue, product_type, dataset, data_type, access_channel, endpoint, purpose,
              territory_code, terms_version, terms_document, terms_retrieved_at, rights_status, permission_state, written_clarification_ref,
              ${PERMISSION_KEYS.map(k => PERMISSION_COLUMNS[k]).join(", ")}, clarification_required, reviewer, review_due_at, expires_at,
              approval_basis, risk_accepted_by, risk_accepted_at
         FROM vie.entitlement_register ORDER BY register_source_id NULLS LAST, created_at`
    )).rows;
  }
}

function ms(value: number | null): Date | null {
  return value === null ? null : new Date(value);
}

export interface FetchEvidence {
  readonly seriesId: string;
  readonly endpoint: string;
  readonly requestedStartMs: number;
  readonly pageLimit: number;
  readonly fetchedAtMs: number;
  readonly rowsReceived: number;
  readonly closedRows: number;
  readonly openRowsSkipped: number;
  readonly invalidRows: number;
  readonly outOfOrderRows: number;
  readonly duplicateRowsInPage: number;
  readonly inserted: number;
  readonly identicalDuplicates: number;
  readonly conflicts: number;
  readonly rejected: number;
  readonly pageContentHash: string;
  readonly invalidSamples: readonly unknown[];
}

export class QualificationRepository {
  public constructor(private readonly db: Database) {}

  public async recordFetch(e: FetchEvidence, c: Queryable = this.db): Promise<void> {
    await c.query(
      `INSERT INTO vie.candle_fetch_log (series_id, endpoint, requested_start, page_limit, fetched_at, rows_received, closed_rows, open_rows_skipped,
         invalid_rows, out_of_order_rows, duplicate_rows_in_page, inserted, identical_duplicates, conflicts, rejected, page_content_hash, invalid_samples)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb)`,
      [e.seriesId, e.endpoint, new Date(e.requestedStartMs), e.pageLimit, new Date(e.fetchedAtMs), e.rowsReceived, e.closedRows, e.openRowsSkipped,
        e.invalidRows, e.outOfOrderRows, e.duplicateRowsInPage, e.inserted, e.identicalDuplicates, e.conflicts, e.rejected, e.pageContentHash,
        JSON.stringify(e.invalidSamples.slice(0, 20))]
    );
  }

  public async fetchTotals(seriesId: string): Promise<{ pages: number; received: number; invalid: number; outOfOrder: number; duplicatesInPages: number; openSkipped: number; identical: number; conflicts: number; rejected: number }> {
    const r = (await this.db.query<Record<string, string>>(
      `SELECT count(*)::text AS pages, coalesce(sum(rows_received),0)::text AS received, coalesce(sum(invalid_rows),0)::text AS invalid,
              coalesce(sum(out_of_order_rows),0)::text AS out_of_order, coalesce(sum(duplicate_rows_in_page),0)::text AS dup,
              coalesce(sum(open_rows_skipped),0)::text AS open, coalesce(sum(identical_duplicates),0)::text AS identical,
              coalesce(sum(conflicts),0)::text AS conflicts, coalesce(sum(rejected),0)::text AS rejected
         FROM vie.candle_fetch_log WHERE series_id = $1`, [seriesId]
    )).rows[0]!;
    return {
      pages: Number(r["pages"]), received: Number(r["received"]), invalid: Number(r["invalid"]), outOfOrder: Number(r["out_of_order"]),
      duplicatesInPages: Number(r["dup"]), openSkipped: Number(r["open"]), identical: Number(r["identical"]), conflicts: Number(r["conflicts"]), rejected: Number(r["rejected"])
    };
  }

  /** Record that an origin answered with a block/ban (never retried until an operator clears it). */
  public async recordEndpointEvent(input: { origin: string; event: "blocked" | "cleared"; httpStatus: number | null; reason: string; locationLabel: string | null; recordedBy: string }): Promise<void> {
    await this.db.query(
      "INSERT INTO vie.endpoint_access_events (origin, event, http_status, reason, location_label, recorded_by) VALUES ($1, $2, $3, $4, $5, $6)",
      [input.origin, input.event, input.httpStatus, input.reason, input.locationLabel, input.recordedBy]
    );
  }

  public async endpointBlockReason(origin: string): Promise<string | null> {
    return (await this.db.query<{ r: string | null }>("SELECT vie.endpoint_block_reason($1) AS r", [origin])).rows[0]?.r ?? null;
  }

  public async saveQualificationRun(runId: string, locationLabel: string, locationKind: string, results: readonly { endpointKey: string; url: string; outcome: string; startedAtMs: number; endedAtMs: number; result: Record<string, unknown> }[]): Promise<number> {
    let inserted = 0;
    for (const r of results) {
      const res = await this.db.query(
        `INSERT INTO vie.endpoint_qualifications (run_id, location_label, location_kind, endpoint_key, url, outcome, result, started_at, ended_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9) ON CONFLICT (run_id, endpoint_key) DO NOTHING`,
        [runId, locationLabel, locationKind, r.endpointKey, r.url, r.outcome, JSON.stringify(r.result), new Date(r.startedAtMs), new Date(r.endedAtMs)]
      );
      inserted += res.rowCount ?? 0;
    }
    return inserted;
  }

  public async saveCoverageReport(input: { seriesId: string; reportVersion: string; asOfMs: number; integrityStatus: "pass" | "fail"; dataClass: string; dataSnapshotHash: string; report: unknown; reportHash: string }): Promise<{ reportId: string; status: "created" | "existing" }> {
    const existing = (await this.db.query<{ report_id: string }>(
      "SELECT report_id FROM vie.candle_coverage_reports WHERE series_id = $1 AND report_hash = $2", [input.seriesId, input.reportHash]
    )).rows[0];
    if (existing !== undefined) return { reportId: existing.report_id, status: "existing" };
    const row = (await this.db.query<{ report_id: string }>(
      `INSERT INTO vie.candle_coverage_reports (series_id, report_version, as_of, integrity_status, data_class, data_snapshot_hash, report, report_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) RETURNING report_id`,
      [input.seriesId, input.reportVersion, new Date(input.asOfMs), input.integrityStatus, input.dataClass, input.dataSnapshotHash, JSON.stringify(input.report), input.reportHash]
    )).rows[0]!;
    return { reportId: row.report_id, status: "created" };
  }

  public async latestCoverageReport(seriesId: string): Promise<{ reportId: string; integrityStatus: string; dataSnapshotHash: string; report: Record<string, unknown> } | null> {
    const row = (await this.db.query<{ report_id: string; integrity_status: string; data_snapshot_hash: string; report: Record<string, unknown> }>(
      "SELECT report_id, integrity_status, data_snapshot_hash, report FROM vie.candle_coverage_reports WHERE series_id = $1 ORDER BY generated_at DESC, report_id DESC LIMIT 1",
      [seriesId]
    )).rows[0];
    return row === undefined ? null : { reportId: row.report_id, integrityStatus: row.integrity_status, dataSnapshotHash: row.data_snapshot_hash, report: row.report };
  }

  public async saveHealthSample(input: { sampledAtMs: number; locationLabel: string; mode: string; sample: Record<string, unknown> }): Promise<void> {
    await this.db.query(
      "INSERT INTO vie.runtime_health_samples (sampled_at, location_label, mode, sample) VALUES ($1, $2, $3, $4::jsonb)",
      [new Date(input.sampledAtMs), input.locationLabel, input.mode, JSON.stringify(input.sample)]
    );
  }

  public async saveDailyReport(input: { reportDate: string; reportVersion: string; report: unknown; reportHash: string }): Promise<"created" | "existing"> {
    const res = await this.db.query(
      `INSERT INTO vie.feed_quality_daily (report_date, report_version, report, report_hash) VALUES ($1::date, $2, $3::jsonb, $4)
       ON CONFLICT (report_date, report_hash) DO NOTHING`,
      [input.reportDate, input.reportVersion, JSON.stringify(input.report), input.reportHash]
    );
    return (res.rowCount ?? 0) === 1 ? "created" : "existing";
  }

  /** Record the single permitted final out-of-sample evaluation; a second attempt is refused. */
  public async claimOutOfSample(input: { protocolHash: string; seriesId: string; runKey: string; configHash: string; evaluatedBy: string }, c?: pg.PoolClient): Promise<void> {
    try {
      const target: Queryable = c ?? this.db;
      await target.query(
        "INSERT INTO vie.protocol_oos_evaluations (protocol_hash, series_id, run_key, config_hash, evaluated_by) VALUES ($1, $2, $3, $4, $5)",
        [input.protocolHash, input.seriesId, input.runKey, input.configHash, input.evaluatedBy]
      );
    } catch (error) {
      if (error instanceof Error && /duplicate key/.test(error.message)) {
        throw new Error("The final out-of-sample evaluation for this protocol and series has already been run; it is one-shot.");
      }
      throw error;
    }
  }
}
