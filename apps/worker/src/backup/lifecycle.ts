import type { BackupDestination } from "./destination.js";

/**
 * Build 24: backup lifecycle policies that sit around the existing engine (engine.ts, restore.ts):
 * rotation, freshness, restore-target isolation and retried destination I/O. Everything here is
 * deterministic and provider-independent; nothing schedules itself (see docs/runbooks/backup-and-dr.md
 * for the free scheduling options and why none is silently assumed).
 */

export interface BackupRecord {
  readonly backupId: string;
  readonly status: string; // "verified" | "failed"
  readonly createdAt: string;
}

export interface RotationPolicy {
  /** Artifacts newer than this are always kept. */
  readonly retentionDays: number;
  /** The newest N verified backups are kept whatever their age (protects against a stalled scheduler). */
  readonly minVerifiedKeep: number;
}

export interface RotationPlan {
  readonly keep: readonly { readonly backupId: string; readonly reason: string }[];
  readonly remove: readonly { readonly backupId: string; readonly reason: string }[];
  readonly newestVerified: string | null;
}

export function validateRotationPolicy(p: RotationPolicy): void {
  if (!Number.isInteger(p.retentionDays) || p.retentionDays < 7) throw new Error("retentionDays must be an integer ≥ 7 (daily-backup target).");
  if (!Number.isInteger(p.minVerifiedKeep) || p.minVerifiedKeep < 2) throw new Error("minVerifiedKeep must be an integer ≥ 2.");
}

/**
 * Decide which artifacts may be removed. Invariants:
 *  - never removes anything inside the retention window;
 *  - always keeps the newest `minVerifiedKeep` verified backups, even if expired;
 *  - therefore never removes the newest verified backup;
 *  - failed artifacts outside the window are removed (they cannot be restored anyway).
 */
export function planRotation(records: readonly BackupRecord[], nowMs: number, policy: RotationPolicy): RotationPlan {
  validateRotationPolicy(policy);
  const cutoff = nowMs - policy.retentionDays * 86_400_000;
  const sorted = [...records].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.backupId.localeCompare(b.backupId));
  const protectedVerified = new Set(sorted.filter(r => r.status === "verified").slice(0, policy.minVerifiedKeep).map(r => r.backupId));
  const keep: { backupId: string; reason: string }[] = [];
  const remove: { backupId: string; reason: string }[] = [];
  for (const r of sorted) {
    const t = Date.parse(r.createdAt);
    if (!Number.isFinite(t)) { keep.push({ backupId: r.backupId, reason: "unparseable_timestamp_kept" }); continue; }
    if (t >= cutoff) keep.push({ backupId: r.backupId, reason: "within_retention" });
    else if (protectedVerified.has(r.backupId)) keep.push({ backupId: r.backupId, reason: "newest_verified_floor" });
    else remove.push({ backupId: r.backupId, reason: r.status === "verified" ? "expired" : "expired_failed" });
  }
  return { keep, remove, newestVerified: sorted.find(r => r.status === "verified")?.backupId ?? null };
}

export type FreshnessStatus = "ok" | "degraded" | "stale" | "missing";

export interface FreshnessReport {
  readonly status: FreshnessStatus;
  readonly exitCode: 0 | 1 | 2;
  readonly lastVerifiedAt: string | null;
  readonly ageHours: number | null;
  readonly maxAgeHours: number;
  readonly reasons: readonly string[];
  /** Recovery point actually achievable right now (hours of data at risk). */
  readonly currentRpoHours: number | null;
}

/**
 * Freshness for alerting: missing (no verified backup ever) and stale (older than maxAgeHours) exit 2;
 * degraded (fresh, but the latest attempt failed, a job is failing or the last restore test failed or
 * never ran) exits 1; ok exits 0.
 */
export function backupFreshness(input: {
  readonly records: readonly BackupRecord[];
  readonly nowMs: number;
  readonly maxAgeHours: number;
  readonly failedJobs: number;
  readonly lastRestoreTestResult: string | null;
  readonly readinessReasons: readonly string[];
}): FreshnessReport {
  if (!(input.maxAgeHours > 0)) throw new Error("maxAgeHours must be positive");
  const sorted = [...input.records].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const verified = sorted.find(r => r.status === "verified");
  const reasons: string[] = input.readinessReasons.map(r => "not_ready:" + r);
  if (verified === undefined) {
    return { status: "missing", exitCode: 2, lastVerifiedAt: null, ageHours: null, maxAgeHours: input.maxAgeHours, reasons: ["no_verified_backup", ...reasons], currentRpoHours: null };
  }
  const rawAgeHours = (input.nowMs - Date.parse(verified.createdAt)) / 3_600_000;
  const ageHours = Math.round(rawAgeHours * 10) / 10; // display only; thresholds use the unrounded age
  if (rawAgeHours > input.maxAgeHours) reasons.unshift(`latest_verified_backup_older_than_${input.maxAgeHours}h`);
  const latest = sorted[0]!;
  if (latest.status !== "verified") reasons.push("latest_attempt_failed:" + latest.backupId);
  if (input.failedJobs > 0) reasons.push(`failed_jobs:${input.failedJobs}`);
  if (input.lastRestoreTestResult === null) reasons.push("restore_never_tested");
  else if (input.lastRestoreTestResult !== "passed") reasons.push("last_restore_test_" + input.lastRestoreTestResult);
  const status: FreshnessStatus = rawAgeHours > input.maxAgeHours ? "stale" : reasons.length > 0 ? "degraded" : "ok";
  return { status, exitCode: status === "stale" ? 2 : status === "degraded" ? 1 : 0, lastVerifiedAt: verified.createdAt, ageHours,
    maxAgeHours: input.maxAgeHours, reasons, currentRpoHours: ageHours };
}

export class RestoreIsolationError extends Error {
  public constructor(message: string) { super(message); this.name = "RestoreIsolationError"; }
}

const MANAGED_PRODUCTION_HOST = /(^|\.)(supabase\.co|supabase\.com|pooler\.supabase\.com)$/iu;

/**
 * Source/target separation for restore tests. A restore must never land on the production cluster:
 *  - the admin (target) host must not be a managed production host or a configured production host;
 *  - in production, the target cluster's system identifier must differ from the backup's source;
 *  - outside production the same cluster is allowed (local tests), and the result says so.
 */
export function assertRestoreIsolated(i: {
  readonly environment: string;
  readonly adminUrl: string;
  readonly sourceSystemIdentifier: string | null;
  readonly targetSystemIdentifier: string;
  readonly productionHosts: readonly string[];
}): { readonly sameCluster: boolean; readonly detail: string } {
  let host: string;
  try { host = new URL(i.adminUrl).hostname.toLowerCase(); } catch { throw new RestoreIsolationError("Restore admin URL is not a valid URL."); }
  if (host === "") throw new RestoreIsolationError("Restore admin URL has no host.");
  if (MANAGED_PRODUCTION_HOST.test(host)) throw new RestoreIsolationError(`Restore target host ${host} is a managed production database host; restore tests run on an isolated server.`);
  if (i.productionHosts.map(h => h.trim().toLowerCase()).filter(h => h !== "").includes(host)) throw new RestoreIsolationError(`Restore target host ${host} is listed in SPATIUM_PRODUCTION_DB_HOSTS.`);
  const sameCluster = i.sourceSystemIdentifier !== null && i.sourceSystemIdentifier === i.targetSystemIdentifier;
  if (i.environment === "production") {
    if (i.sourceSystemIdentifier === null) throw new RestoreIsolationError("The manifest has no source system identifier; production restore tests cannot prove separation.");
    if (sameCluster) throw new RestoreIsolationError("Restore target cluster is the backup's source cluster.");
  }
  return { sameCluster, detail: sameCluster ? "same cluster as the source (allowed outside production only)" : "separate cluster" };
}

export interface RetryOptions {
  readonly attempts: number;
  readonly baseDelayMs: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onRetry?: (op: string, attempt: number, error: Error) => void;
}

/** Errors that must not be retried: refusals are decisions, not transient faults. */
export function isPermanentDestinationError(e: Error): boolean {
  return /Refusing to overwrite|Invalid artifact name|ENOENT|EACCES|EPERM/u.test(e.message) || (e as { code?: string }).code === "ENOENT";
}

/**
 * Wraps a destination with bounded exponential-backoff retries for transient upload/download faults.
 * A promote that is retried after a fault that already promoted the artifact fails with
 * "Refusing to overwrite", which is surfaced (never silently treated as success) so the engine's
 * verification decides.
 */
export class RetryingDestination implements BackupDestination {
  public readonly uri: string;
  private readonly sleep: (ms: number) => Promise<void>;
  public constructor(private readonly inner: BackupDestination, private readonly o: RetryOptions) {
    if (!Number.isInteger(o.attempts) || o.attempts < 1 || o.attempts > 10) throw new Error("attempts must be 1..10");
    if (!(o.baseDelayMs >= 0)) throw new Error("baseDelayMs must be ≥ 0");
    this.uri = inner.uri;
    this.sleep = o.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  }
  private async run<T>(op: string, f: () => Promise<T>): Promise<T> {
    let last: Error | null = null;
    for (let attempt = 1; attempt <= this.o.attempts; attempt++) {
      try { return await f(); } catch (e) {
        last = e instanceof Error ? e : new Error(String(e));
        if (isPermanentDestinationError(last) || attempt === this.o.attempts) break;
        this.o.onRetry?.(op, attempt, last);
        await this.sleep(this.o.baseDelayMs * 2 ** (attempt - 1));
      }
    }
    throw new Error(`${op} failed after retries: ${last?.message ?? "unknown"}`, { cause: last });
  }
  public promote(localFile: string, name: string): Promise<string> { return this.run("promote", () => this.inner.promote(localFile, name)); }
  public writeManifest(name: string, json: string): Promise<string> { return this.run("writeManifest", () => this.inner.writeManifest(name, json)); }
  public fetch(name: string, localFile: string): Promise<void> { return this.run("fetch", () => this.inner.fetch(name, localFile)); }
  public readManifest(name: string): Promise<string> { return this.run("readManifest", () => this.inner.readManifest(name)); }
  public list(): Promise<readonly string[]> { return this.run("list", () => this.inner.list()); }
}
