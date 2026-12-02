import type { HealthRegistry } from "@vie-mavi/ingestion";
import { BackupRepository, OutboxRepository, RetentionRepository, type Database } from "@vie-mavi/persistence";

/**
 * Subsystem readiness (not process liveness): outbox, Telegram adapter,
 * backups, restore tests and retention. Thresholds are configuration; none
 * is owner-approved yet, so an unset threshold is reported, not invented.
 */
export interface OperationsThresholds {
  readonly outboxBacklogMax: number | null;
  readonly deadLetterMax: number | null;
  readonly backupMaxAgeMs: number | null;
}

export async function operationsStatus(db: Database, telegram: { ready: boolean; reasons: readonly string[] }, thresholds: OperationsThresholds): Promise<Record<string, unknown>> {
  const outbox = await new OutboxRepository(db).status();
  const backup = await new BackupRepository(db).status();
  const policies = await new RetentionRepository(db).policies();
  const runs = await new RetentionRepository(db).runs(5);
  const by = outbox["byState"] as Record<string, number>;
  const backlog = (by["pending"] ?? 0) + (by["retryable_failure"] ?? 0);
  const problems: string[] = [];
  if (thresholds.outboxBacklogMax !== null && backlog > thresholds.outboxBacklogMax) problems.push("outbox_backlog_above_threshold");
  if (thresholds.deadLetterMax !== null && (by["dead_letter"] ?? 0) > thresholds.deadLetterMax) problems.push("dead_letter_above_threshold");
  if ((by["delivery_unknown"] ?? 0) > 0) problems.push("delivery_unknown_needs_operator_resolution");
  if ((outbox["expiredLeases"] as number) > 0) problems.push("expired_outbox_leases");
  if (thresholds.backupMaxAgeMs !== null && (backup["backupAgeMs"] === null || (backup["backupAgeMs"] as number) > thresholds.backupMaxAgeMs)) problems.push("backup_age_exceeds_policy");
  if (backup["lastRestoreTestResult"] === "failed") problems.push("restore_verification_failed");
  if ((backup["failedJobs"] as number) > 0) problems.push("backup_job_failures");
  return {
    outbox: { ...outbox, backlog },
    telegram: { adapterReady: telegram.ready, reasons: telegram.reasons, realDelivery: telegram.ready ? "configured" : "disabled" },
    backup,
    retention: { policies: policies.length, approvedPolicies: policies.filter(p => p["status"] === "approved").length, recentRuns: runs },
    thresholds,
    problems
  };
}

/** Publish the readiness into the existing component-health registry. */
export async function refreshOperationsHealth(db: Database, health: HealthRegistry, telegram: { ready: boolean; reasons: readonly string[] }, thresholds: OperationsThresholds, nowMs: number): Promise<void> {
  const s = await operationsStatus(db, telegram, thresholds);
  const problems = s["problems"] as string[];
  const backup = s["backup"] as Record<string, unknown>;
  health.setComponent("notifications:outbox", problems.some(p => p.startsWith("outbox") || p.startsWith("dead_letter") || p.startsWith("delivery_unknown") || p.startsWith("expired")) ? "degraded" : "ok", s["outbox"] as Record<string, unknown>, nowMs);
  health.setComponent("notifications:telegram", telegram.ready ? "ok" : "disabled", { reasons: telegram.reasons }, nowMs);
  health.setComponent("backup", backup["lastVerifiedBackupAt"] === null ? "not_ready" : problems.some(p => p.startsWith("backup") || p.startsWith("restore")) ? "degraded" : "ok", backup, nowMs);
}
