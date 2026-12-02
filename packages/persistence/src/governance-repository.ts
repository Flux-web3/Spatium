import { createHash } from "node:crypto";
import type pg from "pg";
import type { Database, Queryable } from "./database.js";

/** Retention policies, holds, runs and actions; backup jobs, manifests and restore tests (migration 007). */
function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v !== null && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : v));
}

export class GovernanceConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "GovernanceConflictError";
  }
}

export class RetentionRepository {
  public constructor(private readonly db: Database) {}

  public async registerPolicy(policyId: string, version: string, document: Record<string, unknown>, purpose: "official" | "test_only", actor: string): Promise<"created" | "existing"> {
    const hash = sha256(canonicalJson(document));
    const existing = (await this.db.query<{ document_sha256: string }>(
      "SELECT document_sha256 FROM vie.retention_policies WHERE policy_id = $1 AND policy_version = $2", [policyId, version]
    )).rows[0];
    if (existing !== undefined) {
      if (existing.document_sha256 !== hash) throw new GovernanceConflictError("Retention policy " + policyId + "@" + version + " exists with different content.");
      return "existing";
    }
    await this.db.query(
      "INSERT INTO vie.retention_policies (policy_id, policy_version, document, document_sha256, purpose, registered_by) VALUES ($1, $2, $3::jsonb, $4, $5, $6)",
      [policyId, version, canonicalJson(document), hash, purpose, actor]
    );
    return "created";
  }

  public async approvePolicy(policyId: string, version: string, approver: string): Promise<void> {
    const r = await this.db.query(
      `UPDATE vie.retention_policies SET status = 'approved', approved_by = $3, approved_at = now() WHERE policy_id = $1 AND policy_version = $2 AND status = 'draft'`,
      [policyId, version, approver]
    );
    if ((r.rowCount ?? 0) !== 1) throw new GovernanceConflictError("Policy is not a draft or does not exist.");
  }

  public async policy(policyId: string, version: string): Promise<{ document: Record<string, unknown>; status: string; purpose: string; sha256: string } | null> {
    const r = (await this.db.query<{ document: Record<string, unknown>; status: string; purpose: string; document_sha256: string }>(
      "SELECT document, status, purpose, document_sha256 FROM vie.retention_policies WHERE policy_id = $1 AND policy_version = $2", [policyId, version]
    )).rows[0];
    return r === undefined ? null : { document: r.document, status: r.status, purpose: r.purpose, sha256: r.document_sha256 };
  }

  public async policies(): Promise<readonly Record<string, unknown>[]> {
    return (await this.db.query("SELECT policy_id, policy_version, purpose, status, document_sha256, approved_by, approved_at, registered_at FROM vie.retention_policies ORDER BY registered_at")).rows;
  }

  public async addHold(dataClass: string, kind: "legal" | "rights_review" | "investigation" | "owner", reason: string, actor: string, scope: Record<string, unknown> = {}): Promise<string> {
    return (await this.db.query<{ hold_id: string }>(
      "INSERT INTO vie.retention_holds (data_class, scope, hold_kind, reason, created_by) VALUES ($1, $2::jsonb, $3, $4, $5) RETURNING hold_id",
      [dataClass, JSON.stringify(scope), kind, reason, actor]
    )).rows[0]!.hold_id;
  }

  public async releaseHold(holdId: string, actor: string, reason: string): Promise<void> {
    const r = await this.db.query("UPDATE vie.retention_holds SET released_by = $2, released_at = now(), release_reason = $3 WHERE hold_id = $1 AND released_at IS NULL", [holdId, actor, reason]);
    if ((r.rowCount ?? 0) !== 1) throw new GovernanceConflictError("Unknown or already released hold.");
  }

  public async activeHolds(): Promise<readonly { holdId: string; dataClass: string; kind: string; reason: string }[]> {
    return (await this.db.query<{ hold_id: string; data_class: string; hold_kind: string; reason: string }>(
      "SELECT hold_id, data_class, hold_kind, reason FROM vie.retention_holds WHERE released_at IS NULL ORDER BY created_at"
    )).rows.map(r => ({ holdId: r.hold_id, dataClass: r.data_class, kind: r.hold_kind, reason: r.reason }));
  }

  public async recordRun(input: { policyId: string; version: string; mode: "plan" | "dry_run" | "apply"; status: "planned" | "applying"; asOfMs: number;
    plan: Record<string, unknown>; environment: string; actor: string; authorizedBy: string | null; authorizationRef: string | null }, c: Queryable = this.db): Promise<string> {
    return (await c.query<{ run_id: string }>(
      `INSERT INTO vie.retention_runs (policy_id, policy_version, mode, status, as_of, plan, plan_sha256, authorized_by, authorization_ref, environment, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11) RETURNING run_id`,
      [input.policyId, input.version, input.mode, input.status, new Date(input.asOfMs), canonicalJson(input.plan), sha256(canonicalJson(input.plan)),
        input.authorizedBy, input.authorizationRef, input.environment, input.actor]
    )).rows[0]!.run_id;
  }

  public async finishRun(runId: string, status: "completed" | "failed" | "reconciled", result: Record<string, unknown>, error: string | null, c: Queryable = this.db): Promise<void> {
    await c.query("UPDATE vie.retention_runs SET status = $2, result = $3::jsonb, error = $4, finished_at = now() WHERE run_id = $1",
      [runId, status, JSON.stringify(result), error]);
  }

  public async recordAction(a: { runId: string; dataClass: string; table: string; action: string; rows: number; earliestMs: number | null; latestMs: number | null;
    archiveUri: string | null; archiveSha256: string | null; detail: Record<string, unknown> }, c: Queryable = this.db): Promise<void> {
    await c.query(
      `INSERT INTO vie.retention_actions (run_id, data_class, table_name, action, row_count, earliest, latest, archive_uri, archive_sha256, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
      [a.runId, a.dataClass, a.table, a.action, a.rows, a.earliestMs === null ? null : new Date(a.earliestMs), a.latestMs === null ? null : new Date(a.latestMs),
        a.archiveUri, a.archiveSha256, JSON.stringify(a.detail)]
    );
  }

  public async runs(limit = 20): Promise<readonly Record<string, unknown>[]> {
    return (await this.db.query(
      "SELECT run_id, policy_id, policy_version, mode, status, as_of, authorized_by, authorization_ref, environment, error, created_at, finished_at FROM vie.retention_runs ORDER BY created_at DESC LIMIT $1", [limit]
    )).rows;
  }

  public async run(runId: string): Promise<Record<string, unknown> | null> {
    const run = (await this.db.query("SELECT * FROM vie.retention_runs WHERE run_id = $1", [runId])).rows[0];
    if (run === undefined) return null;
    const actions = (await this.db.query("SELECT data_class, table_name, action, row_count, earliest, latest, archive_uri, archive_sha256, detail FROM vie.retention_actions WHERE run_id = $1 ORDER BY action_id", [runId])).rows;
    return { ...run, actions };
  }
}

export interface BackupJob {
  readonly jobKey: string;
  readonly scheduledForMs: number;
  readonly status: string;
  readonly attempts: number;
}

export class BackupRepository {
  public constructor(private readonly db: Database) {}

  /** Create a job for a schedule slot (idempotent). */
  public async ensureJob(jobKey: string, scheduledForMs: number): Promise<boolean> {
    const r = await this.db.query("INSERT INTO vie.backup_jobs (job_key, scheduled_for) VALUES ($1, $2) ON CONFLICT (job_key) DO NOTHING", [jobKey, new Date(scheduledForMs)]);
    return (r.rowCount ?? 0) === 1;
  }

  /**
   * Claim one runnable job. At most one job can be running (partial unique
   * index); an expired lease is reclaimed. Returns null when another backup
   * holds a valid lease.
   */
  public async claim(owner: string, leaseMs: number, maxAttempts: number, jobKey?: string): Promise<BackupJob | null> {
    return this.db.withTransaction(async (c: pg.PoolClient) => {
      await c.query("UPDATE vie.backup_jobs SET status = 'failed', last_error = 'lease expired (worker interrupted)', lease_owner = NULL, lease_expires_at = NULL, updated_at = now() WHERE status = 'running' AND lease_expires_at <= now()");
      const running = await c.query("SELECT 1 FROM vie.backup_jobs WHERE status = 'running'");
      if ((running.rowCount ?? 0) > 0) return null;
      const row = (await c.query<{ job_key: string; scheduled_for: Date; status: string; attempts: number }>(
        `UPDATE vie.backup_jobs SET status = 'running', lease_owner = $1, lease_expires_at = now() + ($2 || ' milliseconds')::interval, attempts = attempts + 1, updated_at = now()
          WHERE job_key = (SELECT job_key FROM vie.backup_jobs WHERE (status = 'pending' OR (status = 'failed' AND attempts < $3)) AND ($4::text IS NULL OR job_key = $4)
                            ORDER BY scheduled_for, job_key FOR UPDATE SKIP LOCKED LIMIT 1)
          RETURNING job_key, scheduled_for, status, attempts`,
        [owner, String(leaseMs), maxAttempts, jobKey ?? null]
      )).rows[0];
      return row === undefined ? null : { jobKey: row.job_key, scheduledForMs: row.scheduled_for.getTime(), status: row.status, attempts: row.attempts };
    }).catch((error: unknown) => {
      // The single-running unique index rejects a concurrent claim.
      if ((error as { code?: string }).code === "23505") return null;
      throw error;
    });
  }

  public async renew(jobKey: string, owner: string, leaseMs: number): Promise<boolean> {
    const r = await this.db.query("UPDATE vie.backup_jobs SET lease_expires_at = now() + ($3 || ' milliseconds')::interval WHERE job_key = $1 AND lease_owner = $2 AND status = 'running'", [jobKey, owner, String(leaseMs)]);
    return (r.rowCount ?? 0) === 1;
  }

  public async complete(jobKey: string, owner: string, backupId: string): Promise<void> {
    const r = await this.db.query(
      "UPDATE vie.backup_jobs SET status = 'completed', backup_id = $3, last_error = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = now() WHERE job_key = $1 AND lease_owner = $2 AND status = 'running'",
      [jobKey, owner, backupId]
    );
    if ((r.rowCount ?? 0) !== 1) throw new GovernanceConflictError("Backup job lease lost: " + jobKey);
  }

  public async fail(jobKey: string, owner: string, error: string): Promise<void> {
    await this.db.query(
      "UPDATE vie.backup_jobs SET status = 'failed', last_error = $3, lease_owner = NULL, lease_expires_at = NULL, updated_at = now() WHERE job_key = $1 AND lease_owner = $2 AND status = 'running'",
      [jobKey, owner, error.slice(0, 2000)]
    );
  }

  public async recordManifest(m: { backupId: string; status: "verified" | "failed"; manifest: Record<string, unknown>; artifactUri: string; artifactSha256: string;
    artifactBytes: number; keyReference: string; recordClass: "production" | "test_only"; createdAtMs: number }): Promise<void> {
    await this.db.query(
      `INSERT INTO vie.backup_manifests (backup_id, status, manifest, manifest_sha256, artifact_uri, artifact_sha256, artifact_bytes, key_reference, record_class, created_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10)`,
      [m.backupId, m.status, canonicalJson(m.manifest), sha256(canonicalJson(m.manifest)), m.artifactUri, m.artifactSha256, m.artifactBytes, m.keyReference,
        m.recordClass, new Date(m.createdAtMs)]
    );
  }

  public async manifests(limit = 50): Promise<readonly { backupId: string; status: string; manifest: Record<string, unknown>; artifactUri: string; artifactSha256: string; createdAt: string }[]> {
    return (await this.db.query<{ backup_id: string; status: string; manifest: Record<string, unknown>; artifact_uri: string; artifact_sha256: string; created_at: Date }>(
      "SELECT backup_id, status, manifest, artifact_uri, artifact_sha256, created_at FROM vie.backup_manifests ORDER BY created_at DESC LIMIT $1", [limit]
    )).rows.map(r => ({ backupId: r.backup_id, status: r.status, manifest: r.manifest, artifactUri: r.artifact_uri, artifactSha256: r.artifact_sha256, createdAt: r.created_at.toISOString() }));
  }

  public async recordRestoreTest(t: { backupId: string; target: string; startedAtMs: number; endedAtMs: number; result: "passed" | "failed"; report: Record<string, unknown> }): Promise<string> {
    return (await this.db.query<{ restore_test_id: string }>(
      `INSERT INTO vie.restore_tests (backup_id, target_database, started_at, ended_at, result, report, report_sha256) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING restore_test_id`,
      [t.backupId, t.target, new Date(t.startedAtMs), new Date(t.endedAtMs), t.result, canonicalJson(t.report), sha256(canonicalJson(t.report))]
    )).rows[0]!.restore_test_id;
  }

  public async status(): Promise<Record<string, unknown>> {
    const r = (await this.db.query<{ last_verified: Date | null; last_failed: Date | null; jobs_failed: string; jobs_running: string; last_restore: Date | null; last_restore_result: string | null; last_job_error: string | null }>(
      `SELECT (SELECT max(created_at) FROM vie.backup_manifests WHERE status = 'verified') AS last_verified,
              (SELECT max(created_at) FROM vie.backup_manifests WHERE status = 'failed') AS last_failed,
              (SELECT count(*) FROM vie.backup_jobs WHERE status = 'failed')::text AS jobs_failed,
              (SELECT count(*) FROM vie.backup_jobs WHERE status = 'running')::text AS jobs_running,
              (SELECT max(ended_at) FROM vie.restore_tests) AS last_restore,
              (SELECT result FROM vie.restore_tests ORDER BY ended_at DESC LIMIT 1) AS last_restore_result,
              (SELECT last_error FROM vie.backup_jobs WHERE status = 'failed' ORDER BY updated_at DESC LIMIT 1) AS last_job_error`
    )).rows[0]!;
    return {
      lastVerifiedBackupAt: r.last_verified?.toISOString() ?? null,
      backupAgeMs: r.last_verified === null ? null : Date.now() - r.last_verified.getTime(),
      lastFailedBackupAt: r.last_failed?.toISOString() ?? null,
      failedJobs: Number(r.jobs_failed),
      runningJobs: Number(r.jobs_running),
      lastJobError: r.last_job_error,
      lastRestoreTestAt: r.last_restore?.toISOString() ?? null,
      lastRestoreTestResult: r.last_restore_result
    };
  }
}
