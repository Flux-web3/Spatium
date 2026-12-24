// Read-only: is this database exactly a known release level? Used before and after every production change
// (stage-preflight.mjs, roles.mjs). `c` is one session inside a transaction.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadMigrationFiles, unexpectedLedgerState } from "../../../packages/persistence/dist/index.js";
import { classifyC1, readC1 } from "../c1.mjs";
import { expectedAt, fingerprintProblems, loadReference, readFingerprint } from "./schema-fingerprint.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Problems, or []: PostgreSQL 17 and writable, C1 complete, known checksums, and every object equal to a clean build. */
export async function exactSchema(c, reference = loadReference()) {
  const problems = [];
  const files = await loadMigrationFiles(path.join(ROOT, "db/migrations"));
  const server = (await c.query("SELECT current_setting('server_version_num')::int / 10000 AS major, pg_is_in_recovery() AS replica, pg_database_size(current_database())::text AS bytes, (SELECT setting FROM pg_settings WHERE name = 'default_transaction_read_only') AS ro, (SELECT reset_val FROM pg_settings WHERE name = 'default_transaction_read_only') AS ro_default")).rows[0];
  if (server.major !== 17) problems.push(`PostgreSQL ${server.major}: production changes are verified on 17`);
  if (server.replica) problems.push("the server is a read-only replica");
  if (server.ro === "on" || server.ro_default === "on") problems.push("the database is in read-only mode (Supabase sets this when the disk is nearly full)");

  const c1 = await readC1(c);
  const applied = c1.ledger.map(r => r.version);
  problems.push(...unexpectedLedgerState(c1.ledger, files));
  const state = classifyC1(c1);
  if (state.state !== "reconciled") problems.push(`C1 is not complete (state ${state.state})`, ...state.reasons);

  const level = applied.at(-1) ?? "";
  const expected = expectedAt(reference, level);
  const actual = await readFingerprint(c);
  if (expected === null) problems.push(`no reference schema for level ${level || "(none)"}`);
  else problems.push(...fingerprintProblems(expected, actual).map(p => "schema " + p));
  return { problems, applied, level, actual, bytes: Number(server.bytes) };
}
