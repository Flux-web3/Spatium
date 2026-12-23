// Build 21: security invariants checked against the fully migrated catalog (001 → latest).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Database, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 2 });
const allow = JSON.parse(readFileSync(path.join(ROOT, "db/security/definer-allowlist.json"), "utf8")).functions;
const SCHEMAS = ["vie", "vie_app", "vie_pub", "public"];
test.after(async () => { await db.close(); });

test.before(async () => {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(path.join(ROOT, "db/migrations")));
});

test("every SECURITY DEFINER function is justified, pinned and not reachable by PUBLIC unless accepted", async () => {
  const rows = (await db.query(`
    SELECT n.nspname || '.' || p.proname AS name, coalesce(array_to_string(p.proconfig, ';'), '') AS config,
           EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_exec
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.prosecdef AND n.nspname = ANY($1::text[]) ORDER BY 1`, [SCHEMAS])).rows;
  assert.ok(rows.length > 0);
  for (const r of rows) {
    const entry = allow.find(a => a.name === r.name);
    assert.ok(entry, r.name + " is SECURITY DEFINER but not in db/security/definer-allowlist.json");
    assert.match(r.config, /search_path=pg_catalog, pg_temp/u, r.name + " has no pinned search_path");
    if (!entry.publicExecuteAccepted) assert.equal(r.public_exec, false, r.name + " is executable by PUBLIC");
  }
  // The allowlist carries no stale entries.
  for (const a of allow) assert.ok(rows.some(r => r.name === a.name), "allowlist entry " + a.name + " no longer exists");
  // Exactly two fundamentals DEFINER functions (ADR 0016).
  assert.deepEqual(rows.filter(r => r.name.startsWith("vie.fi_")).map(r => r.name).sort(), ["vie.fi_event_version_display_refusal", "vie.fi_source_rights_refusal"]);
});

test("every function in the application schemas pins search_path", async () => {
  const rows = (await db.query(`
    SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = ANY($1::text[]) AND p.prokind IN ('f', 'p')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
       AND NOT coalesce(array_to_string(p.proconfig, ';'), '') LIKE '%search_path=%'`, [["vie", "vie_app", "vie_pub"]])).rows;
  assert.deepEqual(rows.map(r => r.f), []);
});

test("no table or view grants anything to PUBLIC", async () => {
  const rows = (await db.query(`
    SELECT n.nspname || '.' || c.relname AS rel, a.privilege_type
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
     WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'v', 'm', 'p') AND a.grantee = 0`, [["vie", "vie_app", "vie_pub"]])).rows;
  assert.deepEqual(rows, []);
});

test("role boundaries: product role cannot use schema vie; publication reader only vie_pub", async () => {
  const roles = (await db.query("SELECT rolname FROM pg_roles WHERE rolname IN ('vie_product_app', 'vie_publication_reader', 'anon', 'authenticated')")).rows.map(r => r.rolname);
  const usage = async (role, schema) => (await db.query("SELECT has_schema_privilege($1, $2, 'USAGE') AS u", [role, schema])).rows[0].u;
  if (roles.includes("vie_product_app")) assert.equal(await usage("vie_product_app", "vie"), false);
  if (roles.includes("vie_publication_reader")) {
    assert.equal(await usage("vie_publication_reader", "vie"), false);
    assert.equal(await usage("vie_publication_reader", "vie_app"), false);
  }
  for (const r of roles.filter(r => r === "anon" || r === "authenticated")) {
    for (const s of ["vie", "vie_app", "vie_pub"]) assert.equal(await usage(r, s), false, r + " can use " + s);
  }
});

test("research-only and unpublished data stay out of the publication schema", async () => {
  // Publication views may read signals only through forward_shadow rows (never backtest research rows).
  const defs = (await db.query("SELECT viewname, definition FROM pg_views WHERE schemaname = 'vie_pub'")).rows;
  for (const v of defs) {
    if (/\bvie\.signals\b/u.test(v.definition)) assert.match(v.definition, /forward_shadow/u, "vie_pub." + v.viewname + " reads vie.signals without restricting to forward_shadow");
    assert.doesNotMatch(v.definition, /\bfi_forecast|fi_event_study_runs\b/u, "vie_pub." + v.viewname + " exposes fundamentals research tables");
  }
  // The product role cannot read fundamentals research tables directly.
  const tables = (await db.query("SELECT schemaname || '.' || tablename AS t FROM pg_tables WHERE schemaname = 'vie' AND tablename LIKE 'fi\\_%'")).rows.map(r => r.t);
  assert.ok(tables.length > 0);
  if ((await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app'")).rowCount > 0) {
    for (const t of tables) assert.equal((await db.query("SELECT has_table_privilege('vie_product_app', $1, 'SELECT') AS p", [t])).rows[0].p, false, t);
  }
});
