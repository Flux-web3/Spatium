import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { replaySignalLifecycle } from "@vie-mavi/domain";
import { BackupRepository, Database, OutboxRepository, PortfolioRepository, SignalLifecycleRepository, loadMigrationFiles } from "@vie-mavi/persistence";
import { hashObject } from "@vie-mavi/research";
import { decryptFile, sha256File, type KeyProvider } from "./crypto.js";
import type { BackupDestination } from "./destination.js";
import { BACKUP_DATA_EXCLUDED, integritySummary, type IntegritySummary } from "./engine.js";
import { connectionFromUrl, runTool, type PgConnection, type PgToolsConfig } from "./pg-tools.js";
import { assertRestoreIsolated } from "./lifecycle.js";

/**
 * Automated restore verification into a FRESH disposable PostgreSQL
 * database. It never restores over an existing database (the target name
 * must not exist and must differ from the source), never touches the source
 * data, and drops the disposable database afterwards unless asked to keep it.
 * A local restore test proves the artifact and procedure; it does not verify
 * a managed provider's backup/PITR process.
 */
export interface RestoreTestOptions {
  readonly backupId: string;
  readonly destination: BackupDestination;
  readonly keys: KeyProvider;
  readonly tools: PgToolsConfig;
  /** Admin connection URL (host-side) used to CREATE/DROP the disposable database. */
  readonly adminUrl: string;
  /** Tool-side connection template (database is replaced by the target). */
  readonly toolConnection: PgConnection;
  /**
   * Tool-side connection to the server that hosts the disposable target (the adminUrl server). When
   * omitted, toolConnection is used, which is correct only when the target is created on the source
   * server. Set it whenever adminUrl points elsewhere, e.g. an isolated local PostgreSQL 17, so the
   * restore never lands on (and never consumes quota of) the production cluster.
   */
  readonly restoreToolConnection?: PgConnection;
  /** Source database, used only to record the restore-test result (append-only). */
  readonly source: Database | null;
  readonly sourceDatabaseName: string;
  readonly migrationsDir: string;
  readonly targetName?: string;
  readonly keep?: boolean;
  readonly now?: () => number;
  readonly environment: string;
  /** Hosts that are production databases (SPATIUM_PRODUCTION_DB_HOSTS); a restore target there is refused. */
  readonly productionHosts?: readonly string[];
}

export interface RestoreReport {
  readonly reportVersion: string;
  readonly backupId: string;
  readonly environment: string;
  readonly targetDatabase: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly result: "passed" | "failed";
  readonly checks: Readonly<Record<string, { readonly ok: boolean; readonly detail: string }>>;
  readonly recoveryGaps: readonly string[];
  readonly note: string;
}

export class RestoreRefusedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "RestoreRefusedError";
  }
}

/**
 * The restore server is reached without TLS, so it must be on this machine. This also keeps a restore test
 * off a managed production cluster: a remote admin URL is refused before any connection is opened.
 */
export function assertLocalRestoreServer(adminUrl: string): void {
  const u = new URL(adminUrl);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) && !u.searchParams.has("host") && !u.searchParams.has("hostaddr");
  if (!local) throw new RestoreRefusedError("The restore server must be an isolated PostgreSQL on this machine (loopback); a remote server is refused.");
}

function targetUrl(adminUrl: string, database: string): string {
  const u = new URL(adminUrl);
  u.pathname = "/" + database;
  return u.toString();
}

export async function restoreTest(o: RestoreTestOptions): Promise<RestoreReport> {
  assertLocalRestoreServer(o.adminUrl);
  const now = o.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const target = o.targetName ?? ("spatium_restore_" + o.backupId.replace(/[^a-z0-9]/gu, "_")).slice(0, 60);
  // The name is interpolated into CREATE/DROP DATABASE: only plain identifiers are accepted.
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(target)) throw new Error("Invalid restore target database name");
  if (!/^spatium_restore_[a-z0-9_]{3,50}$/u.test(target)) throw new RestoreRefusedError("Restore target must be a new database named spatium_restore_*.");
  if (target === o.sourceDatabaseName) throw new RestoreRefusedError("Restore target must not be the source database.");
  const admin = new Database({ connectionString: o.adminUrl, sslMode: "disable", maxConnections: 2 });
  const checks: Record<string, { ok: boolean; detail: string }> = {};
  const gaps: string[] = [];
  const work = mkdtempSync(path.join(tmpdir(), "spatium-restore-"));
  let created = false;
  try {
    const exists = (await admin.query<{ n: string }>("SELECT count(*)::text AS n FROM pg_database WHERE datname = $1", [target])).rows[0]!.n !== "0";
    if (exists) throw new RestoreRefusedError("Database " + target + " already exists; a restore never overwrites an existing database.");
    // Artifact checksum, authenticated decryption, readability.
    const manifest = JSON.parse(await o.destination.readManifest(o.backupId + ".manifest.json")) as {
      artifact: { name: string; sha256: string; plaintextSha256: string }; migrations: { version: string; checksum: string | null }[];
      integrity: IntegritySummary; requiredRoles: { name: string; login: boolean }[]; recordClass: string; schemas?: string[];
      coverage?: string; dataExcluded?: string[];
      cronJobs?: { status: string; count?: number; artifact?: { name: string; sha256: string; plaintextSha256: string } | null };
      database?: { systemIdentifier?: string | number | null } };
    // Source/target separation (Build 24): refuse production hosts, and in production refuse the source cluster.
    const targetSysid = (await admin.query<{ id: string }>("SELECT system_identifier::text AS id FROM pg_control_system()")).rows[0]!.id;
    const sourceSysid = manifest.database?.systemIdentifier === undefined || manifest.database.systemIdentifier === null ? null : String(manifest.database.systemIdentifier);
    try {
      const iso = assertRestoreIsolated({ environment: o.environment, adminUrl: o.adminUrl, sourceSystemIdentifier: sourceSysid, targetSystemIdentifier: targetSysid, productionHosts: o.productionHosts ?? [] });
      checks["isolation"] = { ok: true, detail: iso.detail };
    } catch (e) {
      throw new RestoreRefusedError((e as Error).message);
    }
    const local = path.join(work, "artifact");
    await o.destination.fetch(manifest.artifact.name, local);
    checks["artifact_checksum"] = { ok: (await sha256File(local)) === manifest.artifact.sha256, detail: "sha256 vs manifest" };
    if (!checks["artifact_checksum"].ok) throw new Error("artifact checksum mismatch");
    const plain = path.join(work, "plain");
    await decryptFile(local, plain, o.keys);
    checks["decryption"] = { ok: true, detail: "AES-256-GCM authenticated" };
    checks["plaintext_hash"] = { ok: (await sha256File(plain)) === manifest.artifact.plaintextSha256, detail: "decrypted dump sha256 vs manifest" };
    await runTool(o.tools, "pg_restore", ["--list"], o.toolConnection, { stdinFile: plain });
    checks["archive_readable"] = { ok: true, detail: "pg_restore --list" };
    checks["coverage"] = { ok: true, detail: (manifest.coverage ?? "operational") + "; data excluded: " + ((manifest.dataExcluded ?? []).join(",") || "none") };
    if (manifest.cronJobs?.status === "captured" && manifest.cronJobs.artifact) {
      // The cron.job definitions are verified (checksum, authenticated decryption, readable archive) but not loaded:
      // the isolated restore server has no pg_cron, and scheduling jobs on a restore copy would be wrong anyway.
      const cronLocal = path.join(work, "cron-artifact");
      await o.destination.fetch(manifest.cronJobs.artifact.name, cronLocal);
      const cronSumOk = (await sha256File(cronLocal)) === manifest.cronJobs.artifact.sha256;
      const cronPlain = path.join(work, "cron-plain");
      await decryptFile(cronLocal, cronPlain, o.keys);
      const cronPlainOk = (await sha256File(cronPlain)) === manifest.cronJobs.artifact.plaintextSha256;
      const listing = await runTool(o.tools, "pg_restore", ["--list"], o.toolConnection, { stdinFile: cronPlain });
      const ok = cronSumOk && cronPlainOk && /TABLE DATA cron job/u.test(listing);
      checks["cron_job_definitions"] = { ok, detail: String(manifest.cronJobs.count ?? 0) + " job definitions; checksum " + (cronSumOk ? "ok" : "mismatch") + "; decrypted and readable; not loaded (restore server has no pg_cron)" };
    }
    // Fresh database + required roles (NOLOGIN, no passwords).
    await admin.query(`CREATE DATABASE "${target}"`);
    created = true;
    checks["database_created"] = { ok: true, detail: target };
    for (const role of manifest.requiredRoles) {
      if (!/^[a-z_][a-z0-9_]{1,62}$/u.test(role.name)) throw new Error("Invalid role name in manifest");
      await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role.name}') THEN CREATE ROLE ${role.name} NOLOGIN; END IF; END $$`);
    }
    await runTool(o.tools, "pg_restore", ["--no-owner", "--exit-on-error", "--single-transaction", "--dbname=" + target], { ...(o.restoreToolConnection ?? o.toolConnection), database: target }, { stdinFile: plain });
    checks["restore"] = { ok: true, detail: "pg_restore --single-transaction completed" };
    const restored = new Database({ connectionString: targetUrl(o.adminUrl, target), sslMode: "disable", maxConnections: 2 });
    try {
      // Backups taken before migration 013 hold vie and vie_pub only; the manifest says which schemas to expect.
      const expectedSchemas = [...(manifest.schemas ?? ["vie", "vie_pub"])].sort();
      const schemas = (await restored.query<{ n: string }>("SELECT nspname AS n FROM pg_namespace WHERE nspname IN ('vie', 'vie_app', 'vie_pub') ORDER BY 1")).rows.map(r => r.n);
      checks["schemas"] = { ok: schemas.join(",") === expectedSchemas.join(","), detail: schemas.join(",") };
      const migrations = (await restored.query<{ version: string; checksum: string | null }>("SELECT version, checksum FROM vie.schema_migrations ORDER BY version")).rows;
      const files = await loadMigrationFiles(o.migrationsDir);
      const fileSums = new Map(files.map(f => [f.version, f.checksum]));
      const norm = (list: readonly { version: string; checksum: string | null }[]): string => list.map(m => m.version + "=" + String(m.checksum)).join("|");
      checks["migrations_match_manifest"] = { ok: norm(migrations) === norm(manifest.migrations), detail: migrations.map(m => m.version).join(",") };
      const mismatched = migrations.filter(m => m.checksum !== null && fileSums.get(m.version) !== undefined && fileSums.get(m.version) !== m.checksum).map(m => m.version);
      checks["migration_checksums_vs_files"] = { ok: mismatched.length === 0, detail: mismatched.length === 0 ? "all match" : "mismatch: " + mismatched.join(",") };
      // Row-level integrity: every table's row count and content hash equals the backup-time snapshot.
      const summary = await integritySummary(restored, manifest.dataExcluded ?? BACKUP_DATA_EXCLUDED);
      const tableProblems: string[] = [];
      for (const [table, expected] of Object.entries(manifest.integrity.tables)) {
        const got = summary.tables[table];
        if (got === undefined) tableProblems.push(table + ": missing");
        else if (got.rows !== expected.rows) tableProblems.push(table + ": rows " + got.rows + " != " + expected.rows);
        else if (got.md5 !== expected.md5) tableProblems.push(table + ": content hash differs");
      }
      for (const table of Object.keys(summary.tables)) if (manifest.integrity.tables[table] === undefined) tableProblems.push(table + ": unexpected table");
      checks["table_integrity"] = { ok: tableProblems.length === 0, detail: tableProblems.length === 0 ? Object.keys(summary.tables).length + " tables reconcile" : tableProblems.slice(0, 20).join("; ") };
      checks["views"] = { ok: JSON.stringify(summary.views) === JSON.stringify(manifest.integrity.views), detail: summary.views.length + " views" };
      checks["triggers"] = { ok: JSON.stringify(summary.triggers) === JSON.stringify(manifest.integrity.triggers), detail: summary.triggers.length + " triggers (append-only guards included)" };
      checks["constraints"] = { ok: summary.constraints === manifest.integrity.constraints, detail: summary.constraints + " constraints" };
      checks["functions"] = { ok: JSON.stringify(summary.functions) === JSON.stringify(manifest.integrity.functions), detail: summary.functions.length + " functions" };
      // Publication reader isolation.
      checks["publication_reader_isolation"] = await publicationIsolation(restored);
      // Append-only enforcement still active after restore.
      checks["append_only_enforced"] = await appendOnlyEnforced(restored);
      // Domain reconciliations.
      checks["signal_lifecycle_replay"] = await signalReplay(restored);
      checks["portfolio_reconciliation"] = await portfolioReconciliation(restored);
      checks["report_snapshot_hashes"] = await reportHashes(restored);
      checks["coverage_report_hashes"] = await coverageHashes(restored);
      const outbox = await new OutboxRepository(restored).reconcile();
      const realProblems = outbox.problems.filter(p => p.problem !== "expired_lease");
      for (const p of outbox.problems.filter(x => x.problem === "expired_lease")) gaps.push("notification " + p.notificationId + " held a lease at backup time: run notifications:reconcile (sending → delivery_unknown, never blindly resent)");
      checks["notification_outbox"] = { ok: realProblems.length === 0, detail: outbox.checked + " rows; " + (realProblems.length === 0 ? "consistent" : realProblems.slice(0, 10).map(p => p.problem).join(",")) };
      const rights = (await restored.query<{ e: string; h: string; orphan: string }>(
        `SELECT (SELECT count(*) FROM vie.provider_entitlements)::text AS e, (SELECT count(*) FROM vie.entitlement_history)::text AS h,
                (SELECT count(*) FROM vie.provider_entitlements p WHERE NOT EXISTS (SELECT 1 FROM vie.entitlement_history x WHERE x.entitlement_id = p.entitlement_id))::text AS orphan`
      )).rows[0]!;
      checks["rights_evidence"] = { ok: rights.orphan === "0", detail: rights.e + " entitlements, " + rights.h + " history rows, " + rights.orphan + " without history" };
    } finally {
      await restored.close();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof RestoreRefusedError) throw error;
    checks["fatal"] = { ok: false, detail: message.slice(0, 500) };
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (created && o.keep !== true) await admin.query(`DROP DATABASE IF EXISTS "${target}" WITH (FORCE)`).catch(() => undefined);
    await admin.close();
  }
  const endedAt = new Date(now()).toISOString();
  const result: "passed" | "failed" = Object.values(checks).length > 0 && Object.values(checks).every(c => c.ok) ? "passed" : "failed";
  const report: RestoreReport = {
    reportVersion: "spatium-restore-report-v1", backupId: o.backupId, environment: o.environment, targetDatabase: target, startedAt, endedAt, result,
    checks, recoveryGaps: gaps,
    note: "Local restore test of a SPATIUM logical backup into a disposable PostgreSQL database. Not a managed-provider backup/PITR verification."
  };
  if (o.source !== null) {
    await new BackupRepository(o.source).recordRestoreTest({ backupId: o.backupId, target, startedAtMs: Date.parse(startedAt), endedAtMs: Date.parse(endedAt), result,
      report: report as unknown as Record<string, unknown> });
  }
  return report;
}

async function publicationIsolation(db: Database): Promise<{ ok: boolean; detail: string }> {
  const role = (await db.query<{ n: string }>("SELECT count(*)::text AS n FROM pg_roles WHERE rolname = 'vie_publication_reader'")).rows[0]!.n;
  if (role === "0") return { ok: false, detail: "role vie_publication_reader missing" };
  return db.withSessionClient(async c => {
    const outcomes: string[] = [];
    await c.query("BEGIN");
    try {
      // Supabase's admin login may have ADMIN OPTION but SET FALSE for this
      // restricted role. Grant SET only inside this probe transaction; every
      // exit path rolls back, restoring the original cluster membership.
      await c.query(`DO $grant$
        BEGIN
          EXECUTE format('GRANT vie_publication_reader TO %I WITH SET TRUE', session_user);
        END
        $grant$;`);
      await c.query("SET LOCAL ROLE vie_publication_reader");
      await c.query("SELECT count(*) FROM vie_pub.v_status");
      outcomes.push("reads vie_pub.v_status");
      for (const [label, sql] of [["private vie.signals", "SELECT 1 FROM vie.signals LIMIT 1"], ["private vie.notification_outbox", "SELECT 1 FROM vie.notification_outbox LIMIT 1"],
        ["write vie_pub.published_signals", "DELETE FROM vie_pub.published_signals"]] as const) {
        await c.query("SAVEPOINT probe");
        try {
          await c.query(sql);
          await c.query("ROLLBACK");
          return { ok: false, detail: "publication reader could access " + label };
        } catch {
          await c.query("ROLLBACK TO SAVEPOINT probe");
          outcomes.push("denied " + label);
        }
      }
      await c.query("ROLLBACK");
      return { ok: true, detail: outcomes.join("; ") };
    } catch (error) {
      await c.query("ROLLBACK").catch(() => undefined);
      return { ok: false, detail: "isolation check could not run: " + (error instanceof Error ? error.message.slice(0, 160) : "error") };
    }
  });
}

async function appendOnlyEnforced(db: Database): Promise<{ ok: boolean; detail: string }> {
  return db.withSessionClient(async c => {
    const before = Number((await c.query<{ n: string }>("SELECT count(*)::text AS n FROM vie.audit_events")).rows[0]!.n);
    if (before === 0) return { ok: true, detail: "no audit rows to probe; append-only triggers compared by name" };
    await c.query("BEGIN");
    try {
      await c.query("DELETE FROM vie.audit_events WHERE audit_event_id IN (SELECT audit_event_id FROM vie.audit_events LIMIT 1)");
      await c.query("ROLLBACK");
      return { ok: false, detail: "audit_events delete was not refused" };
    } catch {
      await c.query("ROLLBACK");
      return { ok: true, detail: "audit_events delete refused" };
    }
  });
}

async function signalReplay(db: Database): Promise<{ ok: boolean; detail: string }> {
  const repo = new SignalLifecycleRepository(db);
  let n = 0;
  const problems: string[] = [];
  for (const cls of ["forward_shadow", "backtest"] as const) {
    for (const s of await repo.loadAll(cls)) {
      n += 1;
      const view = replaySignalLifecycle(s.issuance, s.events);
      const stored = (await db.query<{ signal_state: string; last_event_sequence: number }>("SELECT signal_state, last_event_sequence FROM vie.signals WHERE signal_id = $1", [s.signalUuid])).rows[0]!;
      if (stored.signal_state !== view.state || stored.last_event_sequence !== view.lastSequence) problems.push(s.issuance.signalId);
    }
  }
  return { ok: problems.length === 0, detail: n + " signals replayed" + (problems.length === 0 ? "; projections match" : "; mismatched: " + problems.slice(0, 5).join(",")) };
}

async function portfolioReconciliation(db: Database): Promise<{ ok: boolean; detail: string }> {
  const runs = (await db.query<{ run_id: string }>("SELECT run_id FROM vie.portfolio_runs ORDER BY created_at")).rows;
  const repo = new PortfolioRepository(db);
  const failed: string[] = [];
  for (const r of runs) for (const row of await repo.reconciliation(r.run_id)) if (!row.ok) failed.push(r.run_id + ":" + row.check_name);
  return { ok: failed.length === 0, detail: runs.length + " portfolio runs" + (failed.length === 0 ? " reconcile" : "; failed: " + failed.slice(0, 5).join(",")) };
}

async function reportHashes(db: Database): Promise<{ ok: boolean; detail: string }> {
  const rows = (await db.query<{ snapshot_id: string; content: unknown; content_hash: string }>("SELECT snapshot_id, content, content_hash FROM vie.report_snapshots")).rows;
  const bad = rows.filter(r => hashObject(r.content) !== r.content_hash).map(r => r.snapshot_id);
  return { ok: bad.length === 0, detail: rows.length + " report snapshots" + (bad.length === 0 ? "; content hashes recompute" : "; mismatched " + bad.length) };
}

async function coverageHashes(db: Database): Promise<{ ok: boolean; detail: string }> {
  const rows = (await db.query<{ report_id: string; report: unknown; report_hash: string }>("SELECT report_id, report, report_hash FROM vie.candle_coverage_reports")).rows;
  const bad = rows.filter(r => hashObject(r.report) !== r.report_hash).map(r => r.report_id);
  return { ok: bad.length === 0, detail: rows.length + " coverage reports" + (bad.length === 0 ? "; hashes recompute" : "; mismatched " + bad.length) };
}

export { connectionFromUrl };
