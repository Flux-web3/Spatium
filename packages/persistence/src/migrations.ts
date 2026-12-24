import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Database } from "./database.js";

export interface MigrationFile {
  readonly version: string;
  readonly upPath: string;
  readonly sql: string;
  readonly checksum: string;
}

/** Advisory lock key that serialises concurrent migration runners. */
const MIGRATION_LOCK_KEY = 4_216_001_003;

export async function loadMigrationFiles(directory: string): Promise<readonly MigrationFile[]> {
  const names = (await readdir(directory)).filter(name => /^\d{3}_[a-z0-9_]+\.up\.sql$/u.test(name)).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    const upPath = path.join(directory, name);
    const sql = await readFile(upPath, "utf8");
    files.push({
      version: name.replace(/\.up\.sql$/u, ""),
      upPath,
      sql,
      checksum: createHash("sha256").update(sql).digest("hex")
    });
  }
  for (let index = 0; index < files.length; index += 1) {
    const expected = String(index + 1).padStart(3, "0");
    if (!files[index]?.version.startsWith(expected + "_")) {
      throw new Error("Migration files must be contiguous from 001; missing " + expected + ".");
    }
  }
  return files;
}

export interface AppliedRow {
  readonly version: string;
  readonly checksum: string | null;
  /**
   * Declared by the migration itself in vie.schema_migration_compatibility (051): the release before it keeps
   * working after it is applied (an expand change). Absent or false means not declared.
   */
  readonly previousReleaseCompatible?: boolean;
}

/** Ledger reads are bounded in the database, so an abandoned check cannot hold a pooled connection on a lock. */
export interface LedgerReadOptions {
  readonly statementTimeoutMs?: number;
}

/**
 * Where the applied-migration ledger is read from. The worker and migration runner read the table itself. The
 * product runtime (vie_product_app, no USAGE on schema vie) reads the version/checksum view that migration 051
 * adds. Both are validated by the same rules in evaluateLedger.
 */
export type LedgerSource = "vie.schema_migrations" | "vie_app.v_schema_migrations";
export const PRODUCT_LEDGER_VIEW: LedgerSource = "vie_app.v_schema_migrations";

type Q = { query<R extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }> };

async function bounded<T>(db: Database, options: LedgerReadOptions, read: (q: Q) => Promise<T>): Promise<T> {
  const ms = options.statementTimeoutMs;
  if (ms === undefined) return read(db as unknown as Q);
  if (!Number.isInteger(ms) || ms < 100 || ms > 600_000) throw new Error("statementTimeoutMs must be an integer between 100 and 600000.");
  return db.withTransaction(async client => {
    await client.query("SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $1, true)", [String(ms) + "ms"]);
    return read(client as unknown as Q);
  });
}

async function ledgerViewRows(db: Database, options: LedgerReadOptions = {}): Promise<readonly AppliedRow[] | null> {
  return bounded(db, options, async q => {
    const exists = await q.query<{ present: boolean }>("SELECT to_regclass('vie_app.v_schema_migrations') IS NOT NULL AS present");
    if (exists.rows[0]?.present !== true) return null;
    return (await q.query<{ version: string; checksum: string | null; compatible: boolean }>(
      "SELECT version, checksum, previous_release_compatible AS compatible FROM vie_app.v_schema_migrations ORDER BY version"
    )).rows.map(r => ({ version: r.version, checksum: r.checksum, previousReleaseCompatible: r.compatible === true }));
  });
}

async function readLedger(q: Q): Promise<{ readonly rows: readonly AppliedRow[]; readonly hasChecksum: boolean } | null> {
  const exists = await q.query<{ present: boolean; compat: boolean }>(
    "SELECT to_regclass('vie.schema_migrations') IS NOT NULL AS present, to_regclass('vie.schema_migration_compatibility') IS NOT NULL AS compat"
  );
  if (exists.rows[0]?.present !== true) return null;
  const column = await q.query<{ present: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'vie' AND table_name = 'schema_migrations' AND column_name = 'checksum') AS present"
  );
  const hasChecksum = column.rows[0]?.present === true;
  const checksum = hasChecksum ? "m.checksum" : "NULL::text";
  const compatible = exists.rows[0]?.compat === true ? "coalesce(c.previous_release_compatible, false)" : "false";
  const join = exists.rows[0]?.compat === true ? " LEFT JOIN vie.schema_migration_compatibility c ON c.version = m.version" : "";
  const rows = await q.query<{ version: string; checksum: string | null; compatible: boolean }>(
    `SELECT m.version, ${checksum} AS checksum, ${compatible} AS compatible FROM vie.schema_migrations m${join} ORDER BY m.version`
  );
  return { hasChecksum, rows: rows.rows.map(r => ({ version: r.version, checksum: r.checksum, previousReleaseCompatible: r.compatible === true })) };
}

async function appliedMigrations(db: Database, options: LedgerReadOptions = {}): Promise<readonly AppliedRow[] | null> {
  return bounded(db, options, async q => (await readLedger(q))?.rows ?? null);
}

export interface MigrationReport {
  readonly applied: readonly string[];
  readonly alreadyApplied: readonly string[];
}

export interface ApplyMigrationsOptions {
  /**
   * Session lock_timeout for the migration transactions. A migration that needs an ACCESS EXCLUSIVE lock (DROP
   * TRIGGER, DROP INDEX) then fails and rolls back instead of queueing every reader and writer behind it.
   */
  readonly lockTimeoutMs?: number;
  /**
   * How long the server keeps this session while the runner sends nothing, inside or outside a transaction (default
   * 10 s). A runner that froze or lost its network would otherwise keep its table locks, and the scanner waiting, until
   * the connection died. The queries follow each other within milliseconds, so a working runner never reaches it.
   */
  readonly idleTimeoutMs?: number;
  /** Every migration this build ships, when `files` is only one stage of them. Defaults to `files`. */
  readonly shipped?: readonly MigrationFile[];
}

/** The pending prefix up to and including `to` (inclusive). Refuses an unknown target so a typo cannot apply everything. */
export function migrationsThrough(files: readonly MigrationFile[], to: string | undefined): readonly MigrationFile[] {
  if (to === undefined) return files;
  if (!files.some(f => f.version === to)) throw new Error("Unknown migration target " + to + ".");
  return files.filter(f => f.version <= to);
}

/** Versions in `files` not yet recorded in vie.schema_migrations (read-only). */
export async function pendingMigrations(db: Database, files: readonly MigrationFile[]): Promise<readonly string[]> {
  const applied = new Set(((await appliedMigrations(db)) ?? []).map(row => row.version));
  return files.filter(f => !applied.has(f.version)).map(f => f.version);
}

/**
 * Why this ledger must not be migrated, or []. Besides the shared rules (known versions, matching checksums) the
 * applied versions must be an unbroken prefix of the shipped ones. A database from before the checksum column
 * existed has none recorded; that alone is accepted, and its checksums are recorded once the column exists.
 */
export function unexpectedLedgerState(rows: readonly AppliedRow[], shipped: readonly MigrationFile[], hasChecksum = true): readonly string[] {
  const result = evaluateLedger(rows, shipped, { allowPending: true });
  const problems = (result.status === "ok" ? [] : [...result.problems]).filter(p => hasChecksum || !p.startsWith("checksum_not_recorded:"));
  const applied = new Set(rows.map(r => r.version));
  const newest = shipped.filter(f => applied.has(f.version)).at(-1)?.version ?? "";
  for (const f of shipped) if (f.version < newest && !applied.has(f.version)) problems.push("migration_gap:" + f.version);
  return problems;
}

/**
 * After a failed COMMIT: does the same session still answer, and is the version absent? Only that proves a rollback.
 * The error code does not: a pooler that lost the database session answers with an ordinary-looking SQLSTATE (XX000).
 */
async function provenAbsent(q: Q, version: string): Promise<boolean> {
  try { return !((await readLedger(q))?.rows ?? []).some(r => r.version === version); } catch { return false; }
}

/**
 * Apply pending migrations in order, each in its own transaction, under a session advisory lock.
 *
 * Fails closed: the whole ledger is checked before the first migration, and re-read before each one. An unknown
 * version, a gap, checksum drift, a missing checksum or a change made by someone else stops the run.
 *
 * Each migration's checksum is written in the migration's own transaction. A run that stops part-way therefore
 * leaves complete ledger rows and the same command resumes it. (Recording them after the loop left NULL checksums
 * that schema-status refuses, and let a later build stamp its own files' hashes on SQL it had not applied: the
 * origin of the 019-025 drift.)
 */
export async function applyMigrations(db: Database, files: readonly MigrationFile[], options: ApplyMigrationsOptions = {}): Promise<MigrationReport> {
  const lockMs = options.lockTimeoutMs;
  if (lockMs !== undefined && (!Number.isInteger(lockMs) || lockMs < 100 || lockMs > 600_000)) throw new Error("lockTimeoutMs must be an integer between 100 and 600000.");
  const idleMs = options.idleTimeoutMs ?? 10_000;
  if (!Number.isInteger(idleMs) || idleMs < 100 || idleMs > 600_000) throw new Error("idleTimeoutMs must be an integer between 100 and 600000.");
  const shipped = options.shipped ?? files;
  const client = await db.pool.connect();
  const q = client as unknown as Q;
  // The server may end the session between two queries; the next query then reports it.
  const onError = (): void => undefined;
  client.on("error", onError);
  const applied: string[] = [];
  const already: string[] = [];
  let unusable = false;
  try {
    await client.query("SELECT set_config('idle_in_transaction_session_timeout', $1, false), set_config('idle_session_timeout', $1, false)", [String(idleMs) + "ms"]);
    if (lockMs !== undefined) await client.query("SELECT set_config('lock_timeout', $1, false)", [String(lockMs) + "ms"]);
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);

    const start = await readLedger(q);
    let expected = start?.rows ?? [];
    const drifted = expected.find(r => r.checksum !== null && shipped.some(f => f.version === r.version && f.checksum !== r.checksum));
    if (drifted !== undefined) throw new Error("Checksum mismatch for applied migration " + drifted.version + ".");
    const problems = unexpectedLedgerState(expected, shipped, start?.hasChecksum ?? false);
    if (problems.length > 0) throw new Error("Unexpected migration ledger, nothing applied: " + problems.join(", ") + ".");
    // Only rows from before the checksum column existed, and rows this run writes, may have their checksum recorded.
    const unrecorded = new Set(start?.hasChecksum === true ? [] : expected.map(r => r.version));

    for (const file of files) {
      if (expected.some(r => r.version === file.version)) { already.push(file.version); continue; }
      let committing = false;
      try {
        await client.query("BEGIN");
        const before = (await readLedger(q))?.rows ?? [];
        if (!sameLedger(before, expected)) throw new Error("the ledger was changed by someone else during this run");
        await client.query(file.sql);
        const recorded = ((await readLedger(q))?.rows ?? []).map(r => r.version);
        const extra = recorded.filter(version => version !== file.version && !expected.some(r => r.version === version));
        if (extra.length > 0 || expected.some(r => !recorded.includes(r.version))) throw new Error("the migration changed other ledger rows");
        if (!recorded.includes(file.version)) await client.query("INSERT INTO vie.schema_migrations (version) VALUES ($1)", [file.version]);
        unrecorded.add(file.version);
        if ((await readLedger(q))?.hasChecksum === true) {
          for (const version of unrecorded) {
            await client.query("UPDATE vie.schema_migrations SET checksum = $2 WHERE version = $1 AND checksum IS NULL", [version, shipped.find(f => f.version === version)?.checksum ?? file.checksum]);
          }
        }
        const after = await readLedger(q);
        const changed = expected.find(r => !unrecorded.has(r.version) && after?.rows.find(a => a.version === r.version)?.checksum !== r.checksum);
        if (changed !== undefined) throw new Error("the migration changed the checksum of " + changed.version);
        const own = after?.rows.find(r => r.version === file.version);
        if (own === undefined || (after?.hasChecksum === true && own.checksum !== file.checksum)) throw new Error("its checksum was not recorded");
        committing = true;
        await client.query("COMMIT");
        expected = after?.rows ?? [];
        if (after?.hasChecksum === true) unrecorded.clear();
      } catch (error) {
        await client.query("ROLLBACK").catch(() => { unusable = true; });
        const unknown = committing && (unusable || !(await provenAbsent(q, file.version)));
        if (unknown) unusable = true;
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(unknown
          ? "Migration " + file.version + ": the connection was lost during COMMIT, so its outcome is unknown. Read the ledger (schema-status) before running anything else: " + detail
          : "Migration " + file.version + " failed and was rolled back: " + detail, { cause: error });
      }
      applied.push(file.version);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => { unusable = true; });
    if (lockMs !== undefined) await client.query("RESET lock_timeout").catch(() => { unusable = true; });
    await client.query("RESET idle_in_transaction_session_timeout; RESET idle_session_timeout").catch(() => { unusable = true; });
    client.off("error", onError);
    // A session that may still hold the advisory lock or an open transaction must not return to the pool.
    client.release(unusable);
  }
  return { applied, alreadyApplied: already };
}

function sameLedger(a: readonly AppliedRow[], b: readonly AppliedRow[]): boolean {
  return a.length === b.length && a.every((row, i) => row.version === b[i]?.version && row.checksum === b[i]?.checksum);
}

export type SchemaValidation =
  | { readonly status: "ok"; readonly versions: readonly string[]; readonly pending?: readonly string[]; readonly newerCompatible?: readonly string[] }
  | { readonly status: "invalid"; readonly problems: readonly string[] };

/**
 * Startup check: the database must contain exactly the migrations this
 * build knows, with matching checksums. The worker refuses to ingest
 * otherwise; it never migrates implicitly.
 */
export async function validateSchema(
  db: Database,
  files: readonly MigrationFile[],
  options: { readonly allowPending?: boolean; readonly ledger?: LedgerSource } & LedgerReadOptions = {}
): Promise<SchemaValidation> {
  const view = options.ledger === PRODUCT_LEDGER_VIEW;
  const rows = view ? await ledgerViewRows(db, options) : await appliedMigrations(db, options);
  if (rows === null) return { status: "invalid", problems: [view ? "ledger_view_missing:051_product_schema_status" : "schema_not_initialised"] };
  return evaluateLedger(rows, files, options);
}

/**
 * The shared rule set (worker, migration tooling, backups and the product gate):
 * - every migration in the build is applied (unless allowPending), with its recorded checksum equal to the file's;
 * - an applied version the build does not know is refused, except a version newer than the build's latest that
 *   declared itself compatible with the previous release (expand change; see docs/release/MIGRATION-POLICY.md).
 *   An unknown version at or below the build's latest is always refused: it means a different migration history.
 */
export function evaluateLedger(
  rows: readonly AppliedRow[],
  files: readonly MigrationFile[],
  options: { readonly allowPending?: boolean } = {}
): SchemaValidation {
  const problems: string[] = [];
  const newerCompatible: string[] = [];
  const known = new Map(files.map(file => [file.version, file]));
  const latest = files.at(-1)?.version ?? "";
  for (const row of rows) {
    const file = known.get(row.version);
    if (file === undefined && row.previousReleaseCompatible === true && latest !== "" && row.version.slice(0, 3) > latest.slice(0, 3)) newerCompatible.push(row.version);
    else if (file === undefined) problems.push("unknown_applied_migration:" + row.version);
    else if (row.checksum === null) problems.push("checksum_not_recorded:" + row.version);
    else if (row.checksum !== file.checksum) problems.push("checksum_mismatch:" + row.version);
  }
  const pending = files.filter(file => !rows.some(row => row.version === file.version)).map(file => file.version);
  if (!options.allowPending) {
    for (const version of pending) problems.push("pending_migration:" + version);
  }
  return problems.length === 0
    ? { status: "ok", versions: rows.map(row => row.version), ...(pending.length > 0 ? { pending } : {}), ...(newerCompatible.length > 0 ? { newerCompatible } : {}) }
    : { status: "invalid", problems };
}
