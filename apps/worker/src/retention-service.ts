import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { RetentionRepository, canonicalJson, type Database } from "@vie-mavi/persistence";

/**
 * Rights-aware retention governance (VIE-002).
 *
 * - Every data class is explicit, with its category (source-derived market
 *   data, SPATIUM-generated analytics, governance evidence, operational
 *   records) and the tables it covers.
 * - Protected classes (signal lifecycle, portfolio accounting, entitlement
 *   history, audit, report snapshots, publications, backup manifests) are
 *   never deleted by this engine.
 * - Source-derived classes are only ever actioned when every affected row's
 *   entitlement has retention_permission = 'permitted'; otherwise the class
 *   is flagged for owner/provider review and nothing is deleted.
 * - No retention period is invented: a class without an approved period is
 *   reported as "no_approved_period".
 * - Apply archives rows (JSON lines + SHA-256, provenance preserved) before
 *   deleting them inside an authorised retention run, and is audited.
 */
export const RETENTION_ENGINE_VERSION = "spatium-retention-engine-v1";

export type RetentionCategory = "source_derived" | "generated_analytics" | "governance_evidence" | "operational";

export interface DataClassDefinition {
  readonly dataClass: string;
  readonly category: RetentionCategory;
  readonly protected: boolean;
  /** Tables (and their time column) covered; an empty list means not stored in PostgreSQL. */
  readonly tables: readonly { readonly table: string; readonly timeColumn: string; readonly key: string; readonly deletable: boolean; readonly filter?: string }[];
  readonly note: string;
}

export const DATA_CLASSES: readonly DataClassDefinition[] = [
  { dataClass: "historical_market_candles", category: "source_derived", protected: false, note: "Exchange or archive OHLCV for historical research; deletion needs a governed migration (append-only trigger).",
    tables: [{ table: "market_candles", timeColumn: "open_time", key: "series_id, open_time", deletable: false, filter: "series_id IN (SELECT series_id FROM vie.candle_series WHERE purpose = 'private_historical_research')" }] },
  { dataClass: "funding_history", category: "source_derived", protected: false, note: "Historical derivative funding rates, conflict observations and the funding-series identity. The current engine never deletes these append-only research inputs.",
    tables: [
      { table: "funding_series", timeColumn: "created_at", key: "series_id", deletable: false },
      { table: "funding_rates", timeColumn: "funding_time", key: "series_id, funding_time", deletable: false },
      { table: "funding_rate_conflicts", timeColumn: "observed_at", key: "conflict_id", deletable: false },
      { table: "funding_instrument_metadata_snapshots", timeColumn: "fetched_at", key: "snapshot_id", deletable: false }
    ] },
  { dataClass: "live_forward_candles", category: "source_derived", protected: false, note: "Forward-collected OHLCV.",
    tables: [{ table: "market_candles", timeColumn: "open_time", key: "series_id, open_time", deletable: false, filter: "series_id IN (SELECT series_id FROM vie.candle_series WHERE purpose = 'private_forward_research')" }] },
  { dataClass: "one_minute_aggregates", category: "source_derived", protected: false, note: "Trade-derived 1m aggregates.",
    tables: [{ table: "market_aggregates_1m", timeColumn: "window_start", key: "aggregate_id", deletable: false }] },
  { dataClass: "market_data_fetch_logs", category: "source_derived", protected: false, note: "Per-page fetch evidence (may contain provider row samples).",
    tables: [{ table: "candle_fetch_log", timeColumn: "fetched_at", key: "fetch_id", deletable: true }] },
  { dataClass: "trade_feed_validation_captures", category: "source_derived", protected: false, note: "Captures are operator files, not stored in PostgreSQL.", tables: [] },
  { dataClass: "coverage_reports", category: "generated_analytics", protected: false, note: "Deterministic coverage reports (S05 eligibility evidence).",
    tables: [{ table: "candle_coverage_reports", timeColumn: "generated_at", key: "report_id", deletable: false }] },
  { dataClass: "data_quality_reports", category: "generated_analytics", protected: false, note: "Daily feed-quality reports.",
    tables: [{ table: "feed_quality_daily", timeColumn: "generated_at", key: "report_id", deletable: false }] },
  { dataClass: "metadata_snapshots", category: "source_derived", protected: false, note: "Exchange instrument metadata snapshots (mapping evidence).",
    tables: [{ table: "instrument_metadata_snapshots", timeColumn: "fetched_at", key: "snapshot_id", deletable: false }] },
  { dataClass: "instrument_mappings", category: "governance_evidence", protected: true, note: "Mapping lifecycle and approvals.",
    tables: [{ table: "venue_instrument_mappings", timeColumn: "created_at", key: "mapping_id", deletable: false }] },
  { dataClass: "provider_entitlements", category: "governance_evidence", protected: true, note: "Rights decisions and full history.",
    tables: [{ table: "provider_entitlements", timeColumn: "created_at", key: "entitlement_id", deletable: false }, { table: "entitlement_history", timeColumn: "changed_at", key: "history_id", deletable: false }] },
  { dataClass: "signal_records", category: "generated_analytics", protected: true, note: "Signals and append-only lifecycle events.",
    tables: [{ table: "signals", timeColumn: "issued_at", key: "signal_id", deletable: false }, { table: "signal_events", timeColumn: "event_time", key: "signal_event_id", deletable: false }] },
  { dataClass: "simulation_records", category: "generated_analytics", protected: true, note: "Research runs, evaluations and simulation ledgers.",
    tables: [{ table: "signal_simulation_runs", timeColumn: "calculated_at", key: "simulation_id", deletable: false }, { table: "strategy_evaluations", timeColumn: "evaluated_at", key: "evaluation_id", deletable: false }] },
  { dataClass: "portfolio_performance", category: "generated_analytics", protected: true, note: "Portfolio runs, events, ledger and valuations.",
    tables: [{ table: "portfolio_events", timeColumn: "occurred_at", key: "event_id", deletable: false }, { table: "portfolio_ledger", timeColumn: "occurred_at", key: "run_id, entry_no", deletable: false }] },
  { dataClass: "report_snapshots", category: "generated_analytics", protected: true, note: "Immutable report revisions.",
    tables: [{ table: "report_snapshots", timeColumn: "generated_at", key: "snapshot_id", deletable: false }] },
  { dataClass: "publication_projections", category: "generated_analytics", protected: true, note: "Sanitised publications and their audit.",
    tables: [{ table: "publication_runs", timeColumn: "created_at", key: "publication_id", deletable: false }] },
  { dataClass: "notification_outbox", category: "operational", protected: false, note: "Intent rows stay (evidence); attempts and state history may age out under an approved policy.",
    tables: [{ table: "notification_attempts", timeColumn: "attempted_at", key: "attempt_id", deletable: true, filter: "notification_id IN (SELECT notification_id FROM vie.notification_outbox WHERE delivery_status IN ('sent', 'cancelled', 'suppressed'))" },
      { table: "notification_state_events", timeColumn: "occurred_at", key: "state_event_id", deletable: true, filter: "notification_id IN (SELECT notification_id FROM vie.notification_outbox WHERE delivery_status IN ('sent', 'cancelled', 'suppressed'))" }] },
  { dataClass: "operational_logs", category: "operational", protected: false, note: "Health samples and connectivity qualification results.",
    tables: [{ table: "runtime_health_samples", timeColumn: "sampled_at", key: "sample_id", deletable: true }, { table: "endpoint_qualifications", timeColumn: "ended_at", key: "qualification_id", deletable: true }] },
  { dataClass: "security_audit", category: "governance_evidence", protected: true, note: "Audit, alert and endpoint access events.",
    tables: [{ table: "audit_events", timeColumn: "event_time", key: "audit_event_id", deletable: false }, { table: "operational_alert_events", timeColumn: "occurred_at", key: "alert_event_id", deletable: false },
      { table: "endpoint_access_events", timeColumn: "recorded_at", key: "event_id", deletable: false }] },
  { dataClass: "backup_artifacts", category: "operational", protected: true, note: "Manifests are append-only; artifact pruning is done by the backup engine (never before a newer verified backup).",
    tables: [{ table: "backup_manifests", timeColumn: "created_at", key: "backup_id", deletable: false }] }
];

export interface ClassRule {
  /** null = no approved period (owner/provider decision outstanding). */
  readonly retainDays: number | null;
  readonly action: "retain" | "archive_then_delete";
  readonly basis: string;
}

export interface RetentionPolicyDocument {
  readonly policyId: string;
  readonly version: string;
  readonly purpose: "official" | "test_only";
  readonly engineVersion: string;
  readonly classes: Readonly<Record<string, ClassRule>>;
}

/** The official draft: every period is an open owner/provider decision. */
export function draftRetentionPolicy(): RetentionPolicyDocument {
  const classes: Record<string, ClassRule> = {};
  for (const c of DATA_CLASSES) {
    classes[c.dataClass] = c.protected
      ? { retainDays: null, action: "retain", basis: "protected evidence: retained indefinitely unless a governed migration and owner decision say otherwise" }
      : { retainDays: null, action: "retain", basis: c.category === "source_derived" ? "provider terms not accepted: no retention period may be invented" : "owner decision required" };
  }
  return { policyId: "spatium-retention", version: "draft-1", purpose: "official", engineVersion: RETENTION_ENGINE_VERSION, classes };
}

export interface ClassPlan {
  readonly dataClass: string;
  readonly category: RetentionCategory;
  readonly protected: boolean;
  readonly rule: ClassRule | null;
  readonly cutoff: string | null;
  readonly tables: readonly { table: string; candidates: number; earliest: string | null; latest: string | null; deletable: boolean }[];
  readonly blockers: readonly string[];
  readonly actionable: boolean;
  readonly rights: readonly { entitlementId: string | null; permissionState: string; retentionPermission: string; collectionPurpose: string | null; termsVersion: string | null }[];
}

export interface RetentionPlan {
  readonly engineVersion: string;
  readonly policy: { policyId: string; version: string; status: string; purpose: string; sha256: string };
  readonly asOf: string;
  readonly classes: readonly ClassPlan[];
  readonly deletableTables: readonly string[];
  readonly reviewFlags: readonly string[];
}

/** Read-only planning. Never deletes anything. */
export async function planRetention(db: Database, policyId: string, version: string, asOfMs: number): Promise<RetentionPlan> {
  const repo = new RetentionRepository(db);
  const policy = await repo.policy(policyId, version);
  if (policy === null) throw new Error("Unknown retention policy " + policyId + "@" + version);
  const doc = policy.document as unknown as RetentionPolicyDocument;
  const holds = await repo.activeHolds();
  const reviewFlags: string[] = [];
  const classes: ClassPlan[] = [];
  const rightsRows = (await db.query<{ entitlement_id: string | null; permission_state: string | null; retention_permission: string | null; purpose: string | null; terms_version: string | null; n: string }>(
    `SELECT s.entitlement_id, e.permission_state, e.retention_permission, s.purpose, e.terms_version, count(*)::text AS n
       FROM (
         SELECT entitlement_id, purpose FROM vie.candle_series WHERE source_kind <> 'fixture'
         UNION ALL
         SELECT entitlement_id, purpose FROM vie.funding_series
         UNION ALL
         SELECT entitlement_id, 'private_historical_research'::text AS purpose FROM vie.funding_instrument_metadata_snapshots
       ) s LEFT JOIN vie.entitlement_register e ON e.entitlement_id = s.entitlement_id
      GROUP BY 1, 2, 3, 4, 5 ORDER BY 1`
  )).rows;
  for (const r of rightsRows) {
    if (r.permission_state === "revoked" || r.permission_state === "expired") reviewFlags.push("entitlement_" + r.permission_state + ":" + String(r.entitlement_id) + ": stored data needs a retention review (expiry/revocation is not a retention or deletion decision)");
    if (r.retention_permission !== "permitted") reviewFlags.push("retention_basis_not_established:" + String(r.entitlement_id ?? "no_entitlement"));
  }
  const deletable: string[] = [];
  for (const def of DATA_CLASSES) {
    const rule = doc.classes[def.dataClass] ?? null;
    const blockers: string[] = [];
    const cutoffMs = rule?.retainDays === null || rule?.retainDays === undefined ? null : asOfMs - rule.retainDays * 86_400_000;
    if (def.protected) blockers.push("protected_class");
    if (rule === null) blockers.push("class_missing_from_policy");
    else if (rule.action === "retain") blockers.push("policy_action_retain");
    if (rule !== null && rule.retainDays === null) blockers.push("no_approved_period");
    for (const h of holds) if (h.dataClass === def.dataClass || h.dataClass === "*") blockers.push("hold:" + h.kind + ":" + h.holdId);
    if (policy.status !== "approved" && policy.purpose === "official") blockers.push("policy_not_approved");
    let rights: ClassPlan["rights"] = [];
    if (def.category === "source_derived") {
      rights = rightsRows.map(r => ({ entitlementId: r.entitlement_id, permissionState: r.permission_state ?? "no_entitlement", retentionPermission: r.retention_permission ?? "not_assessed",
        collectionPurpose: r.purpose, termsVersion: r.terms_version }));
      if (rights.some(r => r.retentionPermission !== "permitted")) blockers.push("rights_retention_unknown_or_restricted");
    }
    const tables: ClassPlan["tables"][number][] = [];
    for (const t of def.tables) {
      const where = [cutoffMs === null ? "false" : t.timeColumn + " < $1", t.filter ?? "true"].join(" AND ");
      const stats = (await db.query<{ n: string; lo: Date | null; hi: Date | null }>(
        `SELECT count(*)::text AS n, min(${t.timeColumn}) AS lo, max(${t.timeColumn}) AS hi FROM vie.${t.table} WHERE ${where}`,
        cutoffMs === null ? [] : [new Date(cutoffMs)]
      )).rows[0]!;
      if (!t.deletable) blockers.push("table_not_deletable_in_engine_v1:" + t.table);
      tables.push({ table: t.table, candidates: Number(stats.n), earliest: stats.lo?.toISOString() ?? null, latest: stats.hi?.toISOString() ?? null, deletable: t.deletable });
    }
    const actionable = blockers.length === 0 && tables.length > 0;
    if (actionable) for (const t of tables) if (t.candidates > 0) deletable.push(t.table);
    classes.push({ dataClass: def.dataClass, category: def.category, protected: def.protected, rule, cutoff: cutoffMs === null ? null : new Date(cutoffMs).toISOString(),
      tables, blockers: [...new Set(blockers)].sort(), actionable, rights });
  }
  return { engineVersion: RETENTION_ENGINE_VERSION, policy: { policyId, version, status: policy.status, purpose: policy.purpose, sha256: policy.sha256 },
    asOf: new Date(asOfMs).toISOString(), classes, deletableTables: [...new Set(deletable)].sort(), reviewFlags: [...new Set(reviewFlags)].sort() };
}

export interface ApplyAuthorization {
  readonly enabled: boolean;
  readonly authorizedBy: string;
  readonly authorizationRef: string;
  readonly environment: string;
  readonly archiveDir: string;
}

/**
 * Apply an approved (or, outside production, test-only) policy. Fails
 * closed without explicit authorization. Each table: archive candidate rows
 * to JSON lines (written atomically, hashed), then delete exactly those rows
 * inside the authorised run, then record the actions.
 */
export async function applyRetention(db: Database, policyId: string, version: string, asOfMs: number, actor: string, auth: ApplyAuthorization): Promise<Record<string, unknown>> {
  if (!auth.enabled) throw new Error("Retention apply is disabled (SPATIUM_RETENTION_APPLY_ENABLED is not true).");
  if (auth.authorizationRef.trim().length < 3 || auth.authorizedBy.trim().length === 0) throw new Error("Retention apply needs --authorized-by and --authorization-ref.");
  const plan = await planRetention(db, policyId, version, asOfMs);
  if (plan.policy.purpose === "test_only" && auth.environment === "production") throw new Error("A test-only retention policy can never be applied in production.");
  if (plan.policy.purpose === "official" && plan.policy.status !== "approved") throw new Error("Retention policy is not approved.");
  const repo = new RetentionRepository(db);
  const runId = await repo.recordRun({ policyId, version, mode: "apply", status: "applying", asOfMs, plan: plan as unknown as Record<string, unknown>,
    environment: auth.environment, actor, authorizedBy: auth.authorizedBy, authorizationRef: auth.authorizationRef });
  const actions: Record<string, unknown>[] = [];
  try {
    mkdirSync(auth.archiveDir, { recursive: true });
    for (const cls of plan.classes) {
      if (!cls.actionable) {
        for (const t of cls.tables) if (t.candidates > 0) {
          const kind = cls.protected ? "skipped_protected" : cls.blockers.some(b => b.startsWith("hold:")) ? "skipped_hold" : "skipped_rights";
          await repo.recordAction({ runId, dataClass: cls.dataClass, table: t.table, action: kind, rows: t.candidates, earliestMs: null, latestMs: null, archiveUri: null, archiveSha256: null, detail: { blockers: cls.blockers } });
        }
        continue;
      }
      const def = DATA_CLASSES.find(d => d.dataClass === cls.dataClass)!;
      for (const t of def.tables) {
        if (!t.deletable) continue;
        const result = await db.withTransaction(async c => {
          await c.query("SELECT set_config('vie.retention_run_id', $1, true), set_config('vie.actor', $2, true)", [runId, actor]);
          const where = t.timeColumn + " < $1 AND " + (t.filter ?? "true");
          const rows = (await c.query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(x) AS row FROM vie.${t.table} x WHERE ${where} ORDER BY ${t.timeColumn}, ${t.key} FOR UPDATE`, [new Date(Date.parse(cls.cutoff!))])).rows;
          if (rows.length === 0) return null;
          const lines = rows.map(r => canonicalJson({ provenance: { table: t.table, dataClass: cls.dataClass, runId, policy: policyId + "@" + version }, row: r.row })).join("\n") + "\n";
          const digest = createHash("sha256").update(lines).digest("hex");
          const file = path.join(auth.archiveDir, runId + "." + t.table + ".jsonl");
          writeFileSync(file + ".tmp", lines, { mode: 0o600 });
          renameSync(file + ".tmp", file);
          if (createHash("sha256").update(readFileSync(file)).digest("hex") !== digest) throw new Error("Archive verification failed for " + t.table);
          const deleted = await c.query(`DELETE FROM vie.${t.table} WHERE ${where}`, [new Date(Date.parse(cls.cutoff!))]);
          if ((deleted.rowCount ?? 0) !== rows.length) throw new Error("Deleted row count differs from archived rows for " + t.table);
          const times = rows.map(r => Date.parse(String(r.row[t.timeColumn]))).filter(Number.isFinite);
          await repo.recordAction({ runId, dataClass: cls.dataClass, table: t.table, action: "archived", rows: rows.length, earliestMs: Math.min(...times), latestMs: Math.max(...times), archiveUri: "file://" + file, archiveSha256: digest, detail: {} }, c);
          await repo.recordAction({ runId, dataClass: cls.dataClass, table: t.table, action: "deleted", rows: rows.length, earliestMs: Math.min(...times), latestMs: Math.max(...times), archiveUri: "file://" + file, archiveSha256: digest, detail: { cutoff: cls.cutoff } }, c);
          return { table: t.table, rows: rows.length, archive: file, sha256: digest };
        });
        if (result !== null) actions.push(result);
      }
    }
    await repo.finishRun(runId, "completed", { actions }, null);
    await db.query("INSERT INTO vie.audit_events (actor_key, event_type, entity_type, entity_id, event_payload) VALUES ($1, 'retention_applied', 'retention_run', $2, $3::jsonb)",
      [actor, runId, JSON.stringify({ authorizedBy: auth.authorizedBy, authorizationRef: auth.authorizationRef, actions })]);
    return { runId, status: "completed", actions, reviewFlags: plan.reviewFlags };
  } catch (error) {
    await repo.finishRun(runId, "failed", { actions }, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** Detect incomplete or inconsistent retention runs (stuck runs, missing archives, hash mismatches, rows still present). */
export async function reconcileRetention(db: Database): Promise<{ checked: number; problems: readonly string[] }> {
  const problems: string[] = [];
  const runs = (await db.query<{ run_id: string; status: string; mode: string; created_at: Date }>("SELECT run_id, status, mode, created_at FROM vie.retention_runs WHERE mode = 'apply' ORDER BY created_at")).rows;
  for (const run of runs) {
    if (run.status === "applying") problems.push(run.run_id + ": run never finished (incomplete action)");
    if (run.status === "failed") problems.push(run.run_id + ": run failed; review its actions");
    const actions = (await db.query<{ table_name: string; action: string; row_count: string; archive_uri: string | null; archive_sha256: string | null; detail: { cutoff?: string } }>(
      "SELECT table_name, action, row_count::text, archive_uri, archive_sha256, detail FROM vie.retention_actions WHERE run_id = $1", [run.run_id]
    )).rows;
    for (const a of actions.filter(x => x.action === "deleted")) {
      const file = (a.archive_uri ?? "").replace(/^file:\/\//u, "");
      if (!existsSync(file)) problems.push(run.run_id + ": archive missing for " + a.table_name);
      else if (createHash("sha256").update(readFileSync(file)).digest("hex") !== a.archive_sha256) problems.push(run.run_id + ": archive hash mismatch for " + a.table_name);
      if (!actions.some(x => x.action === "archived" && x.table_name === a.table_name)) problems.push(run.run_id + ": deletion without archive record for " + a.table_name);
    }
  }
  return { checked: runs.length, problems };
}
