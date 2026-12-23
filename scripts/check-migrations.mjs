#!/usr/bin/env node
// Static migration consistency checks and dependency map. No database needed.
//   node scripts/check-migrations.mjs              check; exit 1 on any problem
//   node scripts/check-migrations.mjs --write-map  also regenerate docs/MIGRATION-DEPENDENCY-MAP.md
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Migrations from this number on must follow the current rules (older ones are frozen history). */
export const STRICT_FROM = 41;

export function loadMigrations(root = ROOT) {
  const dir = path.join(root, "db/migrations");
  const files = readdirSync(dir).filter(f => f.endsWith(".sql")).sort();
  const ups = files.filter(f => f.endsWith(".up.sql"));
  return ups.map(f => {
    const version = f.replace(/\.up\.sql$/u, "");
    const number = Number(version.slice(0, 3));
    const downFile = version + ".down.sql";
    return {
      version, number, upFile: f, downFile, hasDown: files.includes(downFile),
      up: readFileSync(path.join(dir, f), "utf8"),
      down: files.includes(downFile) ? readFileSync(path.join(dir, downFile), "utf8") : ""
    };
  });
}

const stripComments = sql => sql.replace(/--[^\n]*/gu, "").replace(/\/\*[\s\S]*?\*\//gu, "");

/** Objects a migration creates: schema.name → kind. */
export function createdObjects(sql) {
  const out = new Map();
  const re = /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|VIEW|MATERIALIZED\s+VIEW|FUNCTION|TRIGGER|INDEX|TYPE|SEQUENCE)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:CONCURRENTLY\s+)?("?[a-z_][a-z0-9_]*"?\.)?"?([a-z_][a-z0-9_]*)"?/giu;
  for (const m of stripComments(sql).matchAll(re)) {
    const kind = m[1].toUpperCase().replace(/\s+/gu, " ");
    const schema = (m[2] ?? "").replace(/[".]/gu, "");
    if (schema === "" && kind !== "TRIGGER" && kind !== "INDEX") continue;
    out.set((schema === "" ? "" : schema + ".") + m[3], kind);
  }
  return out;
}

export function dependencyMap(migrations) {
  const owner = new Map(); // object → version that first created it
  const edges = [];
  for (const m of migrations) {
    const body = stripComments(m.up);
    const deps = new Set();
    for (const [obj, created] of owner) {
      if (!obj.includes(".")) continue;
      const [schema, name] = obj.split(".");
      if (new RegExp("\\b" + schema + "\\." + name + "\\b", "u").test(body)) deps.add(created);
    }
    deps.delete(m.version);
    edges.push({ version: m.version, dependsOn: [...deps].sort() });
    for (const obj of createdObjects(m.up).keys()) if (!owner.has(obj)) owner.set(obj, m.version);
  }
  return edges;
}

export function checkMigrations(root = ROOT) {
  const problems = [];
  const migrations = loadMigrations(root);
  const validate = readFileSync(path.join(root, "test/postgres/validate-migrations.sh"), "utf8");
  const reviewed = new Set(JSON.parse(readFileSync(path.join(root, "db/security/destructive-reviewed.json"), "utf8")).reviewed.map(r => r.file));
  const isReviewed = m => /--\s*destructive-reviewed:/u.test(m.up) || reviewed.has(m.upFile);
  migrations.forEach((m, i) => {
    if (m.number !== i + 1) problems.push(`${m.upFile}: expected number ${String(i + 1).padStart(3, "0")} (numbering must be contiguous from 001)`);
    if (!m.hasDown) problems.push(`${m.upFile}: missing ${m.downFile}`);
    // A rollback that keeps its ledger row leaves a ledger that claims a schema it does not have, and the runner then skips it.
    else if (m.number >= 3 && !new RegExp(`DELETE\\s+FROM\\s+vie\\.schema_migrations\\s+WHERE\\s+version\\s*=\\s*'${m.version}'`, "iu").test(m.down)) problems.push(`${m.downFile}: does not remove its own vie.schema_migrations row`);
    const recorded = /INSERT INTO vie\.schema_migrations\s*\(version\)\s*VALUES\s*\('([^']+)'\)/u.exec(m.up)?.[1];
    if (recorded !== undefined && recorded !== m.version) problems.push(`${m.upFile}: records version '${recorded}' but the file is ${m.version}`);
    if (m.number < STRICT_FROM) return;
    if (!validate.includes(m.upFile)) problems.push(`${m.upFile}: not replayed by test/postgres/validate-migrations.sh`);
    if (!validate.includes(m.downFile)) problems.push(`${m.downFile}: down path not exercised by test/postgres/validate-migrations.sh`);
    const smoke = `smoke_${String(m.number).padStart(3, "0")}.sql`;
    if (!existsSync(path.join(root, "test/postgres", smoke))) problems.push(`${m.upFile}: missing test/postgres/${smoke}`);
    const body = stripComments(m.up);
    // Destructive statements need an explicit, reviewed marker on the same migration.
    if (/\b(DROP\s+TABLE|TRUNCATE|DROP\s+SCHEMA|DROP\s+COLUMN)\b/iu.test(body) && !isReviewed(m)) {
      problems.push(`${m.upFile}: destructive DDL without a '-- destructive-reviewed: <reason>' marker`);
    }
    if (/\bDELETE\s+FROM\s+vie(_app|_pub)?\.(?!schema_migrations)/iu.test(body) && !isReviewed(m)) {
      problems.push(`${m.upFile}: deletes rows without a '-- destructive-reviewed: <reason>' marker`);
    }
    // SECURITY DEFINER: pinned search_path and listed in db/security/definer-allowlist.json.
    for (const fm of body.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-z_]+\.[a-z_0-9]+)\s*\(([\s\S]*?)\$([a-z]*)\$/giu)) {
      const header = fm[2];
      if (!/SECURITY\s+DEFINER/iu.test(header)) continue;
      if (!/SET\s+search_path\s*=\s*pg_catalog\s*,\s*pg_temp/iu.test(header)) problems.push(`${m.upFile}: ${fm[1]} is SECURITY DEFINER without SET search_path = pg_catalog, pg_temp`);
      const allow = JSON.parse(readFileSync(path.join(root, "db/security/definer-allowlist.json"), "utf8"));
      if (!allow.functions.some(f => f.name === fm[1])) problems.push(`${m.upFile}: ${fm[1]} is SECURITY DEFINER but not justified in db/security/definer-allowlist.json`);
    }
    if (/GRANT[^;]*\bTO\s+(PUBLIC|anon|authenticated)\b/iu.test(body)) problems.push(`${m.upFile}: grants to PUBLIC/anon/authenticated`);
  });
  return { migrations, problems };
}

export function renderMap(migrations) {
  const edges = dependencyMap(migrations);
  const lines = [
    "# Migration dependency map",
    "",
    "Generated by `node scripts/check-migrations.mjs --write-map` from the SQL files (static analysis:",
    "a migration depends on an earlier one when it references a schema-qualified object that the earlier",
    "one created). Regenerate after adding a migration; CI fails if this file is stale.",
    "",
    "| Migration | Depends on (earliest creator of each referenced object) |",
    "| --- | --- |"
  ];
  for (const e of edges) lines.push(`| ${e.version} | ${e.dependsOn.length === 0 ? "—" : e.dependsOn.join(", ")} |`);
  return lines.join("\n") + "\n";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { migrations, problems } = checkMigrations();
  const mapPath = path.join(ROOT, "docs/MIGRATION-DEPENDENCY-MAP.md");
  const map = renderMap(migrations);
  if (process.argv.includes("--write-map")) writeFileSync(mapPath, map);
  else if (!existsSync(mapPath) || readFileSync(mapPath, "utf8") !== map) problems.push("docs/MIGRATION-DEPENDENCY-MAP.md is stale: run node scripts/check-migrations.mjs --write-map");
  process.stdout.write(JSON.stringify({ migrations: migrations.length, latest: migrations.at(-1)?.version, problems }, null, 2) + "\n");
  process.exitCode = problems.length === 0 ? 0 : 1;
}
