// Release compatibility validator: deterministic fixtures, including deliberately incompatible ones.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { analyseMigrationSql, checkManifest, checkPlanAgainstTree, evaluatePlan, extractDbReferences, runValidator, statements } from "../../scripts/release/compat.mjs";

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
  entry("004_contract", { class: "contract", oldApp: "degraded", resolvedBy: "resolvedReader", maintenanceWindow: "apply after the bridge", reversibility: "schema_only", requiresBackup: true })
] };
const APPS = {
  production: { shipsThrough: "002_prune", schemaGate: false, resolvedReader: false },
  bridge: { shipsThrough: "004_contract", schemaGate: false, resolvedReader: true },
  candidate: { shipsThrough: "004_contract", schemaGate: true, resolvedReader: true }
};
const revert = to => ({ method: "revert_merge", to });
const goodPlan = () => ({
  autoDeploy: "checksPass", serviceSuspended: false, applications: structuredClone(APPS),
  productionLedger: "002_prune", ledgerDrift: false,
  steps: [
    { id: "BK", kind: "merge", application: "production", deploys: true, provides: ["one_off_backup"], approvalGate: "BK", rollback: revert("production") },
    { id: "BR", kind: "merge", application: "bridge", deploys: true, approvalGate: "BR", rollback: revert("production") },
    { id: "A0", kind: "backup", approvalGate: "A0", coverage: "complete", encrypted: true, restoreVerified: true },
    { id: "M1", kind: "migrate", through: "003_add", approvalGate: "M1", rollback: "down migration 003" },
    { id: "M2", kind: "migrate", through: "004_contract", approvalGate: "M2", rollback: "down migration 004" },
    { id: "REC", kind: "record_ledger", level: "004_contract", evidence: "the migrate run URL" },
    { id: "CAND", kind: "merge", application: "candidate", deploys: true, approvalGate: "CAND", rollback: revert("bridge") }
  ],
  acknowledgements: [], evidence: {}
});
const plan = (p, m = MANIFEST) => evaluatePlan({ plan: p, manifest: m, migrations: MIGS, production, fileExists: () => true });
const step = (p, id) => p.steps.find(s => s.id === id);
/** The good plan with its steps in another order (ids left out are dropped). */
const ordered = (...ids) => { const p = goodPlan(); p.steps = ids.map(id => step(p, id)); return p; };
const has = (p, code, m) => assert.ok(codes(plan(p, m).findings).includes(code), `${code} expected in ${codes(plan(p, m).findings).join(", ")}`);

test("a well-ordered plan passes with nothing to acknowledge and reports maintenance windows", () => {
  const r = plan(goodPlan());
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.windows.map(w => w.version), ["004_contract"]);
});

test("auto-deploy: a merge that deploys the gated application before its schema is refused at every earlier point", () => {
  has(ordered("BK", "CAND", "A0", "M1", "M2", "REC"), "merge_deploys_before_migration");
  has(ordered("BK", "BR", "CAND", "A0", "M1", "M2", "REC"), "merge_deploys_before_migration");
  has(ordered("BK", "BR", "A0", "M1", "CAND", "M2", "REC"), "merge_deploys_before_migration");
  has(ordered("BK", "BR", "A0", "M1", "M2", "CAND", "REC"), "merge_without_recorded_level");
  const drift = goodPlan(); drift.ledgerDrift = true;
  has(drift, "merge_deploys_with_ledger_drift");
});

test("auto-deploy: it cannot be planned away; a dashboard deploy or rollback is refused", () => {
  for (const v of ["off", "commit", undefined]) { const p = goodPlan(); p.autoDeploy = v; has(p, "auto_deploy_must_stay_on"); }
  const d = goodPlan(); step(d, "CAND").kind = "deploy";
  has(d, "manual_deploy_step");
  has(d, "plan_without_deploy");
  const r = goodPlan(); step(r, "CAND").rollback = { method: "render_dashboard", to: "bridge" };
  has(r, "merge_without_revert_rollback");
  const n = goodPlan(); delete step(n, "CAND").rollback;
  has(n, "merge_without_rollback_target");
});

test("auto-deploy: a merge cannot hide that it deploys", () => {
  const p = goodPlan(); step(p, "CAND").deploys = false;
  has(p, "merge_deploy_effect_wrong");
  const q = goodPlan(); delete step(q, "BK").deploys;
  has(q, "merge_without_deploy_effect");
});

test("migrations come from main: without the bridge there is nothing to apply", () => {
  has(ordered("BK", "A0", "M1", "M2", "REC", "CAND"), "migration_files_not_on_main");
  has(ordered("BR", "A0", "M1", "M2", "REC", "CAND"), "backup_workflow_not_on_main");
});

test("main never goes back behind the applied migrations; reverting the release must return to a compatible application", () => {
  const p = ordered("BR", "A0", "M1", "M2", "BK", "REC", "CAND");
  has(p, "merge_drops_applied_migrations");
  has(p, "merge_deploys_after_incompatible_migration");
  const q = goodPlan(); step(q, "CAND").rollback = revert("production");
  has(q, "rollback_drops_applied_migrations");
  has(q, "app_rollback_degraded");
});

test("a migration that degrades or breaks the application on main is an error, not something to acknowledge", () => {
  const noReader = goodPlan(); noReader.applications.bridge.resolvedReader = false;
  has(noReader, "migration_breaks_serving_application");
  noReader.acknowledgements = [{ finding: "migration_breaks_serving_application:M2", reason: "trying to wave through an error" }];
  has(noReader, "stale_acknowledgement");
  const m = structuredClone(MANIFEST);
  m.migrations[1].oldApp = "incompatible"; delete m.migrations[1].resolvedBy;
  has(goodPlan(), "migration_breaks_serving_application", m);
});

test("suspended service: a merge proves nothing; the degrading migration waits until the bridge is seen running", () => {
  const p = goodPlan(); p.serviceSuspended = true;
  has(p, "migration_before_live_verified");
  p.acknowledgements = [{ finding: "migration_before_live_verified:M2", reason: "stale baselines only, until the latest commit is deployed" }];
  has(p, "migration_before_live_verified");
  p.acknowledgements = [];
  const live = application => ({ id: "LIVE", kind: "verify_live", application });
  const withLive = (before, application = "bridge") => { const q = structuredClone(p); q.steps.splice(q.steps.findIndex(s => s.id === before), 0, live(application)); return q; };
  assert.deepEqual(codes(plan(withLive("M2")).findings), []);
  has(withLive("BR"), "verify_live_wrong_application");
  has(withLive("M2", "production"), "verify_live_wrong_application");
  has(withLive("REC"), "migration_before_live_verified");
  const m = structuredClone(MANIFEST); m.migrations[1].oldApp = "incompatible"; delete m.migrations[1].resolvedBy;
  has(p, "migration_breaks_serving_application", m);
});

test("hazard: no migration, reconciliation or destructive step without a verified backup", () => {
  const p = goodPlan(); step(p, "A0").restoreVerified = false;
  p.steps.push({ id: "H1", kind: "verify" }, { id: "RET", kind: "enable_retention", approvalGate: "RET" }, { id: "V1", kind: "vacuum", mode: "full", approvalGate: "V1" });
  for (const k of ["backup_not_verifiable", "migrate_before_backup", "missing_backup_before_irreversible", "destructive_without_backup", "vacuum_full_without_window", "retention_without_decision", "recovery_evidence_missing"]) has(p, k);
  has(ordered("BK", "BR", "M1", "A0", "M2", "REC", "CAND"), "migrate_before_backup");
});

test("hazard: rows are deleted or rewritten only after the live release is verified", () => {
  const full = goodPlan();
  full.evidence = { backupRestoreRehearsal: "r.md", rollbackRehearsal: "r.md" };
  const v1 = { id: "V1", kind: "vacuum", mode: "full", table: "vie.market_candles", approvalGate: "V1", window: "owner maintenance window, product paused" };
  full.steps.push(v1);
  has(full, "destructive_before_health_verified");
  full.steps.splice(-1, 0, { id: "H1", kind: "verify" });
  assert.deepEqual(codes(plan(full).findings), ["vacuum_full_blocks_table"], "reported until the owner acknowledges the window");
  full.acknowledgements.push({ finding: "vacuum_full_blocks_table:V1", reason: "owner accepts the table lock for the rewrite window" });
  assert.deepEqual(codes(plan(full).findings), []);
  assert.equal(plan(full).windows.at(-1).locks, "ACCESS EXCLUSIVE (VACUUM FULL rewrite)");
});

test("hazard: ledger drift must be reconciled after the backup and before any migration", () => {
  const p = goodPlan(); p.ledgerDrift = true;
  has(p, "migrate_with_ledger_drift");
  p.steps.splice(0, 0, { id: "C1", kind: "ledger_reconcile", approvalGate: "C1" });
  const c = codes(plan(p).findings);
  assert.ok(c.includes("reconcile_before_backup"));
  assert.ok(!c.includes("migrate_with_ledger_drift"));
});

test("hazard: missing rollback plan or approval gate; a recorded level that was not applied; incomplete or out-of-order plans", () => {
  const p = goodPlan();
  delete step(p, "M1").rollback; delete step(p, "M2").approvalGate; delete step(p, "CAND").approvalGate;
  assert.deepEqual(codes(plan(p).findings), ["missing_rollback_plan", "step_without_approval_gate", "step_without_approval_gate"]);
  has(ordered("BK", "BR", "A0", "M2", "M1", "REC", "CAND"), "plan_migration_order");
  has(ordered("BK", "BR", "A0", "M1", "M2"), "plan_without_deploy");
  has(ordered("BK", "BR", "A0", "M1", "REC", "CAND"), "recorded_level_not_applied");
  has(ordered("BK", "BR", "A0", "M1"), "plan_incomplete");
  const e = goodPlan(); delete step(e, "REC").evidence;
  has(e, "recorded_level_without_evidence");
});

test("resolvedBy cannot be used to excuse anything but a declared degradation", () => {
  assert.deepEqual(codes(check([{ version: "003_e", sql: "SELECT 1;" }], [entry("003_e", { resolvedBy: "resolvedReader" })])), ["resolved_by_invalid"]);
  assert.deepEqual(codes(check([{ version: "003_e", sql: "SELECT 1;" }], [entry("003_e", { oldApp: "degraded", maintenanceWindow: "declared window", resolvedBy: "schemaGate" })])), ["resolved_by_invalid"]);
});

// ---------------------------------------------------------------- the real release

const REAL = JSON.parse(readFileSync(new URL("../../release/release-plan.json", import.meta.url), "utf8"));

test("the repository's own manifest, plan and migrations pass the validator (the real 040-051 release)", () => {
  const r = runValidator();
  assert.deepEqual(r.findings.filter(f => f.severity === "error" || f.severity === "warning"), []);
  assert.equal(r.ok, true);
  const without = runValidator({ plan: { ...REAL, steps: REAL.steps.filter(x => x.id !== "LIVE") } });
  assert.equal(without.ok, false);
  assert.ok(without.findings.some(f => f.code === "migration_before_live_verified" && f.subject === "M2" && f.severity === "error"), "046 never runs on the assumption that a merge was deployed");
});

test("the plan's description of the candidate and of Render must match the tree", () => {
  const tree = { shipped: ["051_product_schema_status"], schemaGate: true, resolvedReader: true, render: { trigger: "checksPass" } };
  const args = { plan: REAL, tree, ledger: { latest: REAL.productionLedger }, manifest: { baseline: REAL.productionLedger } };
  assert.deepEqual(checkPlanAgainstTree(args), []);
  for (const bad of [{ schemaGate: false }, { resolvedReader: false }, { shipped: ["050_x"] }, { render: { trigger: "off" } }]) assert.deepEqual(codes(checkPlanAgainstTree({ ...args, tree: { ...tree, ...bad } })), ["plan_application_mismatch"]);
});

// The order used before the bridge: every merge first, or the release merged with its migrations still pending.
test("negative controls: the previous release orders are refused", () => {
  const run = (...ids) => codes(runValidator({ plan: { ...REAL, steps: ids.map(id => REAL.steps.find(s => s.id === id)) } }).findings);
  assert.ok(run("P83", "P84", "P82", "A0", "C1", "M1", "M2", "M3", "REC", "P80", "H1").includes("migration_files_not_on_main"));
  assert.ok(run("P82", "P84", "P83", "P80", "A0", "C1", "M1", "M2", "M3", "REC", "H1").includes("merge_deploys_before_migration"));
  assert.ok(run("P82", "P84", "P83", "BR", "P80", "A0", "C1", "M1", "M2", "M3", "REC", "H1").includes("merge_deploys_before_migration"));
  const reason = plan => runValidator({ plan }).ok;
  assert.equal(reason({ ...REAL, autoDeploy: "off" }), false);
});

// Every single-step move of the real plan. An accepted order must keep the safety invariants below, checked
// independently of the validator; anything else must be refused.
test("the real plan: every single-step move is refused unless it keeps every ordering invariant", () => {
  const ids = REAL.steps.map(s => s.id);
  const before = (o, a, b) => o.indexOf(a) < o.indexOf(b);
  const invariants = [["P82", "A0"], ["A0", "C1"], ["C1", "M1"], ["BR", "M1"], ["M1", "M2"], ["BR", "LIVE"], ["LIVE", "M2"], ["M2", "M3"], ["M3", "REC"], ["REC", "P80"], ["P80", "H1"], ["H1", "RET"], ["H1", "R1"], ["H1", "V1"], ["R1", "V1"], ["P82", "BR"], ["P84", "BR"], ["P83", "BR"]];
  let accepted = 0, refused = 0;
  for (let i = 0; i < ids.length; i++) for (let j = 0; j < ids.length; j++) {
    if (i === j || j === i + 1) continue;
    const steps = [...REAL.steps];
    const [s] = steps.splice(i, 1);
    steps.splice(j > i ? j - 1 : j, 0, s);
    const order = steps.map(x => x.id);
    const safe = invariants.every(([a, b]) => before(order, a, b));
    const ok = runValidator({ plan: { ...REAL, steps } }).ok;
    if (ok) { accepted++; assert.ok(safe, "unsafe order accepted: " + order.join(">")); } else refused++;
  }
  assert.ok(refused > 100 && accepted > 5, `${accepted} accepted, ${refused} refused`);
});
