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

async function appliedMigrations(db: Database, options: LedgerReadOptions = {}): Promise<readonly AppliedRow[] | null> {
  return bounded(db, options, async q => {
    const exists = await q.query<{ present: boolean; compat: boolean }>(
      "SELECT to_regclass('vie.schema_migrations') IS NOT NULL AS present, to_regclass('vie.schema_migration_compatibility') IS NOT NULL AS compat"
    );
    if (exists.rows[0]?.present !== true) return null;
    const hasChecksum = await q.query<{ present: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'vie' AND table_name = 'schema_migrations' AND column_name = 'checksum') AS present"
    );
    const checksum = hasChecksum.rows[0]?.present === true ? "m.checksum" : "NULL::text";
    const compatible = exists.rows[0]?.compat === true ? "coalesce(c.previous_release_compatible, false)" : "false";
    const join = exists.rows[0]?.compat === true ? " LEFT JOIN vie.schema_migration_compatibility c ON c.version = m.version" : "";
    const rows = await q.query<{ version: string; checksum: string | null; compatible: boolean }>(
      `SELECT m.version, ${checksum} AS checksum, ${compatible} AS compatible FROM vie.schema_migrations m${join} ORDER BY m.version`
    );
    return rows.rows.map(r => ({ version: r.version, checksum: r.checksum, previousReleaseCompatible: r.compatible === true }));
  });
}

export interface MigrationReport {
  readonly applied: readonly string[];
  readonly alreadyApplied: readonly string[];
}

/**
 * Apply pending migrations in order, each in its own transaction, under a
 * session advisory lock. Checksums of previously applied files are recorded
 * (backfilled once) and verified, so an edited historical migration is
 * detected instead of silently diverging.
 */
export interface ApplyMigrationsOptions {
  /**
   * Session lock_timeout for the migration transactions. A migration that needs an ACCESS EXCLUSIVE lock (DROP
   * TRIGGER, DROP INDEX) then fails and rolls back instead of queueing every reader and writer behind it.
   */
  readonly lockTimeoutMs?: number;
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

export async function applyMigrations(db: Database, files: readonly MigrationFile[], options: ApplyMigrationsOptions = {}): Promise<MigrationReport> {
  const client = await db.pool.connect();
  const applied: string[] = [];
  const already: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    if (options.lockTimeoutMs !== undefined) {
      if (!Number.isInteger(options.lockTimeoutMs) || options.lockTimeoutMs < 100 || options.lockTimeoutMs > 600_000) throw new Error("lockTimeoutMs must be an integer between 100 and 600000.");
      await client.query("SELECT set_config('lock_timeout', $1, false)", [String(options.lockTimeoutMs) + "ms"]);
    }
    for (const file of files) {
      const current = await appliedMigrations(db);
      const existing = current?.find(row => row.version === file.version);
      if (existing !== undefined) {
        if (existing.checksum !== null && existing.checksum !== file.checksum) {
          throw new Error("Checksum mismatch for applied migration " + file.version + ".");
        }
        already.push(file.version);
        continue;
      }
      try {
        await client.query("BEGIN");
        await client.query(file.sql);
        const versionRow = await client.query("SELECT 1 FROM vie.schema_migrations WHERE version = $1", [file.version]);
        if (versionRow.rowCount === 0) {
          await client.query("INSERT INTO vie.schema_migrations (version) VALUES ($1)", [file.version]);
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error("Migration " + file.version + " failed and was rolled back: " +
          (error instanceof Error ? error.message : String(error)), { cause: error });
      }
      applied.push(file.version);
    }
    // Record checksums now that the checksum column exists.
    const hasChecksum = await client.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = 'vie' AND table_name = 'schema_migrations' AND column_name = 'checksum'"
    );
    if ((hasChecksum.rowCount ?? 0) > 0) {
      for (const file of files) {
        await client.query(
          "UPDATE vie.schema_migrations SET checksum = $2 WHERE version = $1 AND checksum IS NULL",
          [file.version, file.checksum]
        );
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => undefined);
    client.release();
  }
  return { applied, alreadyApplied: already };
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
