// Build 21: release gate and migration consistency checks (static; no database).
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateGate, renderEnv, failClosedViolations } from "../../scripts/release-gate.mjs";
import { checkMigrations, createdObjects, dependencyMap, loadMigrations, renderMap } from "../../scripts/check-migrations.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const render = readFileSync(path.join(ROOT, "render.yaml"), "utf8");
const approvals = JSON.parse(readFileSync(path.join(ROOT, "release/approvals.json"), "utf8"));

test("the current tree passes the release gate", () => {
  const r = evaluateGate({ renderText: render, approvals });
  assert.equal(r.pass, true, JSON.stringify(r.checks.filter(c => !c.pass)));
});

test("enabling an unapproved capability blocks the release", () => {
  const on = render.replace(/(key: SPATIUM_STRATEGY_ENGINE_ENABLED\n\s*value: )"false"/u, '$1"true"');
  assert.notEqual(on, render);
  const r = evaluateGate({ renderText: on, approvals });
  assert.equal(r.pass, false);
  assert.match(r.checks.find(c => c.id === "capability:strategy_engine").detail, /WITHOUT APPROVAL/u);
});

test("an unregistered *_ENABLED=true flag blocks the release (fail closed)", () => {
  const extra = render + "\n      - key: SPATIUM_SOMETHING_NEW_ENABLED\n        value: \"true\"\n";
  const r = evaluateGate({ renderText: extra, approvals });
  assert.equal(r.pass, false);
  assert.ok(r.checks.some(c => c.id === "capability:unregistered:SPATIUM_SOMETHING_NEW_ENABLED" && !c.pass));
});

test("applying pending migrations needs recorded owner approval", () => {
  // Pinned level: the rule must keep being tested after production reaches the latest migration.
  const at039 = { ...approvals, migrations: { ...approvals.migrations, productionApplied: "039_volume_profile_baseline_ranges", pendingApprovedForProduction: [] } };
  const r = evaluateGate({ renderText: render, approvals: at039, deployMigrations: true });
  assert.equal(r.checks.find(c => c.id === "migrations:production_approval").pass, false);
  const approved = { ...at039, migrations: { ...at039.migrations, pendingApprovedForProduction: loadMigrations().filter(m => m.version > at039.migrations.productionApplied).map(m => ({ version: m.version, approver: "owner" })) } };
  assert.equal(evaluateGate({ renderText: render, approvals: approved, deployMigrations: true }).checks.find(c => c.id === "migrations:production_approval").pass, true);
});

test("engineering never records approvals for gated capabilities that are off", () => {
  for (const c of approvals.capabilities.filter(c => c.status === "not_approved")) assert.equal(c.approved, false, c.id);
});

test("flags read by the runtime are fail-closed", () => {
  assert.deepEqual(failClosedViolations(), []);
});

test("render env parsing keeps secrets unset", () => {
  const env = renderEnv(render);
  assert.equal(env.SPATIUM_STRATEGY_ENGINE_ENABLED, "false");
  assert.equal(env.SPATIUM_BOT_TOKEN, null);
});

test("migrations are contiguous, paired, replayed, smoke-tested, and the dependency map is current", () => {
  const { migrations, problems } = checkMigrations();
  assert.deepEqual(problems, []);
  assert.equal(readFileSync(path.join(ROOT, "docs/MIGRATION-DEPENDENCY-MAP.md"), "utf8"), renderMap(migrations));
  const map = new Map(dependencyMap(migrations).map(e => [e.version, e.dependsOn]));
  assert.ok(map.get("046_derive_baseline_5m_from_scan_bars").includes("045_bound_baseline_mirror_retention"));
  assert.ok(map.get("043_fundamental_surge_context").includes("042_fundamental_intelligence_foundation"));
});

test("the checker catches a gap, an unlisted SECURITY DEFINER and an unreviewed delete", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mig-check-"));
  for (const d of ["db", "test/postgres"]) cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  const mig = path.join(dir, "db/migrations");
  // The bad migration takes the next free number, so this test does not go stale as migrations are added.
  const latest = Math.max(...readdirSync(mig).filter(f => /^\d{3}_.*\.up\.sql$/u.test(f)).map(f => Number(f.slice(0, 3))));
  const n = String(latest + 1).padStart(3, "0"), skip = String(latest + 2).padStart(3, "0");
  writeFileSync(path.join(mig, n + "_bad.up.sql"), "CREATE FUNCTION vie.bad() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;\nDELETE FROM vie.signals;\nGRANT EXECUTE ON FUNCTION vie.bad() TO anon;\n");
  writeFileSync(path.join(mig, n + "_bad.down.sql"), "DROP FUNCTION vie.bad();\n");
  const p = checkMigrations(dir).problems.join("\n");
  assert.match(p, new RegExp(n + "_bad.up.sql: not replayed", "u"));
  assert.match(p, new RegExp("missing test/postgres/smoke_" + n + ".sql", "u"));
  assert.match(p, /vie.bad is SECURITY DEFINER without SET search_path/u);
  assert.match(p, /not justified in db\/security\/definer-allowlist.json/u);
  assert.match(p, /deletes rows without/u);
  assert.match(p, /grants to PUBLIC\/anon\/authenticated/u);
  renameSync(path.join(mig, n + "_bad.up.sql"), path.join(mig, skip + "_bad.up.sql"));
  assert.match(checkMigrations(dir).problems.join("\n"), new RegExp("expected number " + n, "u"));
  assert.equal(createdObjects("CREATE OR REPLACE VIEW vie_pub.x AS SELECT 1").get("vie_pub.x"), "VIEW");
});
