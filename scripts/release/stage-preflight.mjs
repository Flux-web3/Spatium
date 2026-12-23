#!/usr/bin/env node
// Read-only database checks around the first production stage, M1 (040-044).
//
//   node scripts/release/stage-preflight.mjs before --through 044_fundamental_forecast_research
//   node scripts/release/stage-preflight.mjs after  --through 044_fundamental_forecast_research
//
// before: C1 is complete; the ledger is an unbroken history ending at 039, or inside the stage when a failed run is
//         resumed; every object in vie, vie_app and vie_pub is exactly what a clean build of that level gives; this
//         role can change them; and nothing is holding the tables the stage locks.
// after:  the ledger ends at 044 and every object is exactly what a clean build of 044 gives; no API role can read
//         the new tables; the product role reads only the approved views; no fundamental source is enabled.
//
// The workflow also runs migrate-guard.mjs (approved stage, recent verified backup). M2 and M3 are not covered here
// yet, so the workflow cannot run them: docs/release/M2-M3-DEPENDENCY-AUDIT.md.
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadMigrationFiles, unexpectedLedgerState } from "../../packages/persistence/dist/index.js";
import { classifyC1, readC1 } from "./c1.mjs";
import { connectionProblems, message, openDatabase, readOnly } from "./lib/database.mjs";
import { digest, expectedAt, fingerprintProblems, loadReference, readFingerprint } from "./lib/schema-fingerprint.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const STAGE = "044_fundamental_forecast_research";
const FROM = "039_volume_profile_baseline_ranges";
/** Existing tables the stage locks: ALTER TABLE (040), foreign keys (043). */
export const LOCKED_TABLES = ["vie.strategy_evaluations", "vie.scan_markets", "vie.volume_surge_events", "vie.provider_entitlements"];
export const PRODUCT_VIEWS = ["vie_app.v_fi_event_assets", "vie_app.v_fi_events", "vie_app.v_fi_source_coverage", "vie_app.v_fi_surge_explanations"];
const API_ROLES = ["anon", "authenticated", "service_role"];
const MAX_HOLD_SECONDS = 30;

export function levelProblems(phase, applied) {
  const newest = applied.at(-1) ?? "nothing";
  if (phase === "after") return newest === STAGE ? [] : [`the ledger ends at ${newest}, not ${STAGE}`];
  if (newest === STAGE) return [`${STAGE} is already applied`];
  return newest >= FROM && newest < STAGE ? [] : [`the ledger ends at ${newest}; this stage starts from ${FROM}`];
}

export async function stageState(c, phase, { reference = loadReference(), maxHoldSeconds = MAX_HOLD_SECONDS } = {}) {
  const problems = [];
  const files = await loadMigrationFiles(path.join(ROOT, "db/migrations"));
  const server = (await c.query("SELECT current_setting('server_version_num')::int / 10000 AS major, pg_is_in_recovery() AS replica, pg_database_size(current_database())::text AS bytes, (SELECT setting FROM pg_settings WHERE name = 'default_transaction_read_only') AS ro, (SELECT reset_val FROM pg_settings WHERE name = 'default_transaction_read_only') AS ro_default")).rows[0];
  if (server.major !== 17) problems.push(`PostgreSQL ${server.major}: this stage is verified on 17`);
  if (server.replica) problems.push("the server is a read-only replica");
  if (server.ro === "on" || server.ro_default === "on") problems.push("the database is in read-only mode (Supabase sets this when the disk is nearly full)");

  const c1 = await readC1(c);
  const applied = c1.ledger.map(r => r.version);
  problems.push(...levelProblems(phase, applied));
  problems.push(...unexpectedLedgerState(c1.ledger, files));
  const state = classifyC1(c1);
  if (state.state !== "reconciled") problems.push(`C1 is not complete (state ${state.state})`, ...state.reasons);

  const level = applied.at(-1) ?? "";
  const expected = expectedAt(reference, level);
  const actual = await readFingerprint(c);
  if (expected === null) problems.push(`no reference schema for level ${level || "(none)"}`);
  else problems.push(...fingerprintProblems(expected, actual).map(p => "schema " + p));

  if (phase === "before") {
    const foreign = (await c.query(`SELECT 'table ' || t AS object FROM unnest($1::text[]) t WHERE to_regclass(t) IS NOT NULL AND NOT pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = to_regclass(t)), 'USAGE')
      UNION ALL SELECT 'function ' || p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('vie', 'vie_app') AND NOT pg_has_role(current_user, p.proowner, 'USAGE')
      UNION ALL SELECT 'schema ' || s FROM unnest(ARRAY['vie', 'vie_app']) s WHERE to_regnamespace(s) IS NULL OR NOT has_schema_privilege(current_user, to_regnamespace(s), 'CREATE')`, [LOCKED_TABLES])).rows;
    problems.push(...foreign.map(r => "this role cannot change " + r.object));
    // No query text or user is printed: the log is public.
    const holders = (await c.query(`SELECT DISTINCT l.relation::regclass::text AS relation, l.mode, a.state, extract(epoch FROM clock_timestamp() - a.xact_start)::int AS seconds
      FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'relation' AND l.granted AND a.pid <> pg_backend_pid() AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND l.relation = ANY (SELECT to_regclass(t)::oid FROM unnest($1::text[]) t) AND clock_timestamp() - a.xact_start > make_interval(secs => $2)`, [LOCKED_TABLES, maxHoldSeconds])).rows;
    problems.push(...holders.map(h => `${h.relation} is held (${h.mode}, ${h.state}) by a transaction open for ${h.seconds} s`));
    // Without this, PostgreSQL hides when other users' transactions began and the check above would see nothing.
    if (!(await c.query("SELECT pg_has_role('pg_read_all_stats', 'USAGE') AS ok")).rows[0].ok) problems.push("this role cannot see other sessions' transactions (pg_read_all_stats)");
    const prepared = (await c.query("SELECT count(*)::int AS n FROM pg_prepared_xacts WHERE database = current_database()")).rows[0].n;
    if (prepared > 0) problems.push(`${prepared} prepared transaction(s) are open`);
  } else {
    const relations = Object.keys(actual).filter(o => /^(table vie\.fi_|view vie_app\.v_fi_)/u.test(o)).map(o => o.replace(/^\S+ /u, ""));
    const grants = (await c.query(`SELECT r.rolname AS role, t AS relation, p AS privilege FROM unnest($1::text[]) t CROSS JOIN pg_roles r CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
      WHERE r.rolname = ANY ($2) AND has_table_privilege(r.oid, to_regclass(t), p)`, [relations, [...API_ROLES, "vie_product_app", "vie_publication_reader"]])).rows;
    for (const g of grants) if (!(g.role === "vie_product_app" && g.privilege === "SELECT" && PRODUCT_VIEWS.includes(g.relation))) problems.push(`${g.role} has ${g.privilege} on ${g.relation}`);
    const product = (await c.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = 'vie_product_app'")).rows[0].n;
    if (product === 1) for (const v of PRODUCT_VIEWS) if (!grants.some(g => g.role === "vie_product_app" && g.relation === v)) problems.push(`vie_product_app cannot read ${v}`);
    if (relations.includes("vie.fi_content_sources")) {
      const enabled = (await c.query("SELECT count(*)::int AS n FROM vie.fi_content_sources WHERE enabled")).rows[0].n;
      if (enabled > 0) problems.push(`${enabled} fundamental source(s) are enabled`);
    }
  }
  return { problems, level, objects: Object.keys(actual).length, digest: digest(actual), bytes: Number(server.bytes) };
}

async function main(args) {
  const phase = args[0], through = args[args.indexOf("--through") + 1];
  if (!["before", "after"].includes(phase) || through !== STAGE) { console.log(`::error::no schema check exists for ${through || "(no stage)"}: this stage cannot run`); console.error("usage: stage-preflight.mjs before|after --through " + STAGE); return 2; }
  const refused = connectionProblems(process.env.DATABASE_URL, process.env);
  if (refused.length > 0) { for (const p of refused) console.log("::error::" + p); return 1; }
  const db = openDatabase();
  try {
    const s = await readOnly(db, c => stageState(c, phase));
    console.log(`level ${s.level}; ${s.objects} schema objects, digest ${s.digest.slice(0, 16)}; database ${(s.bytes / 1e6).toFixed(1)} MB`);
    for (const p of s.problems.slice(0, 40)) console.log("::error::" + p);
    if (s.problems.length > 40) console.log(`::error::and ${s.problems.length - 40} more`);
    console.log(s.problems.length === 0 ? `stage preflight (${phase}): OK` : `stage preflight (${phase}): REFUSED`);
    return s.problems.length === 0 ? 0 : 1;
  } catch (e) { console.log("::error::" + message(e)); return 1; } finally { await db.close(); }
}

// realpath: started through a symbolic link, a plain comparison would skip main() and exit 0 without checking anything.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
