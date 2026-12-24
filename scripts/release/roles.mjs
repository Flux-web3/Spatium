#!/usr/bin/env node
// The `roles` operation: the login roles of the web service and the engine, and the scheduled jobs in
// deploy/supabase/platform.sql.
//
//   node scripts/release/roles.mjs check                          read-only: may it run, and what exactly would change
//   node scripts/release/roles.mjs apply --confirm "roles <code>"  do exactly that, or nothing
//
// What it can break, and why it is guarded like a migration:
//   - a login role gets a new password. If Render does not hold the same one, the service cannot connect any more. No
//     backup holds the old password: the way back is to put it into the environment secret and run this again;
//   - a scheduled job starts, or runs something else. Jobs delete data (retention, and from 052 on alert records);
//   - a misspelled role name would create a second identity with access.
//
// `check` prints a code for the plan it shows. `apply` works out the plan again inside its own transaction, and stops
// if the code differs: what was reviewed is what runs. Roles, jobs and the check afterwards are that one transaction.
// The workflow also runs migrate-guard.mjs --roles (recent verified backup). In production `apply` runs nowhere else.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureEngineLoginRole, ensureProductLoginRole, releaseWriteProblems } from "../../packages/persistence/dist/index.js";
import { connectionProblems, message, openDatabase, readOnly } from "./lib/database.mjs";
import { digest, loadReference } from "./lib/schema-fingerprint.mjs";
import { exactSchema } from "./lib/schema-state.mjs";
import { STAGES } from "./migrate-guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const PLATFORM_SQL = path.join(ROOT, "deploy/supabase/platform.sql");
/** Not in the middle of a migration stage. */
const LEVELS = ["039_volume_profile_baseline_ranges", ...STAGES];
const MIGRATION_LOCK_KEY = 4_216_001_003; // the migration runner's advisory lock
const GROUPS = { product: "vie_product_app", engine: "vie_engine" };

/** What platform.sql does: { extensions, jobs: [{ name, schedule, command, needs }] }. Throws if it does anything else. */
export function platformPlan(sql = readFileSync(PLATFORM_SQL, "utf8")) {
  const JOB = /^SELECT cron\.schedule\('([a-z0-9-]+)', '([^']+)', \$\$([^$]+)\$\$\)(?:\s+WHERE to_regprocedure\('([^']+)'\) IS NOT NULL)?$/u;
  const extensions = [], jobs = [];
  for (const s of platformStatements(sql)) {
    const m = JOB.exec(s), e = /^CREATE EXTENSION IF NOT EXISTS (pg_net|pg_cron)$/u.exec(s);
    if (m !== null) jobs.push({ name: m[1], schedule: m[2], command: m[3], needs: m[4] ?? null });
    else if (e !== null) extensions.push(e[1]);
    else if (s !== "SELECT jobname, schedule, active FROM cron.job WHERE jobname LIKE 'spatium-%' ORDER BY jobname") throw new Error("platform.sql holds a statement this tool does not know: " + s.slice(0, 60));
  }
  if (jobs.length === 0 || new Set(jobs.map(j => j.name)).size !== jobs.length || jobs.some(j => !j.name.startsWith("spatium-"))) throw new Error("platform.sql must schedule jobs with different names that start with spatium-");
  return { extensions, jobs };
}
/** Jobs that a migration schedules (026-028, 050). They are not this operation's business and must stay as they are. */
export const migrationJobs = (dir = path.join(ROOT, "db/migrations")) => new Set(readdirSync(dir).filter(f => f.endsWith(".up.sql")).flatMap(f => [...readFileSync(path.join(dir, f), "utf8").matchAll(/cron\.schedule\(\s*'([^']+)'/gu)].map(m => m[1])));
const platformStatements = sql => sql.replace(/^--.*$/gmu, "").replace(/^\\set ON_ERROR_STOP on$/mu, "").split(";").map(s => s.trim()).filter(s => s !== "");

/** `logins`: { product: { role, password }, engine: { role, password } }. An empty engine password leaves the engine alone. */
export function loginProblems({ product, engine }) {
  const out = [];
  if (!product?.password) out.push("SPATIUM_PRODUCT_DB_PASSWORD is not set");
  for (const [name, l] of [["SPATIUM_PRODUCT_DB_PASSWORD", product], ["SPATIUM_ENGINE_DB_PASSWORD", engine]]) if (l?.password && l.password.length < 16) out.push(`${name} is shorter than 16 characters`);
  if (!product?.role || !engine?.role || product.role === engine.role) out.push("the web service and the engine need two different login role names");
  if (engine?.password && engine.password === product?.password) out.push("the engine and the web service must not share a password");
  return out;
}

const hasCron = async c => (await c.query("SELECT to_regclass('cron.job') IS NOT NULL AS ok")).rows[0].ok;

/** What exists: problems that forbid the operation, and the plan. No password is part of either. */
export async function rolesState(c, logins, { reference = loadReference(), sql = readFileSync(PLATFORM_SQL, "utf8") } = {}) {
  const schema = await exactSchema(c, reference);
  const problems = [...loginProblems(logins), ...schema.problems];
  if (!LEVELS.includes(schema.level)) problems.push(`the ledger ends at ${schema.level || "nothing"}, inside a migration stage: finish the stage first`);

  const plan = { level: schema.level, schema: digest(schema.actual), roles: {}, extensions: {}, jobs: {} };
  for (const [kind, group] of Object.entries(GROUPS)) {
    const role = logins[kind]?.role ?? "";
    if (kind === "engine" && !logins.engine?.password) { plan.roles[role] = "leave alone (no password set)"; continue; }
    const members = (await c.query(`SELECT r.rolname AS name, r.rolcanlogin AS login, r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolreplication AS privileged,
        ARRAY(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid ORDER BY 1) AS groups
      FROM pg_roles r WHERE r.rolname = $1 OR (r.rolcanlogin AND NOT r.rolsuper AND r.rolname <> current_user AND EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid AND g.rolname = $2)) ORDER BY 1`, [role, group])).rows;
    const own = members.find(m => m.name === role), others = members.filter(m => m.name !== role);
    if (own !== undefined && (own.privileged || own.groups.join() !== group)) problems.push(`${role} is not a plain login role of ${group} only`);
    if (own === undefined && others.length > 0) problems.push(`${role} does not exist, but another login role of ${group} does: check the configured role name`);
    plan.roles[role] = own === undefined ? "create" : "set password";
  }

  const platform = platformPlan(sql);
  const installed = (await c.query("SELECT extname::text AS name FROM pg_extension")).rows.map(r => r.name);
  for (const e of platform.extensions) plan.extensions[e] = installed.includes(e) ? "present" : "create";
  const me = (await c.query("SELECT current_user::text AS name, current_database()::text AS db")).rows[0];
  const current = await hasCron(c) ? (await c.query("SELECT jobname AS name, schedule, command, active, username::text AS username, database::text AS database FROM cron.job WHERE jobname LIKE 'spatium-%' AND jobname <> ALL ($1) ORDER BY jobname, jobid", [[...migrationJobs()]])).rows : [];
  const wanted = [];
  for (const j of platform.jobs) if (j.needs === null || (await c.query("SELECT to_regprocedure($1) IS NOT NULL AS ok", [j.needs])).rows[0].ok) wanted.push(j);
  for (const j of current) {
    if (!wanted.some(w => w.name === j.name)) problems.push(`the job ${j.name} is scheduled, but neither platform.sql nor a migration schedules it at this level`);
    if (j.username !== me.name || j.database !== me.db) problems.push(`the job ${j.name} belongs to another user or database: scheduling it again would run it twice`);
    if (!j.active) problems.push(`the job ${j.name} is paused: decide about it first`);
  }
  for (const j of wanted) {
    const now = current.find(x => x.name === j.name);
    plan.jobs[j.name] = now === undefined ? `create (${j.schedule}: ${j.command})` : now.schedule === j.schedule && now.command === j.command ? "unchanged" : `change to (${j.schedule}: ${j.command})`;
  }
  const code = createHash("sha256").update(JSON.stringify([plan, sql])).digest("hex").slice(0, 12);
  return { problems, plan, code };
}

const foreignJobs = async c => (await hasCron(c)
  ? JSON.stringify((await c.query("SELECT jobid, jobname, schedule, command, active, username, database FROM cron.job WHERE jobname IS NULL OR jobname NOT LIKE 'spatium-%' OR jobname = ANY ($1) ORDER BY jobid", [[...migrationJobs()]])).rows) : "[]");

/** Everything in one transaction. Returns { ok, problems }; `unknown` when the connection was lost during the commit. */
export async function applyRoles(db, logins, confirm, { sql = readFileSync(PLATFORM_SQL, "utf8"), reference = loadReference() } = {}) {
  const c = await db.pool.connect();
  const ignore = () => undefined;
  c.on("error", ignore);
  let committing = false;
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = '5s'");
    if (!(await c.query("SELECT pg_try_advisory_xact_lock($1) AS free", [MIGRATION_LOCK_KEY])).rows[0].free) return { ok: false, problems: ["a migration is running"] };
    const before = await rolesState(c, logins, { sql, reference });
    if (before.problems.length > 0) return { ok: false, problems: before.problems };
    if (confirm !== "roles " + before.code) return { ok: false, problems: ["the plan is not the one that was reviewed: run roles-check again"] };
    const foreign = await foreignJobs(c);

    await c.query("SET LOCAL search_path TO DEFAULT"); // the schema check pinned it
    await ensureProductLoginRole(c, logins.product.role, logins.product.password);
    if (logins.engine.password) await ensureEngineLoginRole(c, logins.engine.role, logins.engine.password);
    for (const s of platformStatements(sql)) await c.query(s);

    const after = await rolesState(c, logins, { sql, reference });
    const problems = [...after.problems];
    if (after.plan.schema !== before.plan.schema) problems.push("the schema changed");
    if (Object.values(after.plan.jobs).some(v => v !== "unchanged") || Object.values(after.plan.roles).includes("create") || Object.values(after.plan.extensions).includes("create")) problems.push("the result is not what platform.sql describes");
    if (await foreignJobs(c) !== foreign) problems.push("a job that platform.sql does not own changed");
    if (problems.length > 0) return { ok: false, problems };
    committing = true;
    await c.query("COMMIT");
    return { ok: true, problems: [] };
  } catch (e) {
    return { ok: false, unknown: committing, problems: [message(e)] };
  } finally {
    if (!committing) await c.query("ROLLBACK").catch(ignore);
    c.off("error", ignore);
    c.release(true);
  }
}

async function main(args) {
  const [mode] = args, confirm = args[1] === "--confirm" ? args[2] ?? "" : "";
  if (!(mode === "check" && args.length === 1) && !(mode === "apply" && args.length === 3 && args[1] === "--confirm")) { console.error('usage: roles.mjs check | apply --confirm "roles <code>"'); return 2; }
  const env = process.env, refuse = list => { for (const p of list.slice(0, 40)) console.log("::error::" + p); return 1; };
  const wrong = connectionProblems(env.DATABASE_URL, env);
  if (mode === "apply" && wrong.length === 0) wrong.push(...releaseWriteProblems(env.DATABASE_URL, env));
  if (wrong.length > 0) return refuse(wrong);
  const text = k => (env[k] ?? "").trim();
  const logins = { product: { role: text("SPATIUM_PRODUCT_DB_USER"), password: text("SPATIUM_PRODUCT_DB_PASSWORD") }, engine: { role: text("SPATIUM_ENGINE_DB_USER"), password: text("SPATIUM_ENGINE_DB_PASSWORD") } };
  const db = openDatabase();
  try {
    if (mode === "check") {
      const s = await readOnly(db, c => rolesState(c, logins));
      console.log(JSON.stringify(s.plan, null, 2));
      if (s.problems.length > 0) { console.log("roles check: REFUSED"); return refuse(s.problems); }
      console.log(`roles check: OK. Nothing was changed. To run exactly this plan, confirm with:  roles ${s.code}`);
      return 0;
    }
    const r = await applyRoles(db, logins, confirm);
    if (r.ok) { console.log("roles applied: login roles, extensions and jobs are as planned; the schema is unchanged"); return 0; }
    console.log(r.unknown ? "The connection was lost during the commit. Do not assume either outcome: run roles-check." : "roles: REFUSED. Everything was rolled back.");
    return refuse(r.problems);
  } catch (e) { return refuse([message(e)]); } finally { await db.close(); }
}

// realpath: started through a symbolic link, a plain comparison would skip main() and exit 0 without checking anything.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
