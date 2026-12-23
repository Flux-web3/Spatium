import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BackupRepository, canonicalJson, loadMigrationFiles, validateSchema, type Database, type Queryable } from "@vie-mavi/persistence";
import { decryptFile, encryptFile, sha256File, ENCRYPTION_ALGORITHM, ENCRYPTION_FORMAT_VERSION, type KeyProvider } from "./crypto.js";
import type { BackupDestination } from "./destination.js";
import { runTool, toolMajorVersion, type PgConnection, type PgToolsConfig } from "./pg-tools.js";

/**
 * Encrypted logical backups of schemas vie, vie_app (SPATIUM product, VIE-009) and vie_pub (VIE-002).
 *
 * Sequence: durable job lease → schema/migration health → REPEATABLE READ
 * snapshot (integrity summary and pg_dump use the SAME exported snapshot) →
 * pg_dump custom format (internally compressed) → AES-256-GCM encryption →
 * verify (decrypt round-trip hash, pg_restore --list readability) → atomic
 * promotion → manifest → job completion. An artifact is promoted only after
 * verification; a failed or interrupted run never replaces a previous
 * verified backup. Runtime secrets are never part of the artifact or manifest.
 */
export const BACKUP_ENGINE_VERSION = "spatium-backup-engine-v1";
export const BACKUP_SCHEMAS = ["vie", "vie_app", "vie_pub"] as const;
/**
 * Tables whose structure is backed up but whose rows are not: the market scanner's 5-minute working set (pruned after
 * nine days and re-collected from the exchanges) and its in-flight HTTP requests. Volume-surge events, alerts and daily
 * candles are kept. After a restore the scanner has no baseline for up to baseline_days and makes no decision until it
 * has one (it never alerts on an incomplete baseline).
 */
export const BACKUP_DATA_EXCLUDED = ["vie.scan_bars", "vie.scan_requests"] as const;
const DATA_EXCLUDED_MARK = "data-excluded";

/**
 * Backup coverage.
 * - "operational" (the Build 24 default for routine daily backups) leaves out the rows of BACKUP_DATA_EXCLUDED.
 * - "complete" keeps every row of every table in the application schemas, including vie.scan_bars and
 *   vie.scan_requests. Where pg_cron exists it also captures the cron.job definitions as a second encrypted
 *   artifact: several production jobs were created outside the migrations and could not be rebuilt from the
 *   repository. Use it before any production migration or cleanup.
 *
 * Supabase platform schemas (auth, storage, realtime, net, vault, supabase_migrations) are not dumped in either
 * mode. They are platform-managed, need Supabase's roles to restore, and are not touched by SPATIUM migrations;
 * vault holds credential material and is never exported.
 */
export type BackupCoverage = "operational" | "complete";

export function dataExcludedFor(coverage: BackupCoverage): readonly string[] {
  return coverage === "complete" ? [] : BACKUP_DATA_EXCLUDED;
}

export interface IntegritySummary {
  readonly tables: Readonly<Record<string, { readonly rows: number; readonly md5: string }>>;
  readonly views: readonly string[];
  readonly triggers: readonly string[];
  readonly constraints: number;
  readonly functions: readonly string[];
}

export async function integritySummary(c: Queryable, dataExcluded: readonly string[] = BACKUP_DATA_EXCLUDED): Promise<IntegritySummary> {
  const tables = (await c.query<{ schemaname: string; tablename: string }>(
    "SELECT schemaname, tablename FROM pg_tables WHERE schemaname = ANY($1::text[]) ORDER BY 1, 2", [BACKUP_SCHEMAS]
  )).rows;
  const out: Record<string, { rows: number; md5: string }> = {};
  for (const t of tables) {
    if (dataExcluded.includes(t.schemaname + "." + t.tablename)) {
      out[t.schemaname + "." + t.tablename] = { rows: 0, md5: DATA_EXCLUDED_MARK };
      continue;
    }
    const q = `SELECT count(*)::text AS n, coalesce(md5(string_agg(x::text, E'\\n' ORDER BY x::text)), md5('')) AS h FROM "${t.schemaname}"."${t.tablename}" x`;
    const r = (await c.query<{ n: string; h: string }>(q)).rows[0]!;
    out[t.schemaname + "." + t.tablename] = { rows: Number(r.n), md5: r.h };
  }
  const views = (await c.query<{ v: string }>("SELECT schemaname || '.' || viewname AS v FROM pg_views WHERE schemaname = ANY($1::text[]) ORDER BY 1", [BACKUP_SCHEMAS])).rows.map(r => r.v);
  const triggers = (await c.query<{ t: string }>(
    `SELECT n.nspname || '.' || c.relname || ':' || t.tgname AS t FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal AND n.nspname = ANY($1::text[]) ORDER BY 1`, [BACKUP_SCHEMAS]
  )).rows.map(r => r.t);
  const constraints = Number((await c.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace WHERE n.nspname = ANY($1::text[])", [BACKUP_SCHEMAS]
  )).rows[0]!.n);
  const functions = (await c.query<{ f: string }>(
    "SELECT n.nspname || '.' || p.proname AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ANY($1::text[]) ORDER BY 1", [BACKUP_SCHEMAS]
  )).rows.map(r => r.f);
  return { tables: out, views, triggers, constraints, functions };
}

export interface BackupOptions {
  readonly destination: BackupDestination;
  readonly keys: KeyProvider;
  readonly keyReference: string;
  readonly tools: PgToolsConfig;
  /** Connection the tools use (inside the container for docker mode). */
  readonly toolConnection: PgConnection;
  readonly migrationsDir: string;
  readonly workerId: string;
  readonly recordClass: "production" | "test_only";
  readonly buildCommit: string;
  /** Defaults to "operational" (Build 24 behaviour). "complete" is required before production migrations. */
  readonly coverage?: BackupCoverage;
  readonly jobKey?: string;
  readonly leaseMs?: number;
  readonly now?: () => number;
  /** Test hook: simulate an interruption at a named step. */
  readonly failAt?: "after_dump" | "after_encrypt" | "before_promote";
}

export interface BackupResult {
  readonly status: "completed" | "skipped_concurrent" | "failed";
  readonly backupId: string | null;
  readonly manifest: Record<string, unknown> | null;
  readonly error: string | null;
}

export function newBackupId(nowMs: number): string {
  return "bk-" + new Date(nowMs).toISOString().replace(/[-:]/gu, "").replace(/\..*$/u, "").toLowerCase() + "-" + randomBytes(4).toString("hex");
}

export async function runBackup(db: Database, o: BackupOptions): Promise<BackupResult> {
  const now = o.now ?? Date.now;
  const repo = new BackupRepository(db);
  const jobKey = o.jobKey ?? "manual:" + new Date(now()).toISOString();
  await repo.ensureJob(jobKey, now());
  const job = await repo.claim(o.workerId, o.leaseMs ?? 3_600_000, 3, jobKey);
  if (job === null) return { status: "skipped_concurrent", backupId: null, manifest: null, error: "another backup holds the lease (or the job is not runnable)" };
  const work = mkdtempSync(path.join(tmpdir(), "spatium-backup-"));
  const backupId = newBackupId(now());
  try {
    // 1. Schema and migration health.
    const files = await loadMigrationFiles(o.migrationsDir);
    // A backup must capture the currently applied schema even when newer migrations are pending.
    // Keep strict checksum/unknown-version checks; only pending known migrations are allowed here.
    const schema = await validateSchema(db, files, { allowPending: true });
    if (schema.status !== "ok") throw new Error("Schema not healthy: " + JSON.stringify(schema));
    const dumpMajor = await toolMajorVersion(o.tools, "pg_dump", o.toolConnection);
    const server = (await db.query<{ v: string; db: string; sysid: string | null }>(
      "SELECT current_setting('server_version_num') AS v, current_database() AS db, (SELECT system_identifier::text FROM pg_control_system()) AS sysid"
    ).catch(async () => db.query<{ v: string; db: string; sysid: string | null }>("SELECT current_setting('server_version_num') AS v, current_database() AS db, NULL::text AS sysid"))).rows[0]!;
    const serverMajor = Math.floor(Number(server.v) / 10000);
    if (dumpMajor < serverMajor) throw new Error("pg_dump " + dumpMajor + " cannot back up PostgreSQL " + serverMajor + " (client tools must be >= server major).");
    const plain = path.join(work, "dump.pgcustom");
    const cronPlain = path.join(work, "cron.pgcustom");
    const coverage: BackupCoverage = o.coverage ?? "operational";
    const excluded = dataExcludedFor(coverage);
    let cronJobs: { jobname: string; schedule: string; active: boolean; command_sha256: string }[] | null = null;
    // 2. Consistent snapshot shared by the integrity summary and pg_dump.
    const summary = await db.withSessionClient(async client => {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      try {
        const snapshot = (await client.query<{ s: string }>("SELECT pg_export_snapshot() AS s")).rows[0]!.s;
        const s = await integritySummary(client, excluded);
        await runTool(o.tools, "pg_dump", ["--format=custom", "--snapshot=" + snapshot, ...BACKUP_SCHEMAS.flatMap(n => ["--schema=" + n]),
          ...excluded.map(t => "--exclude-table-data=" + t), "--no-password"],
          o.toolConnection, { stdoutFile: plain });
        if (coverage === "complete" && (await client.query<{ ok: boolean }>("SELECT to_regclass('cron.job') IS NOT NULL AS ok")).rows[0]!.ok) {
          // Job definitions only (not run history). Commands are recorded in the manifest by hash, never in clear.
          cronJobs = (await client.query<{ jobname: string; schedule: string; active: boolean; command_sha256: string }>(
            "SELECT coalesce(jobname, '') AS jobname, schedule, active, encode(sha256(convert_to(command, 'UTF8')), 'hex') AS command_sha256 FROM cron.job ORDER BY 1, 2"
          )).rows;
          await runTool(o.tools, "pg_dump", ["--format=custom", "--snapshot=" + snapshot, "--data-only", "--table=cron.job", "--no-password"],
            o.toolConnection, { stdoutFile: cronPlain });
        }
        await client.query("COMMIT");
        return s;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
    if (o.failAt === "after_dump") throw new Error("simulated interruption after dump");
    const migrations = (await db.query<{ version: string; checksum: string | null }>("SELECT version, checksum FROM vie.schema_migrations ORDER BY version")).rows;
    const roles = (await db.query<{ rolname: string; rolcanlogin: boolean }>(
      `SELECT DISTINCT r.rolname, r.rolcanlogin FROM pg_roles r
        WHERE r.rolname IN (SELECT grantee FROM information_schema.role_table_grants WHERE table_schema = ANY($1::text[])
                            UNION SELECT grantee FROM information_schema.role_usage_grants WHERE object_schema = ANY($1::text[]))
          AND r.rolname NOT IN (current_user, 'PUBLIC') ORDER BY 1`, [BACKUP_SCHEMAS]
    )).rows;
    const plainSha = await sha256File(plain);
    // 3. Readability of the plaintext archive.
    const listing = await runTool(o.tools, "pg_restore", ["--list"], o.toolConnection, { stdinFile: plain });
    if (!listing.includes("SCHEMA - vie") && !listing.includes("SCHEMA - vie ")) throw new Error("pg_restore --list did not show schema vie");
    // 4. Encrypt + verify by authenticated round trip.
    const artifact = path.join(work, backupId + ".spatium-backup");
    const createdAt = new Date(now()).toISOString();
    await encryptFile(plain, artifact, o.keys.key(o.keyReference), { backupId, keyReference: o.keyReference, createdAt });
    if (o.failAt === "after_encrypt") throw new Error("simulated interruption after encryption");
    const roundTrip = path.join(work, "verify.pgcustom");
    await decryptFile(artifact, roundTrip, o.keys);
    if ((await sha256File(roundTrip)) !== plainSha) throw new Error("Decrypted artifact differs from the dump");
    rmSync(roundTrip, { force: true });
    const artifactSha = await sha256File(artifact);
    const bytes = statSync(artifact).size;
    let cronArtifact: { name: string; bytes: number; sha256: string; plaintextSha256: string } | null = null;
    const capturedCron = cronJobs as { jobname: string; schedule: string; active: boolean; command_sha256: string }[] | null;
    if (capturedCron !== null) {
      const cronName = backupId + ".cron.spatium-backup";
      const cronFile = path.join(work, cronName);
      const cronPlainSha = await sha256File(cronPlain);
      const cronListing = await runTool(o.tools, "pg_restore", ["--list"], o.toolConnection, { stdinFile: cronPlain });
      if (!/TABLE DATA cron job/u.test(cronListing)) throw new Error("pg_restore --list did not show the cron.job data");
      await encryptFile(cronPlain, cronFile, o.keys.key(o.keyReference), { backupId, keyReference: o.keyReference, createdAt });
      const cronCheck = path.join(work, "verify-cron.pgcustom");
      await decryptFile(cronFile, cronCheck, o.keys);
      if ((await sha256File(cronCheck)) !== cronPlainSha) throw new Error("Decrypted cron artifact differs from its dump");
      rmSync(cronCheck, { force: true });
      cronArtifact = { name: cronName, bytes: statSync(cronFile).size, sha256: await sha256File(cronFile), plaintextSha256: cronPlainSha };
    }
    const manifest = {
      manifestVersion: "spatium-backup-manifest-v1",
      engineVersion: BACKUP_ENGINE_VERSION,
      backupId,
      recordClass: o.recordClass,
      database: { name: server.db, systemIdentifier: server.sysid, serverVersionNum: server.v },
      schemas: [...BACKUP_SCHEMAS],
      coverage,
      dataExcluded: [...excluded],
      platformSchemas: "not dumped: auth, storage, realtime, net, vault and supabase_migrations are platform-managed, untouched by SPATIUM migrations; vault holds credentials and is never exported",
      cronJobs: capturedCron === null
        ? (coverage === "complete" ? { status: "not_present" } : { status: "not_captured_operational_coverage" })
        : { status: "captured", count: capturedCron.length, jobs: capturedCron, artifact: cronArtifact },
      migrations,
      pendingMigrations: schema.pending ?? [],
      createdAt,
      buildCommit: o.buildCommit,
      format: { tool: "pg_dump", toolMajor: dumpMajor, archive: "custom", compression: "pg_dump custom-format internal compression (zlib default)" },
      encryption: { algorithm: ENCRYPTION_ALGORITHM, format: ENCRYPTION_FORMAT_VERSION, keyProvider: o.keys.name, keyReference: o.keyReference, aad: "artifact header" },
      artifact: { name: backupId + ".spatium-backup", bytes, sha256: artifactSha, plaintextSha256: plainSha },
      requiredRoles: roles.map(r => ({ name: r.rolname, login: r.rolcanlogin })),
      integrity: summary,
      completion: "verified",
      destination: o.destination.uri,
      restoreTest: "not_yet_run",
      excludes: "No runtime secrets: no Telegram token, exchange credential, database password or encryption key material is dumped (none is stored in the database)."
    };
    if (o.failAt === "before_promote") throw new Error("simulated interruption before promotion");
    // 5. Atomic promotion, then manifest, then record.
    if (cronArtifact !== null) await o.destination.promote(path.join(work, cronArtifact.name), cronArtifact.name);
    const uri = await o.destination.promote(artifact, backupId + ".spatium-backup");
    await o.destination.writeManifest(backupId + ".manifest.json", canonicalJson(manifest));
    await repo.recordManifest({ backupId, status: "verified", manifest, artifactUri: uri, artifactSha256: artifactSha, artifactBytes: bytes,
      keyReference: o.keyReference, recordClass: o.recordClass, createdAtMs: Date.parse(createdAt) });
    await repo.complete(job.jobKey, o.workerId, backupId);
    return { status: "completed", backupId, manifest, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await repo.fail(job.jobKey, o.workerId, message).catch(() => undefined);
    return { status: "failed", backupId: null, manifest: null, error: message };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Verify a promoted artifact against its manifest: checksum, authenticated decryption and archive readability. */
export async function verifyBackup(o: { destination: BackupDestination; keys: KeyProvider; tools: PgToolsConfig; toolConnection: PgConnection; backupId: string }): Promise<{ ok: boolean; checks: Record<string, string> }> {
  const work = mkdtempSync(path.join(tmpdir(), "spatium-verify-"));
  const checks: Record<string, string> = {};
  try {
    const manifest = JSON.parse(await o.destination.readManifest(o.backupId + ".manifest.json")) as { artifact: { name: string; sha256: string; plaintextSha256: string } };
    const local = path.join(work, "artifact");
    await o.destination.fetch(manifest.artifact.name, local);
    const sha = await sha256File(local);
    checks["checksum"] = sha === manifest.artifact.sha256 ? "ok" : "mismatch";
    if (checks["checksum"] !== "ok") return { ok: false, checks };
    const plain = path.join(work, "plain");
    try {
      await decryptFile(local, plain, o.keys);
      checks["decryption"] = "ok";
    } catch (error) {
      checks["decryption"] = "failed: " + (error instanceof Error ? error.message.slice(0, 120) : "error");
      return { ok: false, checks };
    }
    checks["plaintext"] = (await sha256File(plain)) === manifest.artifact.plaintextSha256 ? "ok" : "mismatch";
    await runTool(o.tools, "pg_restore", ["--list"], o.toolConnection, { stdinFile: plain });
    checks["readability"] = "ok";
    return { ok: Object.values(checks).every(v => v === "ok"), checks };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
