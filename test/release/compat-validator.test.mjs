// Release compatibility validator: deterministic fixtures, including deliberately incompatible ones.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { analyseMigrationSql, checkManifest, evaluatePlan, extractDbReferences, runValidator, statements } from "../../scripts/release/compat.mjs";

const codes = findings => findings.filter(f => f.severity === "error" || f.severity === "warning").map(f => f.code).sort();

// A small synthetic history: baseline 002, release 003-006.
const BASE = [
  { version: "001_base", sql: "CREATE TABLE vie.items (id INT PRIMARY KEY, label TEXT);\nCREATE TABLE vie.audit (id INT);\nCREATE VIEW vie_app.v_items AS SELECT id FROM vie.items;\nCREATE TRIGGER items_append_only BEFORE UPDATE ON vie.items FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();" },
  { version: "002_prune", sql: "CREATE FUNCTION vie.prune() RETURNS void LANGUAGE plpgsql AS $$ BEGIN DELETE FROM vie.audit WHERE id < 0; END $$;" }
];
const entry = (version, over = {}) => ({
  version, class: "expand", oldApp: "compatible", oldAppDetail: "additive only, verified", candidateRequires: false,
  candidateDetail: "not read by the product", changesExistingData: false, removesObjects: [], destructive: false,
  reversibility: "lossless", locks: "new objects only", maintenanceWindow: null, requiresBackup: false, ...over
});
const production = { references: ["vie.items", "vie_app.v_items", "vie.audit"], ledgerRule: { toleratesUnknownApplied: true, detail: "" } };
function check(migs, entries, opts = {}) {
  return checkManifest({ migrations: [...BASE, ...migs], manifest: { baseline: "002_prune", migrations: entries }, production: opts.production ?? production, candidateRefs: opts.candidateRefs ?? [], declarationsFrom: opts.declarationsFrom ?? "900" });
}

test("SQL analysis: comments and strings are ignored; dollar bodies stay with their statement", () => {
  const sql = "-- DROP TABLE vie.items;\n/* DELETE FROM vie.items */ SELECT 'DROP TABLE vie.x;';\nCREATE FUNCTION vie.f() RETURNS void LANGUAGE sql AS $f$ DELETE FROM vie.items; $f$;\nDO $$ BEGIN DELETE FROM vie.audit; END $$;";
  assert.equal(statements(sql).length, 3);
  const a = analyseMigrationSql(sql);
  assert.deepEqual(a.removed, []);
  assert.deepEqual(a.deletes.map(d => [d.table, d.when, d.in]), [["vie.items", "deferred", "vie.f"], ["vie.audit", "immediate", "do_block"]]);
});

test("SQL analysis: a trigger dropped and re-created on the same table is a replacement, otherwise a removal", () => {
  const swap = analyseMigrationSql("DROP TRIGGER items_append_only ON vie.items; CREATE TRIGGER items_guard BEFORE UPDATE ON vie.items FOR EACH ROW EXECUTE FUNCTION vie.g();");
  assert.deepEqual(swap.removed, []);
  assert.deepEqual(swap.replaced, ["trigger vie.items.items_append_only"]);
  assert.deepEqual(analyseMigrationSql("DROP TRIGGER items_append_only ON vie.items;").removed, ["trigger vie.items.items_append_only"]);
});

test("a clean expand migration passes", () => {
  assert.deepEqual(codes(check([{ version: "003_add", sql: "CREATE TABLE vie.extra (id INT);" }], [entry("003_add")])), []);
});

test("incompatible fixture: an undeclared DROP of an object the production app reads", () => {
  const c = codes(check([{ version: "003_drop", sql: "DROP VIEW vie_app.v_items;" }], [entry("003_drop")]));
  assert.ok(c.includes("undeclared_removal"));
  assert.ok(c.includes("removal_requires_contract"));
  assert.ok(c.includes("removal_breaks_old_app"));
});

test("a declared contract still cannot claim the old app stays compatible", () => {
  const c = codes(check([{ version: "003_drop", sql: "DROP VIEW vie_app.v_items;" }], [entry("003_drop", { class: "contract", removesObjects: ["view vie_app.v_items"] })]));
  assert.deepEqual(c, ["removal_breaks_old_app"]);
  const ok = codes(check([{ version: "003_drop", sql: "DROP VIEW vie_app.v_items;" }],
    [entry("003_drop", { class: "contract", oldApp: "incompatible", removesObjects: ["view vie_app.v_items"], maintenanceWindow: "application stopped for the swap" })]));
  assert.deepEqual(ok, []);
});

test("incompatible fixture: dropping a trigger on a table the production app uses (the 046 shape) is caught", () => {
  const c = codes(check([{ version: "003_untrigger", sql: "DROP TRIGGER items_append_only ON vie.items;" }], [entry("003_untrigger", { removesObjects: ["trigger vie.items.items_append_only"] })]));
  assert.ok(c.includes("removal_requires_contract"));
  assert.ok(c.includes("trigger_removal_unreviewed"));
});

test("incompatible fixture: data deleted when the migration is applied", () => {
  const c = codes(check([{ version: "003_purge", sql: "DELETE FROM vie.audit WHERE id < 10;" }], [entry("003_purge")]));
  assert.ok(c.includes("immediate_deletion"));
  const truncate = codes(check([{ version: "003_purge", sql: "TRUNCATE vie.audit;" }], [entry("003_purge")]));
  assert.ok(truncate.includes("immediate_deletion"));
});

test("incompatible fixture: a function that newly deletes production data without an owner gate (the original 045 shape)", () => {
  const sql = "CREATE OR REPLACE FUNCTION vie.prune() RETURNS void LANGUAGE plpgsql AS $$ BEGIN DELETE FROM vie.audit WHERE id < 0; DELETE FROM vie.items WHERE id < 0; END $$;";
  const undeclared = codes(check([{ version: "003_ret", sql }], [entry("003_ret", { class: "operational", replacesObjects: ["function vie.prune"] })]));
  assert.ok(undeclared.includes("deferred_deletion_undeclared"));
  const ungated = codes(check([{ version: "003_ret", sql }], [entry("003_ret", { class: "operational", replacesObjects: ["function vie.prune"], destructive: true, deletionGate: "owner_retention_policy", reversibility: "irreversible_data", requiresBackup: true })]));
  assert.deepEqual(ungated, ["retention_not_gated"], "the pre-existing audit deletion is accepted; the new items deletion is not");
  const gated = sql.replace("DELETE FROM vie.items WHERE id < 0;", "IF vie.retention_policy_enabled('items') THEN DELETE FROM vie.items WHERE id < 0; END IF;");
  assert.deepEqual(codes(check([{ version: "003_ret", sql: gated }], [entry("003_ret", { class: "operational", replacesObjects: ["function vie.prune"], destructive: true, deletionGate: "owner_retention_policy", reversibility: "irreversible_data", requiresBackup: true })])), []);
});

test("an owner-run deleting function may not be scheduled", () => {
  const sql = "CREATE FUNCTION vie.retire() RETURNS void LANGUAGE sql AS $$ DELETE FROM vie.items WHERE id < 0 $$;\nDO $$ BEGIN PERFORM cron.schedule('retire', '0 * * * *', $job$SELECT vie.retire()$job$); END $$;";
  const c = codes(check([{ version: "003_retire", sql }], [entry("003_retire", { class: "operational", destructive: true, deletionGate: "owner_run_function" })]));
  assert.ok(c.includes("owner_run_function_scheduled"));
});

test("irreversible entries need a backup; non-compatible entries need a window; scheduled jobs need the operational class", () => {
  const c = codes(check([{ version: "003_x", sql: "DO $$ BEGIN PERFORM cron.schedule('j', '0 * * * *', $job$SELECT 1$job$); END $$;" }],
    [entry("003_x", { reversibility: "irreversible_data", oldApp: "degraded" })]));
  assert.deepEqual(c, ["incompatible_without_window", "irreversible_without_backup", "scheduled_job_requires_operational"]);
});

test("replacing an existing view must be declared; a candidate dependency must be explained", () => {
  const c = codes(check([{ version: "003_v", sql: "CREATE OR REPLACE VIEW vie_app.v_items AS SELECT id, 1 AS extra FROM vie.items;" }], [entry("003_v")]));
  assert.deepEqual(c, ["undeclared_replacement"]);
  const d = codes(check([{ version: "003_n", sql: "CREATE VIEW vie_app.v_new AS SELECT 1;" }], [entry("003_n", { candidateDetail: "the product shows it" })], { candidateRefs: ["vie_app.v_new"] }));
  assert.deepEqual(d, ["candidate_dependency_unexplained"]);
});

test("destructive ALTERs are contract steps; manifest entries must match migration files", () => {
  const c = codes(check([{ version: "003_a", sql: "ALTER TABLE vie.items DROP COLUMN label;" }], [entry("003_a"), entry("009_ghost")]));
  assert.deepEqual(c, ["destructive_alter_requires_contract", "manifest_unknown_migration"]);
  assert.deepEqual(codes(check([{ version: "003_a", sql: "SELECT 1;" }], [])), ["manifest_missing_entry"]);
});

test("from the declaration cut-over, the SQL must declare compatibility exactly as the manifest classifies it", () => {
  const opts = { declarationsFrom: "003" };
  assert.deepEqual(codes(check([{ version: "003_e", sql: "CREATE TABLE vie.e (id INT);" }], [entry("003_e")], opts)), ["missing_compatibility_declaration"]);
  const declared = "CREATE TABLE vie.e (id INT);\nINSERT INTO vie.schema_migration_compatibility (version, previous_release_compatible) VALUES ('003_e', true);";
  assert.deepEqual(codes(check([{ version: "003_e", sql: declared }], [entry("003_e")], opts)), []);
  const lying = declared.replace("vie.e (id INT)", "vie.e (id INT);\nDROP VIEW vie_app.v_items");
  assert.ok(codes(check([{ version: "003_e", sql: lying }], [entry("003_e", { class: "contract", oldApp: "incompatible", removesObjects: ["view vie_app.v_items"], maintenanceWindow: "application stopped" })], opts)).includes("declaration_contradicts_manifest"));
  assert.deepEqual(codes(check([{ version: "003_e", sql: declared }], [entry("003_e")])), ["early_compatibility_declaration"]);
});

test("code reference extraction", () => {
  assert.deepEqual([...extractDbReferences("q(`SELECT * FROM vie.items JOIN vie_app.v_items`); // vie.items")].sort(), ["vie.items", "vie_app.v_items"]);
});

// ---------------------------------------------------------------- plan hazards

const MIGS = [...BASE, { version: "003_add", sql: "" }, { version: "004_contract", sql: "" }];
const MANIFEST = { baseline: "002_prune", migrations: [
  entry("003_add"),
  entry("004_contract", { class: "contract", oldApp: "degraded", maintenanceWindow: "apply right before deploy", reversibility: "schema_only", requiresBackup: true })
] };
const SHA = "a".repeat(40), OLD = "b".repeat(40);
const goodPlan = () => ({
  productionLedger: "002_prune", ledgerDrift: false,
  steps: [
    { id: "A0", kind: "backup", approvalGate: "A0", coverage: "complete", encrypted: true, restoreVerified: true },
    { id: "M1", kind: "migrate", through: "003_add", approvalGate: "M1", rollback: "down migration 003" },
    { id: "M2", kind: "migrate", through: "004_contract", approvalGate: "M2", rollback: "down migration 004" },
    { id: "D1", kind: "deploy", commit: SHA, rollbackTo: OLD, approvalGate: "D1" }
  ],
  acknowledgements: [
    { finding: "migration_before_deploy_degraded:M2", reason: "applied immediately before the deploy" },
    { finding: "app_rollback_degraded:D1", reason: "rollback is degraded, not an outage" }
  ],
  evidence: {}
});
const plan = (p, prod = production) => evaluatePlan({ plan: p, manifest: MANIFEST, migrations: MIGS, production: prod, fileExists: () => true });

test("a well-ordered plan passes with its warnings acknowledged and reports maintenance windows", () => {
  const r = plan(goodPlan());
  assert.deepEqual(codes(r.findings), []);
  assert.deepEqual(r.findings.map(f => f.severity), ["acknowledged", "acknowledged"]);
  assert.deepEqual(r.windows.map(w => w.version), ["004_contract"]);
});

test("hazard: deploy before migration (the candidate's gate would refuse readiness: outage)", () => {
  const p = goodPlan();
  p.steps = [p.steps[0], p.steps[1], p.steps[3], p.steps[2]];
  p.acknowledgements = [];
  const c = codes(plan(p).findings);
  assert.ok(c.includes("deploy_before_migration"));
});

test("hazard: migration before deploy that breaks the serving production app", () => {
  const m = structuredClone(MANIFEST);
  m.migrations[1].oldApp = "incompatible";
  const r = evaluatePlan({ plan: goodPlan(), manifest: m, migrations: MIGS, production, fileExists: () => true });
  assert.ok(codes(r.findings).includes("migration_before_deploy_incompatible"));
  const stopped = goodPlan();
  stopped.steps[2].applicationStopped = true;
  stopped.acknowledgements = [{ finding: "app_rollback_degraded:D1", reason: "rollback is degraded, not an outage" }];
  const r2 = evaluatePlan({ plan: stopped, manifest: m, migrations: MIGS, production, fileExists: () => true });
  assert.ok(!codes(r2.findings).includes("migration_before_deploy_incompatible"), "a planned maintenance window (application stopped) is the remedy");
});

test("hazard: an unacknowledged degraded window blocks; an acknowledgement of an error is refused", () => {
  const p = goodPlan();
  p.acknowledgements = [];
  assert.deepEqual(codes(plan(p).findings), ["app_rollback_degraded", "migration_before_deploy_degraded"]);
  const q = goodPlan();
  q.steps.splice(0, 1);
  q.acknowledgements.push({ finding: "missing_backup_before_irreversible:M2", reason: "trying to wave through an error" });
  const c = codes(plan(q).findings);
  assert.ok(c.includes("missing_backup_before_irreversible"));
  assert.ok(c.includes("stale_acknowledgement"));
});

test("hazard: irreversible or destructive steps without a verified backup or owner decision; VACUUM FULL windows", () => {
  const p = goodPlan();
  p.steps[0].restoreVerified = false;
  p.steps.push({ id: "RET", kind: "enable_retention", approvalGate: "RET" }, { id: "V1", kind: "vacuum", mode: "full", approvalGate: "V1" });
  const c = codes(plan(p).findings);
  for (const k of ["backup_not_verifiable", "missing_backup_before_irreversible", "destructive_without_backup", "vacuum_full_without_window", "retention_without_decision", "recovery_evidence_missing"]) assert.ok(c.includes(k), k);
  const full = goodPlan();
  full.evidence = { backupRestoreRehearsal: "r.md", rollbackRehearsal: "r.md" };
  full.steps.push({ id: "V1", kind: "vacuum", mode: "full", table: "vie.market_candles", approvalGate: "V1", window: "owner maintenance window, product paused" });
  assert.ok(codes(plan(full).findings).includes("vacuum_full_blocks_table"), "a planned VACUUM FULL is reported until the owner acknowledges the window");
  full.acknowledgements.push({ finding: "vacuum_full_blocks_table:V1", reason: "owner accepts the table lock for the rewrite window" });
  assert.deepEqual(codes(plan(full).findings), []);
  assert.equal(plan(full).windows.at(-1).locks, "ACCESS EXCLUSIVE (VACUUM FULL rewrite)");
});

test("hazard: ledger drift must be reconciled after the backup and before any migration", () => {
  const p = goodPlan();
  p.ledgerDrift = true;
  assert.ok(codes(plan(p).findings).includes("migrate_with_ledger_drift"));
  p.steps.splice(0, 0, { id: "C1", kind: "ledger_reconcile", approvalGate: "C1" });
  const c = codes(plan(p).findings);
  assert.ok(c.includes("reconcile_before_backup"));
  assert.ok(!c.includes("migrate_with_ledger_drift"));
});

test("hazard: missing rollback plan, approval gate, commit, rollback target; incomplete or out-of-order plans", () => {
  const p = goodPlan();
  delete p.steps[1].rollback;
  delete p.steps[2].approvalGate;
  p.steps[3].commit = "main";
  delete p.steps[3].rollbackTo;
  p.acknowledgements = [{ finding: "migration_before_deploy_degraded:M2", reason: "applied immediately before the deploy" }];
  assert.deepEqual(codes(plan(p).findings), ["deploy_without_commit", "deploy_without_rollback_target", "missing_rollback_plan", "step_without_approval_gate"]);
  const q = goodPlan();
  q.steps = [q.steps[0], q.steps[2], q.steps[1]];
  q.acknowledgements = [{ finding: "migration_before_deploy_degraded:M2", reason: "applied immediately before the deploy" }];
  assert.deepEqual(codes(plan(q).findings), ["plan_migration_order", "plan_without_deploy"]);
  const r = goodPlan();
  r.steps.splice(2, 1);
  r.acknowledgements = [];
  assert.ok(codes(plan(r).findings).includes("plan_incomplete"));
});

test("hazard: production tooling that refuses unknown migrations is reported for every migrate step before the deploy", () => {
  const prod = { ...production, ledgerRule: { toleratesUnknownApplied: false, detail: "old backup refuses" } };
  const c = plan(goodPlan(), prod).findings.filter(f => f.code === "old_tooling_refuses_new_migrations").map(f => f.subject);
  assert.deepEqual(c, ["M1", "M2"]);
});

test("the repository's own manifest, plan and migrations pass the validator (the real 040-051 release)", () => {
  const r = runValidator();
  const blocking = r.findings.filter(f => f.severity === "error" || f.severity === "warning");
  assert.deepEqual(blocking, []);
  assert.equal(r.ok, true);
  assert.ok(r.findings.some(f => f.code === "migration_before_deploy_degraded" && f.subject === "M2" && f.severity === "acknowledged"), "046 is flagged and owner-acknowledged, never silently accepted");
});

test("the real plan is refused if the deploy is moved before the last migration", () => {
  const p = JSON.parse(readFileSync(new URL("../../release/release-plan.json", import.meta.url), "utf8"));
  const d = p.steps.findIndex(s => s.kind === "deploy");
  assert.ok(d > 0);
  const [dep] = p.steps.splice(d, 1);
  p.steps.splice(2, 0, dep);
  const r = runValidator({ plan: p });
  assert.ok(r.findings.some(f => f.code === "deploy_before_migration" && f.severity === "error"));
  assert.equal(r.ok, false);
});

// Every single-step move of the real release plan: the validator must refuse each unsafe order, and the only orders
// it accepts are the known-safe ones (retention enabled later, mirror retirement after it, the deploy any time after
// the last migration). A new accepted order fails this test until it is reviewed.
test("the real plan: every single-step move is refused unless it is a reviewed safe order", () => {
  const base = JSON.parse(readFileSync(new URL("../../release/release-plan.json", import.meta.url), "utf8"));
  const safe = new Set([
    "A0>C1>M1>M2>M3>RET>R1>V1>D5>H1", "A0>C1>M1>M2>M3>R1>RET>V1>D5>H1", "A0>C1>M1>M2>M3>R1>V1>RET>D5>H1",
    "A0>C1>M1>M2>M3>R1>V1>D5>RET>H1", "A0>C1>M1>M2>RET>M3>R1>D5>V1>H1", "A0>C1>M1>M2>RET>M3>D5>R1>V1>H1"
  ]);
  const accepted = new Set();
  const ids = base.steps.map(s => s.id);
  for (let i = 0; i < ids.length; i++) for (let j = 0; j < ids.length; j++) {
    if (i === j || j === i + 1) continue;
    const steps = [...base.steps];
    const [s] = steps.splice(i, 1);
    steps.splice(j > i ? j - 1 : j, 0, s);
    if (runValidator({ plan: { ...base, steps } }).ok) accepted.add(steps.map(x => x.id).join(">"));
  }
  assert.deepEqual([...accepted].filter(o => !safe.has(o)), [], "unreviewed orders accepted");
  const codesFor = order => { const steps = order.split(">").map(id => base.steps.find(s => s.id === id)); return codes(runValidator({ plan: { ...base, steps } }).findings.filter(f => f.severity === "error")); };
  assert.ok(codesFor("A0>C1>M1>RET>M2>M3>R1>V1>D5>H1").includes("step_before_its_migration"), "retention before 045 exists");
  assert.ok(codesFor("A0>C1>M1>M2>RET>R1>M3>V1>D5>H1").includes("step_before_its_migration"), "retirement before 050 exists");
  assert.ok(codesFor("A0>C1>M1>M2>RET>M3>V1>R1>D5>H1").includes("vacuum_before_retirement"));
  assert.ok(codesFor("A0>C1>M1>M2>RET>M3>R1>V1>H1>D5").includes("verify_before_deploy"));
  assert.ok(codesFor("C1>A0>M1>M2>RET>M3>R1>V1>D5>H1").includes("reconcile_before_backup"));
  assert.ok(codesFor("A0>M1>C1>M2>RET>M3>R1>V1>D5>H1").includes("migrate_with_ledger_drift"));
  assert.ok(codesFor("A0>C1>M1>M2>RET>D5>M3>R1>V1>H1").includes("deploy_before_migration"));
});
