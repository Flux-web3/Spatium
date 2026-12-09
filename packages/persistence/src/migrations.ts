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

interface AppliedRow {
  readonly version: string;
  readonly checksum: string | null;
}

async function appliedMigrations(db: Database): Promise<readonly AppliedRow[] | null> {
  const exists = await db.query<{ present: boolean }>(
    "SELECT to_regclass('vie.schema_migrations') IS NOT NULL AS present"
  );
  if (exists.rows[0]?.present !== true) return null;
  const hasChecksum = await db.query<{ present: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'vie' AND table_name = 'schema_migrations' AND column_name = 'checksum') AS present"
  );
  const rows = await db.query<AppliedRow>(
    hasChecksum.rows[0]?.present === true
      ? "SELECT version, checksum FROM vie.schema_migrations ORDER BY version"
      : "SELECT version, NULL::text AS checksum FROM vie.schema_migrations ORDER BY version"
  );
  return rows.rows;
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
export async function applyMigrations(db: Database, files: readonly MigrationFile[]): Promise<MigrationReport> {
  const client = await db.pool.connect();
  const applied: string[] = [];
  const already: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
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
  | { readonly status: "ok"; readonly versions: readonly string[]; readonly pending?: readonly string[] }
  | { readonly status: "invalid"; readonly problems: readonly string[] };

/**
 * Startup check: the database must contain exactly the migrations this
 * build knows, with matching checksums. The worker refuses to ingest
 * otherwise; it never migrates implicitly.
 */
export async function validateSchema(
  db: Database,
  files: readonly MigrationFile[],
  options: { readonly allowPending?: boolean } = {}
): Promise<SchemaValidation> {
  const problems: string[] = [];
  const rows = await appliedMigrations(db);
  if (rows === null) return { status: "invalid", problems: ["schema_not_initialised"] };
  const known = new Map(files.map(file => [file.version, file]));
  for (const row of rows) {
    const file = known.get(row.version);
    if (file === undefined) problems.push("unknown_applied_migration:" + row.version);
    else if (row.checksum === null) problems.push("checksum_not_recorded:" + row.version);
    else if (row.checksum !== file.checksum) problems.push("checksum_mismatch:" + row.version);
  }
  const pending = files.filter(file => !rows.some(row => row.version === file.version)).map(file => file.version);
  if (!options.allowPending) {
    for (const version of pending) problems.push("pending_migration:" + version);
  }
  return problems.length === 0
    ? { status: "ok", versions: rows.map(row => row.version), ...(pending.length > 0 ? { pending } : {}) }
    : { status: "invalid", problems };
}
