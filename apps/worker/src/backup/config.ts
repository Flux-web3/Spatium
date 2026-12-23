import { BackupRepository, type Database } from "@vie-mavi/persistence";
import { EnvironmentKeyProvider, EphemeralKeyProvider, type KeyProvider } from "./crypto.js";
import { LocalDirectoryDestination, type BackupDestination } from "./destination.js";
import { connectionFromUrl, type PgConnection, type PgToolsConfig } from "./pg-tools.js";
import { RetryingDestination } from "./lifecycle.js";

/**
 * Backup configuration (all disabled by default). Production needs an
 * approved destination and key provider; only a local directory destination
 * and an environment-secret key provider exist in this build, and the
 * docker tool mode / ephemeral keys are refused in production.
 */
export interface BackupConfig {
  readonly scheduleEnabled: boolean;
  readonly environment: string;
  readonly destinationDir: string | null;
  readonly keyReference: string | null;
  /** Owner approval of the production destination and key custody (SPATIUM_BACKUP_PRODUCTION_DESTINATION_APPROVED=true). */
  readonly productionDestinationApproved: boolean;
  readonly keyProvider: "environment" | "ephemeral_test";
  readonly tools: PgToolsConfig;
  readonly toolDatabaseUrl: string | null;
  readonly retentionDays: number;
  readonly maxAgeHours: number;
  readonly uploadAttempts: number;
  readonly productionHosts: readonly string[];
}

export function backupConfigFromEnv(env: Readonly<Record<string, string | undefined>>): BackupConfig {
  const mode = env.SPATIUM_BACKUP_PG_TOOLS_MODE === "docker" ? "docker" : "local";
  return {
    scheduleEnabled: env.SPATIUM_BACKUP_SCHEDULE_ENABLED === "true",
    environment: env.SPATIUM_ENVIRONMENT ?? env.VIE_ENVIRONMENT ?? "development",
    destinationDir: env.SPATIUM_BACKUP_DESTINATION_DIR ?? null,
    keyReference: env.SPATIUM_BACKUP_KEY_REFERENCE ?? null,
    productionDestinationApproved: env.SPATIUM_BACKUP_PRODUCTION_DESTINATION_APPROVED === "true",
    keyProvider: env.SPATIUM_BACKUP_KEY_PROVIDER === "ephemeral_test" ? "ephemeral_test" : "environment",
    tools: { mode, container: env.SPATIUM_BACKUP_PG_CONTAINER ?? null, binDir: env.SPATIUM_BACKUP_PG_BIN_DIR ?? null },
    toolDatabaseUrl: env.SPATIUM_BACKUP_TOOL_DATABASE_URL ?? env.DATABASE_URL ?? null,
    retentionDays: Number(env.SPATIUM_BACKUP_RETENTION_DAYS ?? "7"),
    maxAgeHours: Number(env.SPATIUM_BACKUP_MAX_AGE_HOURS ?? "26"),
    uploadAttempts: Number(env.SPATIUM_BACKUP_UPLOAD_ATTEMPTS ?? "3"),
    productionHosts: (env.SPATIUM_PRODUCTION_DB_HOSTS ?? "").split(",").map(h => h.trim()).filter(h => h !== "")
  };
}

export function backupReadiness(c: BackupConfig): { ready: boolean; reasons: readonly string[] } {
  const reasons: string[] = [];
  if (c.destinationDir === null) reasons.push("destination_not_configured");
  if (c.keyReference === null) reasons.push("key_reference_not_configured");
  if (c.toolDatabaseUrl === null) reasons.push("database_url_missing");
  if (c.environment === "production") {
    if (c.tools.mode === "docker") reasons.push("docker_tool_mode_refused_in_production");
    if (c.keyProvider === "ephemeral_test") reasons.push("ephemeral_keys_refused_in_production");
    if (!c.productionDestinationApproved) reasons.push("production_destination_and_kms_not_approved");
  }
  if (!Number.isInteger(c.retentionDays) || c.retentionDays < 7) reasons.push("retention_days_below_7_day_target");
  if (!Number.isInteger(c.uploadAttempts) || c.uploadAttempts < 1 || c.uploadAttempts > 10) reasons.push("upload_attempts_out_of_range");
  if (!(c.maxAgeHours > 0)) reasons.push("max_age_hours_invalid");
  return { ready: reasons.length === 0, reasons };
}

export function resolveBackupComponents(c: BackupConfig, env: Readonly<Record<string, string | undefined>>, ephemeral?: KeyProvider): { destination: BackupDestination; keys: KeyProvider; toolConnection: PgConnection } {
  const r = backupReadiness(c);
  if (!r.ready) throw new Error("Backup not configured: " + r.reasons.join(", "));
  return {
    // Transient upload/download faults are retried (bounded); refusals are not.
    destination: new RetryingDestination(new LocalDirectoryDestination(c.destinationDir!), { attempts: c.uploadAttempts, baseDelayMs: 500 }),
    keys: c.keyProvider === "ephemeral_test" ? ephemeral ?? new EphemeralKeyProvider() : new EnvironmentKeyProvider(env),
    toolConnection: connectionFromUrl(c.toolDatabaseUrl!)
  };
}

/**
 * Durable schedule: one job per UTC day. Missed days in the look-back window
 * are created too and reported as missed until a backup completes.
 */
export async function ensureDailyBackupJobs(db: Database, nowMs: number, lookbackDays = 3): Promise<{ created: number; missed: readonly string[] }> {
  const repo = new BackupRepository(db);
  let created = 0;
  for (let d = lookbackDays; d >= 0; d -= 1) {
    const day = new Date(nowMs - d * 86_400_000).toISOString().slice(0, 10);
    if (await repo.ensureJob("daily:" + day, Date.parse(day + "T00:00:00Z"))) created += 1;
  }
  const missed = (await db.query<{ job_key: string }>(
    "SELECT job_key FROM vie.backup_jobs WHERE job_key LIKE 'daily:%' AND status <> 'completed' AND scheduled_for < $1 ORDER BY job_key", [new Date(nowMs - 86_400_000)]
  )).rows.map(r => r.job_key);
  return { created, missed };
}
