// One hash per schema object in vie, vie_app and vie_pub, from the catalog only (read-only, no row data).
//   table   columns (type, nullability, default), constraints, indexes and triggers
//   view    its definition
//   function  its full definition: body, arguments, volatility, SECURITY DEFINER and settings such as search_path
//   sequence  type, bounds and increment
// Owners, grants and comments are left out: owners differ between environments, and grants have their own check.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FINGERPRINT_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../release/schema-fingerprint.json");

export const FINGERPRINT_SQL = `
WITH n AS (SELECT oid, nspname FROM pg_catalog.pg_namespace WHERE nspname IN ('vie', 'vie_app', 'vie_pub')),
part AS (
  SELECT CASE c.relkind WHEN 'v' THEN 'view ' WHEN 'm' THEN 'materialized view ' ELSE 'table ' END || n.nspname || '.' || c.relname AS object,
         'column ' || a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull || ' ' || a.attidentity::text || ' ' ||
         a.attgenerated::text || ' ' || coalesce(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '') AS line
    FROM n JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r', 'p', 'v', 'm')
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
  UNION ALL
  SELECT 'table ' || n.nspname || '.' || c.relname, 'constraint ' || k.conname || ' ' || pg_catalog.pg_get_constraintdef(k.oid)
    FROM n JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r', 'p') JOIN pg_catalog.pg_constraint k ON k.conrelid = c.oid AND k.contype <> 't'
  UNION ALL
  SELECT 'table ' || n.nspname || '.' || c.relname, 'index ' || pg_catalog.pg_get_indexdef(i.indexrelid) || ' ' || i.indisvalid
    FROM n JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r', 'p') JOIN pg_catalog.pg_index i ON i.indrelid = c.oid
  UNION ALL
  SELECT 'table ' || n.nspname || '.' || c.relname, 'trigger ' || pg_catalog.pg_get_triggerdef(t.oid) || ' ' || t.tgenabled::text
    FROM n JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r', 'p') JOIN pg_catalog.pg_trigger t ON t.tgrelid = c.oid AND NOT t.tgisinternal
  UNION ALL
  SELECT 'table ' || n.nspname || '.' || c.relname, 'policy ' || p.polname || ' ' || p.polcmd::text || ' ' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') || ' ' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '')
    FROM n JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid JOIN pg_catalog.pg_policy p ON p.polrelid = c.oid
  UNION ALL
  SELECT 'table ' || n.nspname || '.' || c.relname, 'row security ' || c.relrowsecurity || ' ' || c.relforcerowsecurity
    FROM n JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r', 'p')
  UNION ALL
  SELECT CASE c.relkind WHEN 'v' THEN 'view ' ELSE 'materialized view ' END || n.nspname || '.' || c.relname, 'definition ' || pg_catalog.pg_get_viewdef(c.oid) || ' ' || coalesce(c.reloptions::text, '')
    FROM n JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('v', 'm')
  UNION ALL
  SELECT 'function ' || n.nspname || '.' || p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')', pg_catalog.pg_get_functiondef(p.oid)
    FROM n JOIN pg_catalog.pg_proc p ON p.pronamespace = n.oid AND p.prokind IN ('f', 'p')
  UNION ALL
  SELECT 'sequence ' || n.nspname || '.' || c.relname, pg_catalog.format_type(s.seqtypid, NULL) || ' ' || s.seqstart || ' ' || s.seqincrement || ' ' || s.seqmin || ' ' || s.seqmax || ' ' || s.seqcycle
    FROM n JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relkind = 'S' JOIN pg_catalog.pg_sequence s ON s.seqrelid = c.oid
)
SELECT object, substr(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(string_agg(line, E'\\n' ORDER BY line COLLATE "C"), 'UTF8')), 'hex'), 1, 16) AS hash
  FROM part GROUP BY object ORDER BY object COLLATE "C"`;

/**
 * `c` is one session inside a transaction. Definitions are printed relative to search_path, so it is pinned for the
 * rest of that transaction.
 */
export async function readFingerprint(c) {
  await c.query("SET LOCAL search_path = pg_catalog");
  return Object.fromEntries((await c.query(FINGERPRINT_SQL)).rows.map(r => [r.object, r.hash]));
}

/** What turns `before` into `after`: { object: hash } for added or changed objects, null for dropped ones. */
export function changesBetween(before, after) {
  const out = {};
  for (const object of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) if (before[object] !== after[object]) out[object] = after[object] ?? null;
  return out;
}

export const loadReference = (file = FINGERPRINT_FILE) => JSON.parse(readFileSync(file, "utf8"));

/** The expected objects at a migration version, or null when the reference does not cover it. */
export function expectedAt(reference, version) {
  if (version === reference.base) return { ...reference.objects };
  const steps = Object.keys(reference.changes).sort();
  if (!steps.includes(version)) return null;
  const objects = { ...reference.objects };
  for (const step of steps.filter(s => s <= version)) for (const [object, hash] of Object.entries(reference.changes[step])) { if (hash === null) delete objects[object]; else objects[object] = hash; }
  return objects;
}

export function fingerprintProblems(expected, actual) {
  const out = [];
  for (const [object, hash] of Object.entries(changesBetween(expected, actual))) out.push((hash === null ? "missing: " : object in expected ? "differs: " : "unexpected: ") + object);
  return out;
}

export const digest = objects => createHash("sha256").update(Object.keys(objects).sort().map(k => k + "=" + objects[k]).join("\n")).digest("hex");
