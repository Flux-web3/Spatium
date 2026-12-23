#!/usr/bin/env node
// C1: the approved checksum reconciliation of migrations 019-025
// (docs/release/MIGRATION-CHECKSUM-RECONCILIATION-019-025.md).
//
//   node scripts/release/c1.mjs check    read-only: classify the ledger. Exit 0 only when C1 may run (state ready)
//   node scripts/release/c1.mjs apply    run the reviewed SQL file once, then verify the result
//   node scripts/release/c1.mjs verify   read-only: exit 0 only when C1 is complete, with its audit trail
//   node scripts/release/c1.mjs status   read-only: exit 0 for either of those two states
//
// The change itself is docs/release/sql/c1-reconcile-019-025.sql, which is one transaction with its own checks.
// This script decides whether it may run, runs it unmodified, and says what happened. It never retries. In
// production it runs only through the database workflow, after the A0′ backup guard.
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadMigrationFiles, releaseWriteProblems } from "../../packages/persistence/dist/index.js";
import { connectionProblems, message, openDatabase, readOnly } from "./lib/database.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const C1_SQL = path.join(ROOT, "docs/release/sql/c1-reconcile-019-025.sql");
export const C1_LEVEL = "039_volume_profile_baseline_ranges";
const RECONCILED = "schema_migration.checksum_reconciled", REVERTED = "schema_migration.checksum_reconciliation_reverted";
const MIGRATION_LOCK_KEY = 4_216_001_003; // the migration runner's advisory lock

/** The seven rows of the reviewed SQL: { version, recorded, repository }. */
export function c1Rows(sql = readFileSync(C1_SQL, "utf8")) {
  const rows = [...sql.matchAll(/\('(0\d\d_[a-z0-9_]+)', '([0-9a-f]{64})', '([0-9a-f]{64})'\)/gu)].map(m => ({ version: m[1], recorded: m[2], repository: m[3] }));
  if (rows.map(r => r.version.slice(0, 3)).join() !== "019,020,021,022,023,024,025") throw new Error("the C1 SQL does not hold exactly the seven rows 019-025");
  return rows;
}

/**
 * Pure classification of what production holds.
 *   ready        exactly the reviewed state: C1 may run
 *   reconciled   C1 is complete, with an audit event for each of the seven rows
 *   partial      some of the seven rows are changed and others are not
 *   unexpected   anything else
 * Only `ready` may be changed and only `reconciled` satisfies M1.
 */
export function classifyC1({ ledger, files, expected, applied, events }) {
  const reasons = [];
  const known = new Map(files.map(f => [f.version, f.checksum]));
  const row = new Map(ledger.map(r => [r.version, r.checksum]));
  const seven = new Set(expected.map(e => e.version));
  for (const e of expected) if (known.get(e.version) !== e.repository) reasons.push(`the C1 target for ${e.version} is not the checksum of its migration file`);
  for (const r of ledger) if (!seven.has(r.version) && known.get(r.version) !== r.checksum) reasons.push(known.has(r.version) ? `${r.version} differs from its file and is not part of C1` : `${r.version} is applied but unknown to this repository`);
  for (const f of files) if (f.version <= C1_LEVEL && !row.has(f.version)) reasons.push(`${f.version} is not applied`);

  const original = expected.filter(e => row.get(e.version) === e.recorded).length;
  const target = expected.filter(e => row.get(e.version) === e.repository).length;
  for (const e of expected) if (row.has(e.version) && ![e.recorded, e.repository].includes(row.get(e.version))) reasons.push(`${e.version} holds a checksum that is neither the reviewed nor the target value`);
  const reconciled = events.filter(x => x.type === RECONCILED), reverted = events.filter(x => x.type === REVERTED);
  const open = reconciled.length - reverted.length;
  const last = reconciled.map(x => x.at).sort((a, b) => Number(a) - Number(b)).at(-1); // one transaction, one event_time
  const batch = reconciled.filter(x => x.at === last);
  const evidenced = open === 7 && batch.length === 7 && expected.every(e => batch.some(x => x.version === e.version && x.previous === e.recorded && x.next === e.repository));

  if (reasons.length === 0 && original > 0 && target > 0) return { state: "partial", reasons: [`${target} of 7 rows hold the target checksum and ${original} the original`] };
  if (target === 7) {
    if (!evidenced) reasons.push("the seven rows hold the target checksums without a complete audit trail");
    return { state: reasons.length === 0 ? "reconciled" : "unexpected", reasons };
  }
  if (open !== 0) reasons.push(`${reconciled.length} reconciliation and ${reverted.length} revert events contradict the ledger`);
  const newest = ledger.map(r => r.version).sort().at(-1);
  if (newest !== C1_LEVEL) reasons.push(`the ledger ends at ${newest ?? "nothing"}, not ${C1_LEVEL}`);
  for (const e of expected) {
    const a = applied.filter(x => x.name === e.version);
    if (a.length !== 1 || a[0].statements !== 1 || a[0].sha256 !== e.repository) reasons.push(`the applied SQL of ${e.version} is not proven equal to its migration file`);
  }
  return { state: reasons.length === 0 ? "ready" : "unexpected", reasons };
}

/** Read everything classifyC1 needs. `c` is one read-only session. */
export async function readC1(c) {
  const files = await loadMigrationFiles(path.join(ROOT, "db/migrations"));
  const has = async rel => (await c.query("SELECT to_regclass($1) IS NOT NULL AS present", [rel])).rows[0].present;
  const ledger = await has("vie.schema_migrations") ? (await c.query("SELECT version, checksum FROM vie.schema_migrations ORDER BY version")).rows : [];
  const applied = await has("supabase_migrations.schema_migrations")
    ? (await c.query("SELECT name, coalesce(array_length(statements, 1), 0) AS statements, encode(sha256(convert_to(statements[1], 'UTF8')), 'hex') AS sha256 FROM supabase_migrations.schema_migrations")).rows : [];
  const events = await has("vie.audit_events")
    ? (await c.query("SELECT event_type AS type, extract(epoch FROM event_time)::text AS at, entity_id AS version, event_payload->>'previous_checksum' AS previous, event_payload->>'new_checksum' AS next FROM vie.audit_events WHERE event_type IN ($1, $2)", [RECONCILED, REVERTED])).rows : [];
  return { ledger, files, expected: c1Rows(), applied, events };
}

export const c1State = db => readOnly(db, async c => classifyC1(await readC1(c)));

/**
 * What an attempt that ended in an error really did. A committed C1 is final as soon as it is visible. An unchanged
 * ledger is not: after a lost connection the server may still be running C1 and commit after we looked. Its session
 * holds the migration lock until it ends, so "ready" counts only when that lock was free before the ledger was read.
 */
async function outcome(db, waitMs) {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const free = await readOnly(db, async c => (await c.query("SELECT pg_try_advisory_xact_lock($1) AS free", [MIGRATION_LOCK_KEY])).rows[0].free);
      const now = await c1State(db);
      if (free || now.state === "reconciled") return now;
    } catch { /* not reachable; try again */ }
    if (Date.now() >= until) return { state: "unknown", reasons: ["the session that ran C1 has not ended, or the database cannot be reached"] };
    await new Promise(r => setTimeout(r, 250));
  }
}

/**
 * Run the reviewed SQL once. Returns { ok, state, reasons, error }. The state is read back from the database after
 * every attempt; it is "unknown" when the attempt may still be running or the database cannot be reached.
 */
export async function applyC1(db, { sql = readFileSync(C1_SQL, "utf8"), settleMs = 90_000 } = {}) {
  const before = await c1State(db);
  if (before.state !== "ready") return { ok: false, ...before, error: before.state === "reconciled" ? "C1 is already complete; nothing was run" : "C1 may run only from the reviewed state; nothing was run" };
  let error = null, sent = false;
  const c = await db.pool.connect();
  const onError = () => undefined;
  c.on("error", onError);
  try {
    if (!(await c.query("SELECT pg_try_advisory_lock($1) AS free", [MIGRATION_LOCK_KEY])).rows[0].free) error = "a migration is running; nothing was run";
    else { sent = true; await c.query(sql); }
  } catch (e) { error = message(e); } finally {
    c.off("error", onError);
    c.release(true); // ends the session: an aborted transaction and the advisory lock go with it
  }
  if (!sent) return { ok: false, ...before, error };
  // Whatever the client saw, including a connection lost during COMMIT, the database says what happened.
  const after = error === null ? await c1State(db) : await outcome(db, settleMs);
  return { ok: error === null && after.state === "reconciled", ...after, error };
}

async function main([mode]) {
  if (!["check", "apply", "verify", "status"].includes(mode)) { console.error("usage: c1.mjs check | apply | verify | status"); return 2; }
  const problems = connectionProblems(process.env.DATABASE_URL, process.env);
  if (mode === "apply" && problems.length === 0) problems.push(...releaseWriteProblems(process.env.DATABASE_URL, process.env));
  if (problems.length > 0) { for (const p of problems) console.log("::error::" + p); return 1; }
  const db = openDatabase();
  try {
    const r = mode === "apply" ? await applyC1(db) : await c1State(db);
    console.log("C1 state: " + r.state);
    for (const x of r.reasons) console.log("::error::" + x);
    if (r.error) console.log("::error::" + r.error);
    if (mode === "apply") {
      if (r.ok) console.log("C1 applied: seven checksums reconciled, originals kept in vie.audit_events");
      else if (r.state === "ready") console.log("The ledger is unchanged.");
      else if (r.state === "unknown") console.log("Do not assume either outcome: run c1-check before anything else.");
      return r.ok ? 0 : 1;
    }
    return { check: ["ready"], verify: ["reconciled"], status: ["ready", "reconciled"] }[mode].includes(r.state) ? 0 : 1;
  } catch (e) { console.log("::error::" + message(e)); return 1; } finally { await db.close(); }
}

// realpath: started through a symbolic link, a plain comparison would skip main() and exit 0 without checking anything.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
