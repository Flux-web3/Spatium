import { createHash, randomBytes } from "node:crypto";
import {
  PUBLICATION_VERSION,
  policyHash,
  validateBenchmarkPolicy,
  type BenchmarkPolicy,
  type BuiltReport,
  type PeriodKind,
  type PortfolioResult,
  type PublicationMode,
  type PublishedSignal,
  type PublishedSnapshot
} from "@vie-mavi/performance";
import { hashObject } from "@vie-mavi/research";
import type pg from "pg";
import type { Database, Queryable } from "./database.js";

export class PerformanceConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PerformanceConflictError";
  }
}

// ---------------------------------------------------------------------------
// Benchmark policies (immutable versions)
// ---------------------------------------------------------------------------
export class BenchmarkPolicyRepository {
  public constructor(private readonly db: Database) {}

  /** Register an immutable policy version. Idempotent for the identical document; a changed document needs a new version. */
  public async register(policy: BenchmarkPolicy, registeredBy: string): Promise<"created" | "existing"> {
    validateBenchmarkPolicy(policy);
    const hash = policyHash(policy);
    const existing = await this.db.query<{ policy_hash: string }>(
      "SELECT policy_hash FROM vie.benchmark_policies WHERE policy_id = $1 AND version = $2", [policy.policyId, policy.version]
    );
    if (existing.rows[0] !== undefined) {
      if (existing.rows[0].policy_hash !== hash) throw new PerformanceConflictError("Policy " + policy.policyId + "@" + policy.version + " exists with different content; register a new version.");
      return "existing";
    }
    await this.db.query(
      `INSERT INTO vie.benchmark_policies (policy_id, version, purpose, status, document, policy_hash, effective_from, approved_by, approved_at, registered_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)`,
      [policy.policyId, policy.version, policy.purpose, policy.status, JSON.stringify(policy), hash,
        policy.effectiveFromMs === null ? null : new Date(policy.effectiveFromMs),
        policy.approval?.approvedBy ?? null, policy.approval === null ? null : new Date(policy.approval.approvedAtMs), registeredBy]
    );
    return "created";
  }

  public async get(policyId: string, version: string): Promise<BenchmarkPolicy | null> {
    const row = (await this.db.query<{ document: BenchmarkPolicy }>(
      "SELECT document FROM vie.benchmark_policies WHERE policy_id = $1 AND version = $2", [policyId, version]
    )).rows[0];
    return row === undefined ? null : validateBenchmarkPolicy(row.document);
  }

  /** Latest approved official version effective at `atMs`, or null (then reports show "not_configured"). */
  public async approvedAt(policyId: string, atMs: number): Promise<BenchmarkPolicy | null> {
    const row = (await this.db.query<{ document: BenchmarkPolicy }>(
      `SELECT document FROM vie.benchmark_policies
        WHERE policy_id = $1 AND purpose = 'official' AND status = 'approved' AND effective_from <= $2
        ORDER BY effective_from DESC, version DESC LIMIT 1`,
      [policyId, new Date(atMs)]
    )).rows[0];
    return row === undefined ? null : validateBenchmarkPolicy(row.document);
  }

  public async list(): Promise<readonly { policyId: string; version: string; purpose: string; status: string; policyHash: string; registeredAt: string }[]> {
    const rows = (await this.db.query<{ policy_id: string; version: string; purpose: string; status: string; policy_hash: string; registered_at: Date }>(
      "SELECT policy_id, version, purpose, status, policy_hash, registered_at FROM vie.benchmark_policies ORDER BY policy_id, registered_at, version"
    )).rows;
    return rows.map(r => ({ policyId: r.policy_id, version: r.version, purpose: r.purpose, status: r.status, policyHash: r.policy_hash, registeredAt: r.registered_at.toISOString() }));
  }
}

// ---------------------------------------------------------------------------
// Portfolio runs (immutable, reconciled in the write transaction)
// ---------------------------------------------------------------------------
export interface ReconciliationRow {
  readonly check_name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export class PortfolioRepository {
  public constructor(private readonly db: Database) {}

  /**
   * Persist a portfolio run with its candidates, positions, events, ledger
   * and valuations in one transaction, then reconcile it in SQL before
   * commit. The same run key with the same result is a no-op; with a
   * different result it is refused (a revision needs a new run key).
   */
  public async persistRun(result: PortfolioResult, scope: "forward_shadow" | "backtest", signalUuidByKey: ReadonlyMap<string, string>,
    revision?: { readonly supersedesRunKey: string; readonly reason: string }): Promise<{ runId: string; status: "created" | "already_persisted" }> {
    const prior = (await this.db.query<{ run_id: string; result_hash: string }>(
      "SELECT run_id, result_hash FROM vie.portfolio_runs WHERE run_key = $1", [result.runKey]
    )).rows[0];
    if (prior !== undefined) {
      if (prior.result_hash !== result.resultHash) throw new PerformanceConflictError("Portfolio run " + result.runKey + " exists with a different result.");
      return { runId: prior.run_id, status: "already_persisted" };
    }
    const uuidOf = (key: string | null): string | null => {
      if (key === null) return null;
      const uuid = signalUuidByKey.get(key);
      if (uuid === undefined) throw new PerformanceConflictError("Signal " + key + " is not stored; portfolio runs only reference persisted signals.");
      return uuid;
    };
    return this.db.withTransaction(async client => {
      const supersedes = revision === undefined ? null
        : (await client.query<{ run_id: string }>("SELECT run_id FROM vie.portfolio_runs WHERE run_key = $1", [revision.supersedesRunKey])).rows[0]?.run_id ?? null;
      if (revision !== undefined && supersedes === null) throw new PerformanceConflictError("Superseded run " + revision.supersedesRunKey + " does not exist.");
      const run = await client.query<{ run_id: string }>(
        `INSERT INTO vie.portfolio_runs (run_key, scope, policy_id, policy_version, policy_hash, mode, status, status_detail, cutoff_at,
           cutoff_inclusive, engine_version, admission_ordering, input_hash, result_hash, data_classes, summary, supersedes_run_id, revision_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15::jsonb, $16::jsonb, $17, $18) RETURNING run_id`,
        [result.runKey, scope, result.policyId, result.policyVersion, result.policyHash, result.mode, result.status, JSON.stringify(result.statusDetail),
          new Date(result.cutoffMs), result.cutoffInclusive, result.engineVersion, result.admissionOrdering, result.inputHash, result.resultHash,
          JSON.stringify(result.dataClasses), result.summary === null ? null : JSON.stringify(result.summary), supersedes, revision?.reason ?? null]
      );
      const runId = run.rows[0]!.run_id;
      for (const p of result.positions) {
        await client.query(
          `INSERT INTO vie.portfolio_positions (run_id, position_key, position_no, signal_id, venue, product_type, symbol, strategy_id, strategy_version,
             status, exit_reason, opened_at, closed_at, leverage, quantity_requested, quantity_filled, quantity_closed, quantity_remaining,
             entry_reference_price, entry_fill_price, initial_stop_price, entry_notional, initial_margin, liquidation_price, realized_gross_pnl,
             realized_net_pnl, fees, spread_cost, slippage_cost, funding_cost, mark_price, unrealized_gross_pnl, unrealized_net_pnl,
             net_return, gross_return, r_multiple, flags)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37::jsonb)`,
          [runId, p.positionId, p.positionNo, uuidOf(p.signalId), p.venue, p.productType, p.symbol, p.strategyId, p.strategyVersion, p.status,
            p.exitReason, new Date(p.openedAtMs), p.closedAtMs === null ? null : new Date(p.closedAtMs), p.leverage, p.quantityRequested,
            p.quantityFilled, p.quantityClosed, p.quantityRemaining, p.entryReferencePrice, p.entryFillPrice, p.initialStopPrice, p.entryNotional,
            p.initialMargin, p.liquidationPrice, p.realizedGrossPnl, p.realizedNetPnl, p.fees, p.spreadCost, p.slippageCost, p.fundingCost,
            p.markPrice, p.unrealizedGrossPnl, p.unrealizedNetPnl, p.netReturn, p.grossReturn, p.rMultiple, JSON.stringify(p.flags)]
        );
      }
      for (const c of result.candidates) {
        const o = c.outcome;
        await client.query(
          `INSERT INTO vie.portfolio_candidates (run_id, candidate_no, signal_id, signal_key, decided_at, decision, reason, detail, position_key, partial_fill)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)`,
          [runId, c.candidateNo, uuidOf(c.signalId), c.signalId, new Date(c.atMs), o.decision,
            o.decision === "rejected" ? o.reason : o.decision === "not_filled" ? (o.reason ?? o.lifecycleState) : null,
            JSON.stringify(o.decision === "rejected" ? o.detail : o.decision === "not_filled" ? { lifecycleState: o.lifecycleState } : {}),
            o.decision === "admitted" ? o.positionId : null, o.decision === "admitted" ? o.partialFill : false]
        );
      }
      for (const e of result.events) {
        await client.query(
          `INSERT INTO vie.portfolio_events (run_id, sequence_no, event_id, idempotency_key, event_type, occurred_at, position_key, signal_key, payload, provenance)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb)`,
          [runId, e.sequence, e.eventId, e.idempotencyKey, e.type, new Date(e.atMs), e.positionId, e.signalId, JSON.stringify(e.payload),
            JSON.stringify({ engine: result.engineVersion, ordering: result.admissionOrdering, policyHash: result.policyHash, inputHash: result.inputHash })]
        );
      }
      for (const l of result.ledger) {
        await client.query(
          `INSERT INTO vie.portfolio_ledger (run_id, entry_no, event_sequence, position_key, occurred_at, kind, cash_delta, reserved_margin_delta,
             spot_cost_basis_delta, open_entry_fees_delta, open_funding_delta, realized_gross_delta, realized_net_delta, cash_after, reserved_margin_after)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [runId, l.entryNo, l.eventSequence, l.positionId, new Date(l.atMs), l.kind, l.cashDelta, l.reservedMarginDelta, l.spotCostBasisDelta,
            l.openEntryFeesDelta, l.openFundingDelta, l.realizedGrossDelta, l.realizedNetDelta, l.cashAfter, l.reservedMarginAfter]
        );
      }
      for (const v of result.valuations) {
        await client.query(
          `INSERT INTO vie.portfolio_valuations (run_id, valued_at, cash, reserved_margin, spot_market_value, unrealized_gross_pnl, unrealized_net_pnl,
             realized_net_pnl, equity, gross_exposure, net_exposure, open_positions)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [runId, new Date(v.atMs), v.cash, v.reservedMargin, v.spotMarketValue, v.unrealizedGrossPnl, v.unrealizedNetPnl, v.realizedNetPnl,
            v.equity, v.grossExposure, v.netExposure, v.openPositions]
        );
      }
      const failed = (await reconcile(client, runId)).filter(r => !r.ok);
      if (failed.length > 0) throw new PerformanceConflictError("Portfolio run does not reconcile: " + failed.map(f => f.check_name).join(", "));
      return { runId, status: "created" as const };
    });
  }

  public async reconciliation(runId: string): Promise<readonly ReconciliationRow[]> {
    return reconcile(this.db, runId);
  }
}

async function reconcile(c: Queryable, runId: string): Promise<ReconciliationRow[]> {
  return (await c.query<ReconciliationRow>("SELECT check_name, ok, detail FROM vie.portfolio_reconciliation($1)", [runId])).rows;
}

// ---------------------------------------------------------------------------
// Report snapshots and durable jobs
// ---------------------------------------------------------------------------
export interface StoredSnapshot {
  readonly snapshotId: string;
  readonly reportKey: string;
  readonly revision: number;
  readonly generatedAtMs: number;
  readonly contentHash: string;
  readonly content: BuiltReport["content"];
}

export function reportKeyOf(scope: string, kind: PeriodKind, label: string, policy: { policyId: string; version: string } | null): string {
  return [scope, kind, label, policy === null ? "no-policy" : policy.policyId + "@" + policy.version].join("|");
}

export class ReportRepository {
  public constructor(private readonly db: Database) {}

  /**
   * Save a report snapshot. Identical inputs → the existing revision is
   * returned (idempotent regeneration). Changed inputs → a new immutable
   * revision that supersedes the latest one, with the given reason.
   */
  public async saveSnapshot(input: {
    readonly built: BuiltReport;
    readonly policy: { readonly policyId: string; readonly version: string } | null;
    readonly portfolioRunId: string | null;
    readonly correctionReason?: string;
    readonly client?: pg.PoolClient;
  }): Promise<{ snapshotId: string; revision: number; status: "created" | "existing" }> {
    const c = input.built.content;
    const reportKey = reportKeyOf(c.scope, c.period.kind, c.period.label, input.policy);
    const run = async (client: pg.PoolClient): Promise<{ snapshotId: string; revision: number; status: "created" | "existing" }> => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["vie-report:" + reportKey]);
      const same = (await client.query<{ snapshot_id: string; revision: number }>(
        "SELECT snapshot_id, revision FROM vie.report_snapshots WHERE report_key = $1 AND input_hash = $2", [reportKey, input.built.inputHash]
      )).rows[0];
      if (same !== undefined) return { snapshotId: same.snapshot_id, revision: same.revision, status: "existing" };
      const latest = (await client.query<{ snapshot_id: string; revision: number; partial: boolean }>(
        "SELECT snapshot_id, revision, partial FROM vie.report_snapshots WHERE report_key = $1 ORDER BY revision DESC LIMIT 1", [reportKey]
      )).rows[0];
      const revision = latest === undefined ? 1 : latest.revision + 1;
      const reason = latest === undefined ? null
        : (input.correctionReason ?? (latest.partial ? "period_progressed_new_data" : "inputs_changed_correction"));
      const inserted = await client.query<{ snapshot_id: string }>(
        `INSERT INTO vie.report_snapshots (report_key, revision, scope, period_kind, period_label, period_start, period_end, cutoff_at, partial,
           policy_id, policy_version, portfolio_status, portfolio_mode, data_classes, versions, input_hash, content, content_hash,
           supersedes_snapshot_id, correction_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16, $17::jsonb, $18, $19, $20) RETURNING snapshot_id`,
        [reportKey, revision, c.scope, c.period.kind, c.period.label, new Date(c.period.startMs), new Date(c.period.endMs), new Date(c.cutoffMs), c.partial,
          input.policy?.policyId ?? null, input.policy?.version ?? null, c.portfolio.status, c.portfolio.status === "completed" ? c.portfolio.mode : null,
          JSON.stringify(c.dataClasses), JSON.stringify(c.versions), input.built.inputHash, JSON.stringify(c), input.built.contentHash,
          latest?.snapshot_id ?? null, reason]
      );
      void input.portfolioRunId;
      return { snapshotId: inserted.rows[0]!.snapshot_id, revision, status: "created" };
    };
    return input.client === undefined ? this.db.withTransaction(run) : run(input.client);
  }

  /** Latest revision of every report of a scope (optionally one kind), in period order. */
  public async latest(scope: string, kind?: PeriodKind): Promise<readonly StoredSnapshot[]> {
    const rows = (await this.db.query<{ snapshot_id: string; report_key: string; revision: number; generated_at: Date; content_hash: string; content: BuiltReport["content"] }>(
      `SELECT DISTINCT ON (report_key) snapshot_id, report_key, revision, generated_at, content_hash, content
         FROM vie.report_snapshots WHERE scope = $1 AND ($2::text IS NULL OR period_kind = $2)
        ORDER BY report_key, revision DESC`,
      [scope, kind ?? null]
    )).rows;
    return rows.map(r => ({ snapshotId: r.snapshot_id, reportKey: r.report_key, revision: r.revision, generatedAtMs: r.generated_at.getTime(), contentHash: r.content_hash, content: r.content }))
      .sort((a, b) => a.content.period.startMs - b.content.period.startMs || a.reportKey.localeCompare(b.reportKey));
  }

  public async history(reportKey: string): Promise<readonly { snapshotId: string; revision: number; contentHash: string; correctionReason: string | null; supersedes: string | null }[]> {
    const rows = (await this.db.query<{ snapshot_id: string; revision: number; content_hash: string; correction_reason: string | null; supersedes_snapshot_id: string | null }>(
      "SELECT snapshot_id, revision, content_hash, correction_reason, supersedes_snapshot_id FROM vie.report_snapshots WHERE report_key = $1 ORDER BY revision",
      [reportKey]
    )).rows;
    return rows.map(r => ({ snapshotId: r.snapshot_id, revision: r.revision, contentHash: r.content_hash, correctionReason: r.correction_reason, supersedes: r.supersedes_snapshot_id }));
  }
}

export interface ReportJob {
  readonly jobKey: string;
  readonly scope: string;
  readonly kind: PeriodKind;
  readonly label: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly status: "pending" | "running" | "completed" | "failed";
  readonly attempts: number;
  readonly lastError: string | null;
}

/** Durable report-job state with leases (no in-memory timer is the source of truth). */
export class ReportJobRepository {
  public constructor(private readonly db: Database) {}

  /** Create missing jobs (idempotent). Returns how many were new. */
  public async ensure(jobs: readonly { scope: string; kind: PeriodKind; label: string; startMs: number; endMs: number; policy: { policyId: string; version: string } | null }[]): Promise<number> {
    let created = 0;
    for (const job of jobs) {
      const result = await this.db.query(
        `INSERT INTO vie.report_jobs (job_key, scope, period_kind, period_label, period_start, period_end, policy_id, policy_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (job_key) DO NOTHING`,
        [reportKeyOf(job.scope, job.kind, job.label, job.policy), job.scope, job.kind, job.label, new Date(job.startMs), new Date(job.endMs),
          job.policy?.policyId ?? null, job.policy?.version ?? null]
      );
      created += result.rowCount ?? 0;
    }
    return created;
  }

  /**
   * Claim one runnable job (pending, failed under the attempt limit, or with
   * an expired lease). Concurrency-safe. `exclude` lists jobs this pass has
   * already attempted, so a failure is retried on a LATER pass, not in a
   * tight loop.
   */
  public async claim(owner: string, leaseMs: number, maxAttempts: number, exclude: readonly string[] = []): Promise<ReportJob | null> {
    const row = (await this.db.query<JobRow>(
      `UPDATE vie.report_jobs SET status = 'running', lease_owner = $1, lease_expires_at = now() + ($2 || ' milliseconds')::interval,
              attempts = attempts + 1, updated_at = now()
        WHERE job_key = (
          SELECT job_key FROM vie.report_jobs
           WHERE (status = 'pending' OR (status = 'failed' AND attempts < $3) OR (status = 'running' AND lease_expires_at < now()))
             AND job_key <> ALL($4::text[])
           ORDER BY period_start, job_key FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING job_key, scope, period_kind, period_label, period_start, period_end, status, attempts, last_error`,
      [owner, String(leaseMs), maxAttempts, exclude]
    )).rows[0];
    return row === undefined ? null : jobFromRow(row);
  }

  public async complete(jobKey: string, owner: string, snapshotId: string): Promise<void> {
    const result = await this.db.query(
      `UPDATE vie.report_jobs SET status = 'completed', last_snapshot_id = $3, last_error = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE job_key = $1 AND lease_owner = $2 AND status = 'running'`,
      [jobKey, owner, snapshotId]
    );
    if ((result.rowCount ?? 0) !== 1) throw new PerformanceConflictError("Lease lost for report job " + jobKey);
  }

  public async fail(jobKey: string, owner: string, error: string): Promise<void> {
    await this.db.query(
      `UPDATE vie.report_jobs SET status = 'failed', last_error = $3, lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE job_key = $1 AND lease_owner = $2 AND status = 'running'`,
      [jobKey, owner, error.slice(0, 2000)]
    );
  }

  /** Re-open completed jobs so the next pass regenerates them (corrections). */
  public async reopen(jobKeys: readonly string[]): Promise<number> {
    const result = await this.db.query(
      "UPDATE vie.report_jobs SET status = 'pending', updated_at = now() WHERE job_key = ANY($1::text[]) AND status IN ('completed', 'failed')", [jobKeys]
    );
    return result.rowCount ?? 0;
  }

  public async list(status?: ReportJob["status"]): Promise<readonly ReportJob[]> {
    const rows = (await this.db.query<JobRow>(
      `SELECT job_key, scope, period_kind, period_label, period_start, period_end, status, attempts, last_error
         FROM vie.report_jobs WHERE ($1::text IS NULL OR status = $1) ORDER BY period_start, job_key`,
      [status ?? null]
    )).rows;
    return rows.map(jobFromRow);
  }
}

interface JobRow {
  job_key: string;
  scope: string;
  period_kind: PeriodKind;
  period_label: string;
  period_start: Date;
  period_end: Date;
  status: ReportJob["status"];
  attempts: number;
  last_error: string | null;
}

function jobFromRow(r: JobRow): ReportJob {
  return {
    jobKey: r.job_key, scope: r.scope, kind: r.period_kind, label: r.period_label, startMs: r.period_start.getTime(),
    endMs: r.period_end.getTime(), status: r.status, attempts: r.attempts, lastError: r.last_error
  };
}

export const REPORT_SCHEDULER_LOCK = "vie-report-scheduler";

/** Run fn while holding the cluster-wide report-scheduler lock; returns null (does nothing) if another scheduler holds it. */
export async function withSchedulerLock<T>(db: Database, fn: () => Promise<T>): Promise<T | null> {
  return db.withSessionClient(async client => {
    const got = (await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [REPORT_SCHEDULER_LOCK])).rows[0]!.locked;
    if (!got) return null;
    try {
      return await fn();
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [REPORT_SCHEDULER_LOCK]);
    }
  });
}

// ---------------------------------------------------------------------------
// Viewer access grants
// ---------------------------------------------------------------------------
export function tokenSha256(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export class ViewerAccessRepository {
  public constructor(private readonly db: Database) {}

  /** Create a grant; the plain token is returned ONCE and never stored. */
  public async grant(label: string, expiresAtMs: number, createdBy: string): Promise<{ grantId: string; token: string; expiresAt: string }> {
    const token = "vie_view_" + randomBytes(32).toString("base64url");
    const row = (await this.db.query<{ grant_id: string }>(
      `INSERT INTO vie.viewer_access_grants (label, token_sha256, scope, created_by, expires_at) VALUES ($1, $2, 'performance_read', $3, $4) RETURNING grant_id`,
      [label, tokenSha256(token), createdBy, new Date(expiresAtMs)]
    )).rows[0]!;
    return { grantId: row.grant_id, token, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  public async revoke(grantId: string, reason: string): Promise<boolean> {
    const result = await this.db.query(
      "UPDATE vie.viewer_access_grants SET revoked_at = now(), revoked_reason = $2 WHERE grant_id = $1 AND revoked_at IS NULL", [grantId, reason]
    );
    return (result.rowCount ?? 0) === 1;
  }

  public async list(): Promise<readonly { grantId: string; label: string; createdAt: string; expiresAt: string; revokedAt: string | null }[]> {
    const rows = (await this.db.query<{ grant_id: string; label: string; created_at: Date; expires_at: Date; revoked_at: Date | null }>(
      "SELECT grant_id, label, created_at, expires_at, revoked_at FROM vie.viewer_access_grants ORDER BY created_at"
    )).rows;
    return rows.map(r => ({ grantId: r.grant_id, label: r.label, createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(), revokedAt: r.revoked_at?.toISOString() ?? null }));
  }
}

// ---------------------------------------------------------------------------
// Publication writer (worker/admin side; the reader never uses this)
// ---------------------------------------------------------------------------
export class PublicationRepository {
  public constructor(private readonly db: Database) {}

  /**
   * Write one sanitized publication and make it current, atomically. The
   * publication key is the content hash, so publishing the same content
   * again is a no-op (it only re-points "current" if needed).
   */
  public async publish(input: {
    readonly mode: PublicationMode;
    readonly asOfMs: number;
    readonly signals: readonly PublishedSignal[];
    readonly snapshots: readonly { readonly record: PublishedSnapshot; readonly sourceSnapshotId: string }[];
    readonly methodology: Record<string, unknown>;
    readonly createdBy: string;
  }): Promise<{ publicationId: string; status: "created" | "existing"; signalCount: number; snapshotCount: number }> {
    const contentHash = hashObject({ v: PUBLICATION_VERSION, mode: input.mode, signals: input.signals, snapshots: input.snapshots.map(s => s.record), methodology: input.methodology });
    const publicationKey = input.mode + ":" + contentHash;
    return this.db.withTransaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('vie-publication'))");
      const existing = (await client.query<{ publication_id: string }>("SELECT publication_id FROM vie.publication_runs WHERE publication_key = $1", [publicationKey])).rows[0];
      let publicationId: string;
      let status: "created" | "existing";
      if (existing !== undefined) {
        publicationId = existing.publication_id;
        status = "existing";
      } else {
        publicationId = (await client.query<{ publication_id: string }>(
          `INSERT INTO vie.publication_runs (publication_key, mode, as_of, publication_version, source_snapshot_ids, signal_count, snapshot_count, content_hash, created_by)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9) RETURNING publication_id`,
          [publicationKey, input.mode, new Date(input.asOfMs), PUBLICATION_VERSION, JSON.stringify(input.snapshots.map(s => s.sourceSnapshotId)),
            input.signals.length, input.snapshots.length, contentHash, input.createdBy]
        )).rows[0]!.publication_id;
        for (const s of input.signals) {
          const r = s as unknown as Record<string, unknown>;
          await client.query(
            `INSERT INTO vie_pub.published_signals (publication_id, public_id, mode, data_class, issued_at, strategy_id, venue, product_type, symbol, timeframe, outcome, record)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
            [publicationId, r["publicId"], input.mode, r["dataClass"], r["issuedAt"], r["strategyId"], r["venue"], r["productType"], r["symbol"], r["timeframe"], r["outcome"], JSON.stringify(s)]
          );
        }
        for (const { record } of input.snapshots) {
          const r = record as unknown as Record<string, unknown>;
          await client.query(
            `INSERT INTO vie_pub.published_snapshots (publication_id, snapshot_public_id, mode, period_kind, period_label, period_start, revision, record)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
            [publicationId, r["snapshotPublicId"], input.mode, r["periodKind"], r["periodLabel"], r["periodStart"], r["revision"], JSON.stringify(record)]
          );
        }
        await client.query("INSERT INTO vie_pub.published_methodology (publication_id, document) VALUES ($1, $2::jsonb)", [publicationId, JSON.stringify(input.methodology)]);
        status = "created";
      }
      await client.query(
        `INSERT INTO vie_pub.current_publication (singleton, publication_id, mode, as_of, published_at) VALUES (true, $1, $2, $3, now())
         ON CONFLICT (singleton) DO UPDATE SET publication_id = EXCLUDED.publication_id, mode = EXCLUDED.mode, as_of = EXCLUDED.as_of, published_at = now()`,
        [publicationId, input.mode, new Date(input.asOfMs)]
      );
      return { publicationId, status, signalCount: input.signals.length, snapshotCount: input.snapshots.length };
    });
  }
}
