import { readFileSync } from "node:fs";
import path from "node:path";
import {
  MockTelegramSender,
  TelegramSender,
  renderMessage,
  telegramConfigFromEnv,
  telegramReadiness,
  type NotificationType
} from "@vie-mavi/notifications";
import { BackupRepository, OutboxRepository, RetentionRepository, type Database, type OutboxState } from "@vie-mavi/persistence";
import { backupConfigFromEnv, backupReadiness, ensureDailyBackupJobs, resolveBackupComponents } from "./backup/config.js";
import { runBackup, verifyBackup } from "./backup/engine.js";
import { restoreTest } from "./backup/restore.js";
import { connectionFromUrl } from "./backup/pg-tools.js";
import { LocalDirectoryDestination } from "./backup/destination.js";
import { backupFreshness, planRotation } from "./backup/lifecycle.js";
import type { WorkerConfig } from "./config.js";
import { previewDelivery, runDeliveryPass } from "./notification-service.js";
import { operationsStatus } from "./operations-health.js";
import { collectHealthReport } from "./health-report.js";
import { PRODUCTION_MEASUREMENT_2026_12_20, STORAGE_SCENARIOS, cleanupProcedure, collectStorageReport, projectStorage } from "./storage-diagnostics.js";
import { applyRetention, draftRetentionPolicy, planRetention, reconcileRetention } from "./retention-service.js";
import { migrationsDirectory } from "./services.js";

/**
 * VIE-002 operator commands. Everything externally visible or destructive
 * fails closed: real Telegram delivery needs a fully configured, enabled,
 * non-dry-run adapter AND --execute true; retention apply needs an approved
 * policy, SPATIUM_RETENTION_APPLY_ENABLED=true and an authorization
 * reference; restores only ever target a new disposable database.
 */
export const OPERATIONS_USAGE = `VIE-002 operational durability (SHADOW / SIMULATED; real delivery disabled unless fully configured)
  ops:health                                        Database health report (047); exit 2 failing, 1 degraded
  ops:health-report                                 Unified health report (B28): database, migrations, 047 checks, storage,
                                                    backups, Telegram, fundamentals and strategy policy, API probe; read-only
  ops:storage [--quota-mb n]                        Read-only storage report, capacity status and scenario forecast; exit 2 over quota/critical, 1 warning
  ops:storage-sample                                Record today's storage sample (050; idempotent per UTC day)
  ops:storage-cleanup [--apply true --limit n --authorized-by <name>]   Redundant mirror rows (050); dry run by default; apply in production needs SPATIUM_STORAGE_CLEANUP_APPROVED=true
  notifications:status | notifications:dead-letter [--limit n] | notifications:inspect --id <uuid>
  notifications:preview [--limit n]                 What a delivery pass would do (no claim, no send)
  notifications:drain [--execute true] [--batch n]  Dry run by default; --execute needs a ready Telegram adapter
  notifications:retry --id <uuid> --note <text>     dead_letter → pending, or make a retryable item due now
  notifications:resolve-unknown --id <uuid> --resolution <confirmed_delivered|confirmed_not_delivered_resend|abandon_without_resend> --note <text>
  notifications:reconcile                           Recover expired leases (sending → delivery_unknown) and check consistency
  telegram:status | telegram:validate-config        Readiness only (token and chat IDs are never printed)
  telegram:preview --type <type> [--fields '<json>'] [--symbol S --venue v --product p --timeframe tf] [--test true]
  telegram:test-adapter                             Exercise the adapter against the deterministic mock; never sends
  retention:status | retention:register-draft | retention:register-policy --file <json> | retention:approve --policy <id@v> --approver <name>
  retention:hold --class <data_class|*> --kind <legal|rights_review|investigation|owner> --reason <text> | retention:release-hold --hold-id <id> --reason <text>
  retention:plan --policy <id@v> | retention:dry-run --policy <id@v>     Read-only; recorded as plan / dry_run runs
  retention:apply --policy <id@v> --authorized-by <name> --authorization-ref <ref> --archive-dir <dir>
  retention:reconcile
  backup:status | backup:list
  backup:run [--job-key <key>] [--coverage operational|complete]  Needs SPATIUM_BACKUP_* configuration. complete = every row incl. scan_bars/scan_requests + cron.job definitions (required before production migrations)
  backup:schedule                                   Create today's and missed daily jobs (durable); runs only when scheduling is enabled
  backup:verify --backup-id <id>
  backup:restore-test --backup-id <id> [--keep true]   Restore into a NEW disposable database and reconcile
  backup:reconcile                                  Destination artifacts vs recorded manifests and jobs
  backup:rotate [--apply true]                      Retention rotation plan (dry run); --apply removes expired artifacts, never the newest verified ones
  ops:backup-status                                 Backup freshness and RPO; exit 2 missing/stale, 1 degraded, 0 ok
  ops:status                                        Subsystem readiness (outbox, telegram, backup, retention)
`;

export interface OpsHelpers {
  readonly required: (flags: Map<string, string>, name: string) => string;
  readonly print: (value: unknown) => void;
  readonly actor: string;
  readonly now: number;
}

function policyRef(value: string): [string, string] {
  const parts = value.split("@");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") throw new Error("--policy must be id@version.");
  return [parts[0]!, parts[1]!];
}

function int(flags: Map<string, string>, name: string, fallback: number, max: number): number {
  const v = flags.get(name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error("--" + name + " must be 1.." + max + ".");
  return n;
}

export async function runOperationsCommand(_config: WorkerConfig, db: Database, command: string, flags: Map<string, string>, h: OpsHelpers): Promise<boolean> {
  const { required, print, actor, now } = h;
  const env = process.env;
  const telegram = telegramConfigFromEnv(env);
  const outbox = new OutboxRepository(db);
  switch (command) {
    case "ops:status":
      print(await operationsStatus(db, telegramReadiness(telegram), {
        outboxBacklogMax: env.SPATIUM_OUTBOX_BACKLOG_MAX === undefined ? null : Number(env.SPATIUM_OUTBOX_BACKLOG_MAX),
        deadLetterMax: env.SPATIUM_DEAD_LETTER_MAX === undefined ? null : Number(env.SPATIUM_DEAD_LETTER_MAX),
        backupMaxAgeMs: Number(env.SPATIUM_BACKUP_MAX_AGE_HOURS ?? "26") * 3_600_000
      }));
      return true;
    case "ops:health": {
      // Read-only database health report (migration 047). Exit code 2 when a section is failing,
      // 1 when degraded, so any scheduler (operator cron, pg_cron caller, CI when available) can alert.
      const present = (await db.query<{ ok: boolean }>("SELECT to_regprocedure('vie.operational_health(integer,integer,integer,integer,numeric,bigint)') IS NOT NULL AS ok")).rows[0]?.ok === true;
      if (!present) { print({ status: "unavailable", reason: "migration 047 (vie.operational_health) is not applied" }); process.exitCode = 1; return true; }
      const report = (await db.query<{ r: Record<string, unknown> }>("SELECT vie.operational_health() AS r")).rows[0]!.r;
      print(report);
      process.exitCode = report["status"] === "failing" ? 2 : report["status"] === "degraded" ? 1 : 0;
      return true;
    }
    case "ops:health-report": {
      const approvalsPath = env.SPATIUM_RELEASE_APPROVALS ?? path.resolve(process.cwd(), "release/approvals.json");
      let approved = new Set<string>();
      try {
        const a = JSON.parse(readFileSync(approvalsPath, "utf8")) as { capabilities?: { id: string; approved?: boolean }[] };
        approved = new Set((a.capabilities ?? []).filter(c => c.approved === true).map(c => c.id));
      } catch {
        // Fail closed: without the approvals record nothing counts as approved.
      }
      const healthUrl = env.SPATIUM_PRODUCT_HEALTH_URL;
      const c = backupConfigFromEnv(env);
      const report = await collectHealthReport({ db, nowMs: now, migrationsDir: migrationsDirectory(),
        backupMaxAgeHours: c.maxAgeHours, backupReadinessReasons: backupReadiness(c).reasons,
        telegram: telegramReadiness(telegram), approvedCapabilities: approved,
        productHealth: healthUrl === undefined || healthUrl === "" ? undefined : async () => {
          if (!healthUrl.startsWith("https://") && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//u.test(healthUrl)) throw new Error("SPATIUM_PRODUCT_HEALTH_URL must be https (or http on localhost).");
          const r = await fetch(healthUrl, { signal: AbortSignal.timeout(5_000), redirect: "error" });
          return { ok: r.ok, status: r.status };
        } });
      print(report);
      process.exitCode = report.exitCode;
      return true;
    }
    case "ops:storage": {
      const quotaMb = flags.get("quota-mb") === undefined ? 500 : Number(flags.get("quota-mb"));
      if (!Number.isFinite(quotaMb) || quotaMb <= 0) throw new Error("--quota-mb must be positive.");
      const live = await collectStorageReport(db, quotaMb * 1_000_000);
      const model = PRODUCTION_MEASUREMENT_2026_12_20;
      print({ live, model: { measuredAt: model.measuredAt, source: model.source,
        scenarios: STORAGE_SCENARIOS.map(sc => ({ id: sc.id, description: sc.description,
          day0: projectStorage(model, sc, 0).logicalBytes, day7: projectStorage(model, sc, 7).logicalBytes, day30: projectStorage(model, sc, 30).logicalBytes,
          steadyState: projectStorage(model, sc, 30).steadyStateBytes, unbounded: projectStorage(model, sc, 30).unboundedComponents })) },
        procedure: cleanupProcedure() });
      process.exitCode = live.capacity.status === "over_quota" || live.capacity.status === "critical" ? 2 : live.capacity.status === "warning" ? 1 : 0;
      return true;
    }
    case "ops:storage-sample": {
      const present = (await db.query<{ ok: boolean }>("SELECT to_regprocedure('vie.record_storage_sample(timestamptz)') IS NOT NULL AS ok")).rows[0]?.ok === true;
      if (!present) throw new Error("Migration 050 (vie.record_storage_sample) is not applied.");
      print((await db.query<{ r: unknown }>("SELECT vie.record_storage_sample() AS r")).rows[0]!.r);
      return true;
    }
    case "ops:storage-cleanup": {
      const present = (await db.query<{ ok: boolean }>("SELECT to_regprocedure('vie.retire_redundant_mirror_candles(integer,boolean)') IS NOT NULL AS ok")).rows[0]?.ok === true;
      if (!present) throw new Error("Migration 050 (vie.retire_redundant_mirror_candles) is not applied.");
      const apply = flags.get("apply") === "true";
      const limit = int(flags, "limit", 50_000, 200_000);
      if (apply) {
        // Fail closed: deleting rows is allowed without the approval flag only where the
        // environment is explicitly declared non-production.
        const environment = env.SPATIUM_ENVIRONMENT ?? env.VIE_ENVIRONMENT ?? env.SPATIUM_PRODUCT_ENVIRONMENT ?? "";
        const nonProduction = ["development", "test", "local", "ci"].includes(environment);
        if (!nonProduction && env.SPATIUM_STORAGE_CLEANUP_APPROVED !== "true") {
          throw new Error(`Refusing to delete rows in environment '${environment || "unset"}': set SPATIUM_STORAGE_CLEANUP_APPROVED=true only after owner approval.`);
        }
        required(flags, "authorized-by");
      }
      print((await db.query<{ r: unknown }>("SELECT vie.retire_redundant_mirror_candles($1::integer, $2::boolean) AS r", [limit, !apply])).rows[0]!.r);
      return true;
    }
    case "notifications:status":
      print({ ...(await outbox.status()), telegram: telegramReadiness(telegram) });
      return true;
    case "notifications:dead-letter":
      print({ deadLetter: await outbox.list("dead_letter", int(flags, "limit", 50, 500)), deliveryUnknown: await outbox.list("delivery_unknown", int(flags, "limit", 50, 500)) });
      return true;
    case "notifications:inspect":
      print(await outbox.inspect(required(flags, "id")));
      return true;
    case "notifications:preview":
      print({ items: await previewDelivery(db, new TelegramSender(telegram), int(flags, "limit", 20, 100)), telegram: telegramReadiness(telegram) });
      return true;
    case "notifications:drain": {
      const sender = new TelegramSender(telegram);
      if (flags.get("execute") !== "true") {
        print({ mode: "dry_run", items: await previewDelivery(db, sender, int(flags, "batch", 20, 100)), note: "Nothing claimed or sent. Use --execute true with a ready adapter." });
        return true;
      }
      const readiness = telegramReadiness(telegram);
      if (!readiness.ready) throw new Error("Refusing to drain: Telegram adapter not ready (" + readiness.reasons.join(", ") + ").");
      print(await runDeliveryPass(db, sender, { workerId: actor + ":" + process.pid, leaseMs: 60_000, batchSize: int(flags, "batch", 20, 100),
        minIntervalMs: telegram.minIntervalMs, retry: { baseMs: 30_000, maxMs: 30 * 60_000 } }));
      return true;
    }
    case "notifications:retry":
      print({ id: flags.get("id"), state: await outbox.retry(required(flags, "id"), actor, required(flags, "note")) });
      return true;
    case "notifications:resolve-unknown": {
      const resolution = required(flags, "resolution");
      if (!["confirmed_delivered", "confirmed_not_delivered_resend", "abandon_without_resend"].includes(resolution)) throw new Error("Invalid --resolution.");
      print({ id: flags.get("id"), state: await outbox.resolveUnknown(required(flags, "id"), resolution as "confirmed_delivered", actor, required(flags, "note")) });
      return true;
    }
    case "notifications:reconcile":
      print({ recovered: await outbox.recoverExpiredLeases(actor), consistency: await outbox.reconcile() });
      return true;
    case "telegram:status":
    case "telegram:validate-config":
      print({ readiness: telegramReadiness(telegram), environment: telegram.environment, requestTimeoutMs: telegram.requestTimeoutMs, maxAttempts: telegram.maxAttempts,
        minIntervalMs: telegram.minIntervalMs, note: "Token and chat IDs are never printed. Real delivery stays disabled until SPATIUM_TELEGRAM_ENABLED=true, SPATIUM_TELEGRAM_DRY_RUN=false and all checks pass." });
      return true;
    case "telegram:preview": {
      const fields = flags.has("fields") ? JSON.parse(required(flags, "fields")) as Record<string, string | number | null> : {};
      const instrument = flags.has("symbol") ? { symbol: required(flags, "symbol"), venue: required(flags, "venue"), productType: required(flags, "product"), timeframe: required(flags, "timeframe") } : undefined;
      const strategy = flags.has("strategy") ? { id: required(flags, "strategy"), version: required(flags, "strategy-version") } : undefined;
      print(renderMessage({ type: required(flags, "type") as NotificationType, occurredAtMs: now, fields, testOnly: flags.get("test") !== "false",
        ...(instrument === undefined ? {} : { instrument }), ...(strategy === undefined ? {} : { strategy }) }));
      return true;
    }
    case "telegram:test-adapter": {
      const mock = new MockTelegramSender([
        { kind: "retryable_failure", errorClass: "rate_limited", httpStatus: 429, retryAfterMs: 3000 },
        { kind: "delivery_unknown", errorClass: "timeout_after_send", httpStatus: null }
      ]);
      const sample = { recipientKey: "owner", text: renderMessage({ type: "test_message", occurredAtMs: now, fields: { note: "adapter check" }, testOnly: true }).text,
        recordClass: "test_only" as const, dataClass: null, eligible: true };
      print({ adapter: mock.adapter, outcomes: [await mock.send(sample), await mock.send(sample), await mock.send(sample)],
        realSenderRefusal: new TelegramSender(telegram).refusal(sample), note: "Mock only: no network request was made." });
      return true;
    }
    case "retention:status": {
      const repo = new RetentionRepository(db);
      print({ policies: await repo.policies(), holds: await repo.activeHolds(), runs: await repo.runs(10) });
      return true;
    }
    case "retention:register-draft": {
      const draft = draftRetentionPolicy();
      print({ policy: draft.policyId + "@" + draft.version, status: await new RetentionRepository(db).registerPolicy(draft.policyId, draft.version, draft as unknown as Record<string, unknown>, "official", actor),
        note: "Draft only: every period is an open owner/provider decision (retainDays null)." });
      return true;
    }
    case "retention:register-policy": {
      const doc = JSON.parse(readFileSync(required(flags, "file"), "utf8")) as { policyId: string; version: string; purpose: "official" | "test_only" };
      if (doc.purpose === "test_only" && (env.SPATIUM_ENVIRONMENT ?? env.VIE_ENVIRONMENT) === "production") throw new Error("Test-only retention policies are refused in production.");
      print({ status: await new RetentionRepository(db).registerPolicy(doc.policyId, doc.version, doc as unknown as Record<string, unknown>, doc.purpose, actor) });
      return true;
    }
    case "retention:approve": {
      const [id, version] = policyRef(required(flags, "policy"));
      await new RetentionRepository(db).approvePolicy(id, version, required(flags, "approver"));
      print({ policy: id + "@" + version, status: "approved" });
      return true;
    }
    case "retention:hold": {
      const kind = required(flags, "kind");
      if (!["legal", "rights_review", "investigation", "owner"].includes(kind)) throw new Error("Invalid --kind.");
      print({ holdId: await new RetentionRepository(db).addHold(required(flags, "class"), kind as "legal", required(flags, "reason"), actor) });
      return true;
    }
    case "retention:release-hold":
      await new RetentionRepository(db).releaseHold(required(flags, "hold-id"), actor, required(flags, "reason"));
      print({ released: flags.get("hold-id") });
      return true;
    case "retention:plan":
    case "retention:dry-run": {
      const [id, version] = policyRef(required(flags, "policy"));
      const plan = await planRetention(db, id, version, now);
      const runId = await new RetentionRepository(db).recordRun({ policyId: id, version, mode: command === "retention:plan" ? "plan" : "dry_run", status: "planned", asOfMs: now,
        plan: plan as unknown as Record<string, unknown>, environment: env.SPATIUM_ENVIRONMENT ?? env.VIE_ENVIRONMENT ?? "development", actor, authorizedBy: null, authorizationRef: null });
      print({ runId, mode: command === "retention:plan" ? "plan" : "dry_run", plan, note: "Read-only: nothing was deleted." });
      return true;
    }
    case "retention:apply": {
      const [id, version] = policyRef(required(flags, "policy"));
      print(await applyRetention(db, id, version, now, actor, {
        enabled: env.SPATIUM_RETENTION_APPLY_ENABLED === "true", authorizedBy: required(flags, "authorized-by"), authorizationRef: required(flags, "authorization-ref"),
        environment: env.SPATIUM_ENVIRONMENT ?? env.VIE_ENVIRONMENT ?? "development", archiveDir: required(flags, "archive-dir")
      }));
      return true;
    }
    case "retention:reconcile":
      print(await reconcileRetention(db));
      return true;
    case "backup:status": {
      const c = backupConfigFromEnv(env);
      print({ ...(await new BackupRepository(db).status()), readiness: backupReadiness(c), scheduleEnabled: c.scheduleEnabled,
        target: "daily backups retained >= 7 days; point-in-time recovery where the provider supports it (provider not selected)" });
      return true;
    }
    case "ops:backup-status": {
      const c = backupConfigFromEnv(env);
      const repo = new BackupRepository(db);
      const st = await repo.status();
      const records = (await repo.manifests(500)).map(m => ({ backupId: m.backupId, status: m.status, createdAt: m.createdAt }));
      const report = backupFreshness({ records, nowMs: now, maxAgeHours: c.maxAgeHours, failedJobs: Number(st["failedJobs"] ?? 0),
        lastRestoreTestResult: (st["lastRestoreTestResult"] as string | null) ?? null, readinessReasons: backupReadiness(c).reasons });
      print({ ...report, lastRestoreTestAt: st["lastRestoreTestAt"], lastJobError: st["lastJobError"], scheduleEnabled: c.scheduleEnabled,
        targets: { rpoHours: c.maxAgeHours, rtoMinutes: 60, retentionDays: c.retentionDays } });
      process.exitCode = report.exitCode;
      return true;
    }
    case "backup:rotate": {
      const c = backupConfigFromEnv(env);
      if (c.destinationDir === null) throw new Error("SPATIUM_BACKUP_DESTINATION_DIR is not configured.");
      const records = (await new BackupRepository(db).manifests(500)).map(m => ({ backupId: m.backupId, status: m.status, createdAt: m.createdAt }));
      const plan = planRotation(records, now, { retentionDays: c.retentionDays, minVerifiedKeep: 2 });
      const apply = flags.get("apply") === "true";
      const removed: string[] = [];
      if (apply) {
        if (c.environment === "production" && env.SPATIUM_BACKUP_ROTATION_APPROVED !== "true") throw new Error("Refusing to delete backups in production without SPATIUM_BACKUP_ROTATION_APPROVED=true (owner approval).");
        const dest = new LocalDirectoryDestination(c.destinationDir);
        for (const r of plan.remove) {
          for (const name of [r.backupId + ".spatium-backup", r.backupId + ".manifest.json"]) if (await dest.remove(name)) removed.push(name);
        }
      }
      print({ dryRun: !apply, ...plan, removedFiles: removed, note: "Manifest rows in vie.backup_manifests are kept as the audit record." });
      return true;
    }
    case "backup:list":
      print({ manifests: (await new BackupRepository(db).manifests()).map(m => ({ backupId: m.backupId, status: m.status, artifactUri: m.artifactUri, artifactSha256: m.artifactSha256, createdAt: m.createdAt })) });
      return true;
    case "backup:schedule": {
      const c = backupConfigFromEnv(env);
      const jobs = await ensureDailyBackupJobs(db, now);
      if (!c.scheduleEnabled) {
        print({ ...jobs, ran: false, note: "SPATIUM_BACKUP_SCHEDULE_ENABLED is not true: jobs recorded, nothing run." });
        return true;
      }
      const parts = resolveBackupComponents(c, env);
      print({ ...jobs, result: await runBackup(db, { ...parts, keyReference: c.keyReference!, tools: c.tools, migrationsDir: migrationsDirectory(),
        workerId: actor + ":" + process.pid, recordClass: c.environment === "production" ? "production" : "test_only", buildCommit: env.SPATIUM_BUILD_COMMIT ?? "unknown",
        jobKey: "daily:" + new Date(now).toISOString().slice(0, 10) }) });
      return true;
    }
    case "backup:run": {
      const c = backupConfigFromEnv(env);
      const parts = resolveBackupComponents(c, env);
      const jobKey = flags.get("job-key");
      const coverage = flags.get("coverage") ?? "operational";
      if (coverage !== "operational" && coverage !== "complete") throw new Error("--coverage must be operational or complete");
      print(await runBackup(db, { ...parts, keyReference: c.keyReference!, tools: c.tools, migrationsDir: migrationsDirectory(), workerId: actor + ":" + process.pid,
        recordClass: c.environment === "production" ? "production" : "test_only", buildCommit: env.SPATIUM_BUILD_COMMIT ?? "unknown", coverage, ...(jobKey === undefined ? {} : { jobKey }) }));
      return true;
    }
    case "backup:verify": {
      const c = backupConfigFromEnv(env);
      const parts = resolveBackupComponents(c, env);
      print(await verifyBackup({ destination: parts.destination, keys: parts.keys, tools: c.tools, toolConnection: parts.toolConnection, backupId: required(flags, "backup-id") }));
      return true;
    }
    case "backup:restore-test": {
      const c = backupConfigFromEnv(env);
      const parts = resolveBackupComponents(c, env);
      const adminUrl = env.SPATIUM_RESTORE_ADMIN_DATABASE_URL;
      if (adminUrl === undefined || adminUrl === "") throw new Error("SPATIUM_RESTORE_ADMIN_DATABASE_URL is required (a connection allowed to CREATE DATABASE for the disposable target).");
      const source = new URL(env.DATABASE_URL ?? "postgres://x/unknown").pathname.replace(/^\//u, "");
      // pg_restore must reach the server where the disposable database is created (adminUrl), not the
      // source. SPATIUM_RESTORE_TOOL_DATABASE_URL overrides the tool-side address (e.g. inside a container).
      const restoreToolConnection = connectionFromUrl(env.SPATIUM_RESTORE_TOOL_DATABASE_URL ?? adminUrl);
      const report = await restoreTest({ backupId: required(flags, "backup-id"), destination: parts.destination, keys: parts.keys, tools: c.tools, adminUrl,
        toolConnection: parts.toolConnection, restoreToolConnection, source: db, sourceDatabaseName: source, migrationsDir: migrationsDirectory(), keep: flags.get("keep") === "true",
        environment: c.environment, productionHosts: c.productionHosts });
      print(report);
      // A failed restore test must fail the command, so no caller mistakes it for a verified backup.
      if ((report as { result?: string }).result !== "passed") process.exitCode = 1;
      return true;
    }
    case "backup:reconcile": {
      const c = backupConfigFromEnv(env);
      const manifests = await new BackupRepository(db).manifests(500);
      const problems: string[] = [];
      let files: readonly string[] = [];
      if (c.destinationDir !== null) {
        const parts = resolveBackupComponents(c, env);
        files = await parts.destination.list();
        for (const m of manifests) if (m.status === "verified" && !files.includes(path.basename(m.artifactUri))) problems.push(m.backupId + ": artifact missing at destination");
        for (const f of files.filter(x => x.endsWith(".spatium-backup"))) if (!manifests.some(m => path.basename(m.artifactUri) === f)) problems.push(f + ": artifact without a recorded manifest");
      } else problems.push("destination not configured: artifacts not checked");
      const stuck = (await db.query<{ job_key: string }>("SELECT job_key FROM vie.backup_jobs WHERE status = 'running' AND lease_expires_at <= now()")).rows.map(r => r.job_key);
      for (const k of stuck) problems.push(k + ": running job with expired lease (interrupted)");
      print({ manifests: manifests.length, files: files.length, problems });
      return true;
    }
    default:
      return false;
  }
}

export type { OutboxState };
