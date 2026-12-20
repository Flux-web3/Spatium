// B28 security audit: after every repository migration, no SPATIUM function has a role-mutable
// search_path (Supabase lint 0011, reported 50 times on production at migration 039 on 20 Dec 2026).
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Database, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 2 });
test.after(async () => { await db.close(); });

const MUTABLE = `SELECT n.nspname || '.' || p.proname AS fn
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  LEFT JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
 WHERE n.nspname IN ('vie', 'vie_app', 'vie_pub') AND d.objid IS NULL AND p.prokind IN ('f', 'p')
   AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%')
 ORDER BY 1`;

test("[SEC01] every vie/vie_app/vie_pub function pins its search_path after all migrations", async () => {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  const files = await loadMigrationFiles(MIGRATIONS);
  await applyMigrations(db, files.filter(f => f.version <= "039_volume_profile_baseline_ranges"));
  const before = (await db.query(MUTABLE)).rows.map(r => r.fn);
  assert.ok(before.length > 0, "the production level (039) has mutable search paths, as the advisor reports");
  await applyMigrations(db, files);
  assert.deepEqual((await db.query(MUTABLE)).rows.map(r => r.fn), [], "migration 041 and later leave none");
});
// SECURITY DEFINER exposure is enforced against db/security/definer-allowlist.json by security-catalog.integration.mjs.
