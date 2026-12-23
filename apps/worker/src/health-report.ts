/**
 * Unified health report (B28). One read-only report over every subsystem the operator has to watch,
 * assembled from the checks that already exist (047 operational health, 050 storage, backup lifecycle,
 * outbox/Telegram readiness, migration ledger) plus two policy checks (fundamentals sources,
 * production strategies). Nothing here writes. A check that cannot run is reported as `unavailable`
 * with its reason, never as healthy: an unknown state is not an ok state.
 */
import type { Database } from "@vie-mavi/persistence";
import { loadMigrationFiles } from "@vie-mavi/persistence";
import { BackupRepository } from "@vie-mavi/persistence";
import { backupFreshness } from "./backup/lifecycle.js";
import { collectStorageReport } from "./storage-diagnostics.js";

export type HealthStatus = "ok" | "degraded" | "failing" | "unavailable" | "not_checked";

/** Why a section is not ok. `policy_violation` means something is on that the owner has not approved. */
export type FailureClass = "threshold" | "stale" | "pending_migration" | "missing_migration" | "policy_violation" | "error" | "not_configured";

export interface HealthSection {
  readonly id: string;
  readonly status: HealthStatus;
  readonly failureClass: FailureClass | null;
  readonly summary: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface HealthReport {
  readonly status: "ok" | "degraded" | "failing";
  readonly exitCode: 0 | 1 | 2;
  readonly checkedAt: string;
  readonly failing: readonly string[];
  readonly degraded: readonly string[];
  readonly unavailable: readonly string[];
  readonly notChecked: readonly string[];
  readonly sections: readonly HealthSection[];
}

/**
 * Overall status. `unavailable` (the check could not run) counts as degraded, so a broken probe can
 * never make the report green. `not_checked` is a probe that is deliberately not configured; it is
 * listed so it cannot be mistaken for a pass, but it does not change the status on its own.
 */
export function combineHealth(sections: readonly HealthSection[], nowMs: number): HealthReport {
  const ids = (s: HealthStatus): string[] => sections.filter(x => x.status === s).map(x => x.id);
  const failing = ids("failing"), degraded = ids("degraded"), unavailable = ids("unavailable"), notChecked = ids("not_checked");
  const status = failing.length > 0 ? "failing" : degraded.length + unavailable.length > 0 ? "degraded" : "ok";
  return { status, exitCode: status === "failing" ? 2 : status === "degraded" ? 1 : 0, checkedAt: new Date(nowMs).toISOString(),
    failing, degraded, unavailable, notChecked, sections };
}

const section = (id: string, status: HealthStatus, failureClass: FailureClass | null, summary: string, detail: Readonly<Record<string, unknown>> = {}): HealthSection =>
  ({ id, status, failureClass: status === "ok" ? null : failureClass, summary, detail });

async function guarded(id: string, run: () => Promise<HealthSection | readonly HealthSection[]>): Promise<readonly HealthSection[]> {
  try {
    const r = await run();
    return Array.isArray(r) ? r : [r as HealthSection];
  } catch (e) {
    return [section(id, "unavailable", "error", "Check could not run: " + (e instanceof Error ? e.message : String(e)).slice(0, 200))];
  }
}

/** Migration ledger: applied versions against the repository. Unknown applied versions are failing (drift). */
export function migrationSection(repoVersions: readonly string[], appliedVersions: readonly string[]): HealthSection {
  const repo = new Set(repoVersions), applied = new Set(appliedVersions);
  const pending = repoVersions.filter(v => !applied.has(v));
  const unknown = appliedVersions.filter(v => !repo.has(v));
  const detail = { latestApplied: [...appliedVersions].sort().at(-1) ?? null, latestInRepository: [...repoVersions].sort().at(-1) ?? null, pending, unknownApplied: unknown };
  if (unknown.length > 0) return section("migrations", "failing", "policy_violation", unknown.length + " applied migration(s) are not in this repository (drift).", detail);
  if (pending.length > 0) return section("migrations", "degraded", "pending_migration", pending.length + " migration(s) not applied; each needs owner approval before production.", detail);
  return section("migrations", "ok", null, "All repository migrations are applied.", detail);
}

export interface HealthInputs {
  readonly db: Database;
  readonly nowMs: number;
  readonly migrationsDir: string;
  readonly backupMaxAgeHours: number;
  readonly backupReadinessReasons: readonly string[];
  readonly telegram: { readonly ready: boolean; readonly reasons: readonly string[] };
  /** Capabilities the owner has approved (release/approvals.json ids). Anything else switched on is a policy violation. */
  readonly approvedCapabilities: ReadonlySet<string>;
  /** Optional product API probe; absent means not_checked (the worker does not guess a URL). */
  readonly productHealth?: (() => Promise<{ readonly ok: boolean; readonly status: number }>) | undefined;
  readonly quotaBytes?: number | undefined;
}

const regproc = async (db: Database, signature: string): Promise<boolean> =>
  (await db.query<{ ok: boolean }>("SELECT to_regprocedure($1) IS NOT NULL AS ok", [signature])).rows[0]?.ok === true;
const regclass = async (db: Database, name: string): Promise<boolean> =>
  (await db.query<{ ok: boolean }>("SELECT to_regclass($1) IS NOT NULL AS ok", [name])).rows[0]?.ok === true;

export async function collectHealthReport(i: HealthInputs): Promise<HealthReport> {
  const { db } = i;
  const sections: HealthSection[] = [];

  sections.push(...await guarded("database", async () => {
    const r = (await db.query<{ v: string; size: string }>("SELECT current_setting('server_version') AS v, pg_database_size(current_database())::text AS size")).rows[0]!;
    return section("database", "ok", null, "Connected; PostgreSQL " + r.v + ".", { serverVersion: r.v, sizeBytes: Number(r.size) });
  }));

  sections.push(...await guarded("migrations", async () => {
    const repo = (await loadMigrationFiles(i.migrationsDir)).map(m => m.version);
    const applied = await regclass(db, "vie.schema_migrations")
      ? (await db.query<{ version: string }>("SELECT version FROM vie.schema_migrations ORDER BY version")).rows.map(r => r.version) : [];
    return migrationSection(repo, applied);
  }));

  // 047: market data, ingestion, daily engine, scheduler, Telegram updates (database view of each).
  sections.push(...await guarded("operational", async () => {
    if (!await regproc(db, "vie.operational_health(integer,integer,integer,integer,numeric,bigint)")) {
      return section("operational", "unavailable", "missing_migration", "Migration 047 (vie.operational_health) is not applied: market data, scanner, ingestion and scheduler are not checked.");
    }
    const r = (await db.query<{ r: { checks: Record<string, Record<string, unknown>> } }>("SELECT vie.operational_health() AS r")).rows[0]!.r;
    // Storage and backups have their own richer sections below.
    return Object.entries(r.checks).filter(([k]) => k !== "storage" && k !== "backups").map(([k, v]) => {
      const raw = String(v["status"] ?? "unavailable");
      const status: HealthStatus = raw === "ok" || raw === "degraded" || raw === "failing" ? raw : "unavailable";
      return section("operational:" + k, status, status === "unavailable" ? "not_configured" : k === "marketData" || k === "dailyEngine" ? "stale" : "threshold",
        k + ": " + raw, v);
    });
  }));

  sections.push(...await guarded("storage", async () => {
    const s = await collectStorageReport(db, i.quotaBytes ?? 500_000_000);
    const c = s.capacity.status;
    const status: HealthStatus = c === "over_quota" || c === "critical" ? "failing" : c === "warning" ? "degraded" : "ok";
    return section("storage", status, "threshold", "Database " + s.databaseBytes + " of " + s.quotaBytes + " bytes (" + c + ").", { capacity: s.capacity });
  }));

  sections.push(...await guarded("backups", async () => {
    const repo = new BackupRepository(db);
    const st = await repo.status();
    const records = (await repo.manifests(500)).map(m => ({ backupId: m.backupId, status: m.status, createdAt: m.createdAt }));
    const f = backupFreshness({ records, nowMs: i.nowMs, maxAgeHours: i.backupMaxAgeHours, failedJobs: Number(st["failedJobs"] ?? 0),
      lastRestoreTestResult: (st["lastRestoreTestResult"] as string | null) ?? null, readinessReasons: i.backupReadinessReasons });
    const status: HealthStatus = f.exitCode === 2 ? "failing" : f.exitCode === 1 ? "degraded" : "ok";
    return section("backups", status, f.status === "stale" || f.status === "missing" ? "stale" : "threshold", "Backups " + f.status + ".", f as unknown as Record<string, unknown>);
  }));

  sections.push(section("telegram:adapter", i.telegram.ready ? "ok" : "not_checked", i.telegram.ready ? null : "not_configured",
    i.telegram.ready ? "Telegram sender configured." : "Telegram sending is not configured in this process (expected while delivery is unapproved).", { reasons: i.telegram.reasons }));

  // Policy: no fundamentals source may be enabled unless the owner approved fundamentals ingestion.
  sections.push(...await guarded("fundamentals", async () => {
    if (!await regclass(db, "vie.fi_content_sources")) return section("fundamentals", "not_checked", "missing_migration", "Fundamentals schema (042) is not applied.");
    const enabled = (await db.query<{ source_id: string }>("SELECT source_id FROM vie.fi_content_sources WHERE enabled ORDER BY source_id")).rows.map(r => r.source_id);
    if (enabled.length > 0 && !i.approvedCapabilities.has("fundamentals_ingestion")) {
      return section("fundamentals", "failing", "policy_violation", enabled.length + " fundamentals source(s) enabled without an owner approval for fundamentals ingestion.", { enabled });
    }
    return section("fundamentals", "ok", null, enabled.length === 0 ? "No fundamentals source is enabled." : enabled.length + " approved source(s) enabled.", { enabled });
  }));

  // Policy: research strategies stay out of production; only approved engines may write signals.
  sections.push(...await guarded("strategies", async () => {
    if (!await regclass(db, "vie.signals")) return section("strategies", "not_checked", "missing_migration", "Signal table not present.");
    const rows = (await db.query<{ strategy_id: string; n: string }>(
      "SELECT strategy_id, count(*)::text AS n FROM vie.signals WHERE created_at > now() - interval '7 days' GROUP BY strategy_id ORDER BY strategy_id")).rows;
    const active = rows.map(r => r.strategy_id);
    if (active.length > 0 && !i.approvedCapabilities.has("strategy_engine")) {
      return section("strategies", "failing", "policy_violation", "Signals were written in the last 7 days but the strategy engine is not owner-approved.", { recent: rows });
    }
    return section("strategies", "ok", null, active.length === 0 ? "No strategy wrote signals in the last 7 days." : "Approved engine wrote signals.", { recent: rows });
  }));

  if (i.productHealth === undefined) {
    sections.push(section("api", "not_checked", "not_configured", "Product API probe not configured (set SPATIUM_PRODUCT_HEALTH_URL to probe /health)."));
  } else {
    const probe = i.productHealth;
    sections.push(...await guarded("api", async () => {
      const r = await probe();
      return section("api", r.ok ? "ok" : "failing", "error", "Product /health answered HTTP " + r.status + ".", { httpStatus: r.status });
    }));
  }

  return combineHealth(sections, i.nowMs);
}
