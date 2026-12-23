#!/usr/bin/env node
// Release compatibility validator (docs/release/MIGRATION-POLICY.md).
//
// Pure analysis: reads files, never connects to a database, never applies a migration, never deploys.
//
//   node scripts/release/compat.mjs                      check manifest + plan for the working tree
//   node scripts/release/compat.mjs --json               machine-readable report
//   node scripts/release/compat.mjs --write-requirements <old-tree>
//                                                        regenerate release/production-app-requirements.json
//                                                        from a checkout of the production application
//
// It compares (1) the production application's database references, (2) the candidate's references,
// (3) the planned release sequence (release/release-plan.json), in which a merge to main is a deploy, and (4) each migration's SQL, against the
// classification in release/migration-compatibility.json, and reports deploy-before-migration and
// migration-before-deploy hazards, unsafe coexistence, irreversible steps without backup or recovery
// evidence, and the maintenance windows the plan needs. Exit 1 on any error or unacknowledged warning.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LEDGER_FILE, describeTree } from "./deploy-guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const CLASSES = ["expand", "migrate", "contract", "operational"];
export const OLD_APP = ["compatible", "degraded", "incompatible"];
export const REVERSIBILITY = ["lossless", "schema_only", "irreversible_data"];
export const DELETION_GATES = ["owner_retention_policy", "owner_run_function"];
// Owner operations and the function each one calls (created by a release migration).
export const STEP_FUNCTIONS = { enable_retention: "vie.set_retention_policy", retire_mirror: "vie.retire_redundant_mirror_candles" };
// There is no "deploy" step: Render deploys main itself (checksPass), so the only way to deploy is a merge.
export const STEP_KINDS = ["merge", "backup", "ledger_reconcile", "migrate", "record_ledger", "enable_retention", "retire_mirror", "vacuum", "verify_live", "verify"];
const DESTRUCTIVE_STEPS = new Set(["enable_retention", "retire_mirror", "vacuum"]);

// ---------------------------------------------------------------- SQL analysis

/** Strip comments and split into top-level segments, keeping dollar-quoted bodies with their statement. */
export function stripSqlComments(sql) {
  let out = "", i = 0, dollar = null;
  while (i < sql.length) {
    if (dollar !== null) {
      if (sql.startsWith(dollar, i)) { out += dollar; i += dollar.length; dollar = null; continue; }
      out += sql[i++]; continue;
    }
    const tag = /^\$[A-Za-z_]*\$/u.exec(sql.slice(i, i + 64));
    if (tag) { dollar = tag[0]; out += dollar; i += dollar.length; continue; }
    if (sql.startsWith("--", i)) { while (i < sql.length && sql[i] !== "\n") i++; continue; }
    if (sql.startsWith("/*", i)) { const e = sql.indexOf("*/", i + 2); i = e < 0 ? sql.length : e + 2; continue; }
    if (sql[i] === "'") { const m = /^'(?:[^']|'')*'/u.exec(sql.slice(i)); const s = m ? m[0] : sql.slice(i); out += s; i += s.length; continue; }
    out += sql[i++];
  }
  return out;
}

/** Split into statements on top-level semicolons; each statement records its dollar-quoted bodies. */
export function statements(sql) {
  const text = stripSqlComments(sql);
  const result = [];
  let start = 0, i = 0, dollar = null;
  while (i < text.length) {
    if (dollar !== null) { if (text.startsWith(dollar, i)) { i += dollar.length; dollar = null; } else i++; continue; }
    const tag = /^\$[A-Za-z_]*\$/u.exec(text.slice(i, i + 64));
    if (tag) { dollar = tag[0]; i += dollar.length; continue; }
    if (text[i] === "'") { const m = /^'(?:[^']|'')*'/u.exec(text.slice(i)); i += m ? m[0].length : 1; continue; }
    if (text[i] === ";") { const s = text.slice(start, i).trim(); if (s !== "") result.push(s); start = i + 1; }
    i++;
  }
  const tail = text.slice(start).trim();
  if (tail !== "") result.push(tail);
  return result;
}

const ident = "([a-z_][a-z0-9_]*\\.[a-z_][a-z0-9_]*|[a-z_][a-z0-9_]*)";
const norm = name => (name.includes(".") ? name : "vie." + name).toLowerCase();

/**
 * What a migration does, from its SQL alone. "immediate" deletions run when the migration is applied
 * (top-level DELETE/TRUNCATE, or inside a DO block); "deferred" deletions sit in a function body and run
 * when something calls the function.
 */
export function analyseMigrationSql(sql) {
  const created = new Set(), removed = [], replaced = [], createdTriggers = [], deletes = [], cron = [], declarations = [];
  const alterDestructive = [];
  for (const stmt of statements(sql)) {
    const s = stmt.replace(/\s+/gu, " ");
    const lower = s.toLowerCase();
    let m;
    if ((m = new RegExp(`^create (?:unlogged )?table (?:if not exists )?${ident}`, "iu").exec(s))) created.add("table " + norm(m[1]));
    if ((m = new RegExp(`^create (?:or replace )?(?:materialized )?view ${ident}`, "iu").exec(s))) {
      (/^create or replace/iu.test(s) ? replaced : []).push("view " + norm(m[1]));
      created.add("view " + norm(m[1]));
    }
    if ((m = new RegExp(`^create (?:or replace )?function ${ident}`, "iu").exec(s))) {
      if (/^create or replace/iu.test(s)) replaced.push("function " + norm(m[1]));
      created.add("function " + norm(m[1]));
    }
    if ((m = new RegExp(`^create (?:unique )?index (?:concurrently )?(?:if not exists )?([a-z_][a-z0-9_]*) on (?:only )?${ident}`, "iu").exec(s))) created.add("index " + norm(m[1]));
    if ((m = new RegExp(`^create (?:constraint )?trigger ([a-z_][a-z0-9_]*) .*? on ${ident}`, "iu").exec(s))) createdTriggers.push({ name: m[1].toLowerCase(), table: norm(m[2]) });
    if ((m = new RegExp(`^drop trigger (?:if exists )?([a-z_][a-z0-9_]*) on ${ident}`, "iu").exec(s))) removed.push({ kind: "trigger", name: m[1].toLowerCase(), table: norm(m[2]) });
    if ((m = new RegExp(`^drop (table|view|materialized view|function|index|type|schema|sequence) (?:if exists )?${ident}`, "iu").exec(s))) {
      removed.push({ kind: m[1].toLowerCase().replace("materialized ", ""), name: norm(m[2]) });
    }
    if ((m = new RegExp(`^alter table (?:if exists )?(?:only )?${ident} (.*)$`, "iu").exec(s))) {
      for (const part of m[2].split(/,(?![^()]*\))/u)) {
        const p = part.trim().toLowerCase();
        if (/^(drop column|rename|alter column [a-z0-9_]+ (type|set data type))/u.test(p)) alterDestructive.push(norm(m[1]) + ": " + p.slice(0, 80));
      }
    }
    // Deletions. A DO block runs at apply time; a CREATE FUNCTION body runs when called.
    const isFunction = /^create (or replace )?function/iu.test(s);
    const isDo = /^do\b/iu.test(s);
    const fnName = isFunction ? norm(new RegExp(`function ${ident}`, "iu").exec(s)[1]) : null;
    const delRe = new RegExp(`\\b(delete from|truncate(?: table)?) (?:only )?${ident}`, "giu");
    for (const d of s.matchAll(delRe)) {
      const table = norm(d[2]);
      if (table.startsWith("pg_temp.")) continue;
      deletes.push({ table, op: d[1].toLowerCase().startsWith("truncate") ? "truncate" : "delete", when: isFunction ? "deferred" : "immediate", in: fnName ?? (isDo ? "do_block" : "top_level"),
        gatedBy: isFunction ? [...s.matchAll(/retention_policy_enabled\('([a-z0-9_]+)'\)/giu)].map(g => g[1]) : [] });
    }
    if (/cron\.schedule\s*\(/iu.test(s)) for (const c of s.matchAll(/cron\.schedule\s*\(\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*(\$[a-z_]*\$)([\s\S]*?)\3/giu)) cron.push({ job: c[1], schedule: c[2], command: c[4].trim() });
    if ((m = /insert into vie\.schema_migration_compatibility\s*\(\s*version\s*,\s*previous_release_compatible\s*\)\s*values\s*\(\s*'([^']+)'\s*,\s*(true|false)\s*\)/iu.exec(lower))) declarations.push({ version: m[1], compatible: m[2] === "true" });
  }
  // A trigger dropped and re-created on the same table in the same migration is a replacement.
  const trulyRemoved = removed.filter(r => r.kind !== "trigger" || !createdTriggers.some(t => t.table === r.table));
  const replacedTriggers = removed.filter(r => r.kind === "trigger" && createdTriggers.some(t => t.table === r.table));
  return {
    created: [...created].sort(),
    removed: trulyRemoved.map(r => r.kind === "trigger" ? `trigger ${r.table}.${r.name}` : `${r.kind} ${r.name}`),
    replaced: [...new Set([...replaced, ...replacedTriggers.map(r => `trigger ${r.table}.${r.name}`)])].sort(),
    deletes, cron, declarations, alterDestructive
  };
}

// ---------------------------------------------------------------- code references

/** Database objects a source tree names (schema-qualified vie./vie_app. identifiers). */
export function extractDbReferences(text) {
  const refs = new Set();
  for (const m of text.matchAll(/\b(vie|vie_app)\.([a-z_][a-z0-9_]*)\b/gu)) refs.add(`${m[1]}.${m[2]}`);
  return refs;
}

export function scanTree(root, dirs = ["apps", "packages"]) {
  const refs = new Set();
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
      const p = path.join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(ts|mts|js|mjs)$/u.test(name) && !/\.test\./u.test(name)) for (const r of extractDbReferences(readFileSync(p, "utf8"))) refs.add(r);
    }
  };
  for (const d of dirs) if (existsSync(path.join(root, d))) walk(path.join(root, d));
  return [...refs].sort();
}

// ---------------------------------------------------------------- manifest checks

function finding(severity, code, subject, detail) { return { severity, code, subject, detail }; }
/** "view vie_app.v" -> "vie_app.v"; "trigger vie.t.trg" -> "vie.t" (the table the application uses). */
const objectName = o => { const [kind, name] = o.split(" "); return kind === "trigger" ? name.split(".").slice(0, 2).join(".") : name; };

/**
 * Check each manifest entry against its migration's SQL and the two applications' references.
 * migrations: [{ version, sql }] in order (all shipped migrations); manifest: release/migration-compatibility.json;
 * production: { references: [...], ledgerRule: {...} }; candidateRefs: [...].
 */
export function checkManifest({ migrations, manifest, production, candidateRefs, declarationsFrom = "052" }) {
  const out = [];
  const entries = new Map(manifest.migrations.map(e => [e.version, e]));
  const after = migrations.filter(m => m.version > manifest.baseline);
  const prodRefs = new Set(production.references);
  const candRefs = new Set(candidateRefs);
  const createdBefore = new Set();
  for (const m of migrations.filter(x => x.version <= manifest.baseline)) for (const o of analyseMigrationSql(m.sql).created) createdBefore.add(o);
  for (const v of entries.keys()) if (!after.some(m => m.version === v)) out.push(finding("error", "manifest_unknown_migration", v, "manifest entry without a migration file"));
  for (const m of after) {
    const e = entries.get(m.version);
    if (e === undefined) { out.push(finding("error", "manifest_missing_entry", m.version, "every migration after the baseline needs a compatibility entry")); continue; }
    const a = analyseMigrationSql(m.sql);
    const bad = (cond, code, detail) => { if (cond) out.push(finding("error", code, m.version, detail)); };
    bad(!CLASSES.includes(e.class), "manifest_bad_class", String(e.class));
    bad(!OLD_APP.includes(e.oldApp), "manifest_bad_old_app", String(e.oldApp));
    bad(!REVERSIBILITY.includes(e.reversibility), "manifest_bad_reversibility", String(e.reversibility));
    bad(typeof e.candidateRequires !== "boolean", "manifest_bad_candidate_requires", "candidateRequires must be true or false");
    for (const f of ["oldAppDetail", "candidateDetail", "locks"]) bad(typeof e[f] !== "string" || e[f].length < 10, "manifest_missing_detail", f);

    // Removals must be declared, and removing anything that existed before this release is a contract step.
    const declaredRemoved = new Set(e.removesObjects ?? []);
    for (const r of a.removed) bad(!declaredRemoved.has(r), "undeclared_removal", `${r} is dropped by the SQL but not listed in removesObjects`);
    for (const r of declaredRemoved) bad(!a.removed.includes(r), "declared_removal_not_in_sql", r);
    const preexistingRemoved = a.removed.filter(r => !a.created.includes(r));
    bad(preexistingRemoved.length > 0 && e.class !== "contract", "removal_requires_contract", preexistingRemoved.join(", ") + ` removed; class is ${e.class}`);
    for (const r of a.removed) {
      const obj = objectName(r);
      bad(prodRefs.has(obj) && e.oldApp === "compatible", "removal_breaks_old_app", `${r} is used by the production application (${obj})`);
    }
    for (const r of a.removed.filter(x => x.startsWith("trigger "))) {
      bad(e.oldApp === "compatible" && prodRefs.has(objectName(r)), "trigger_removal_unreviewed", `${r}: the production application uses ${objectName(r)}; classify oldApp degraded or incompatible with a reason`);
    }
    for (const d of a.alterDestructive) bad(e.class !== "contract", "destructive_alter_requires_contract", d);
    const declaredReplaced = new Set(e.replacesObjects ?? []);
    for (const r of a.replaced) {
      const existed = createdBefore.has(r) || migrations.some(x => x.version > manifest.baseline && x.version < m.version && analyseMigrationSql(x.sql).created.includes(r));
      bad(existed && !declaredReplaced.has(r), "undeclared_replacement", `${r} replaces an existing definition; list it in replacesObjects`);
    }

    // Deletions: at apply time they are always destructive; deferred ones need a gate unless they only
    // touch tables this migration creates (its own bookkeeping).
    const immediate = a.deletes.filter(d => d.when === "immediate");
    bad(immediate.length > 0 && !(e.destructive && e.requiresBackup && e.class !== "expand"), "immediate_deletion", immediate.map(d => d.table).join(", ") + " deleted when the migration is applied");
    const foreign = a.deletes.filter(d => d.when === "deferred" && !a.created.includes("table " + d.table));
    if (foreign.length > 0) {
      bad(e.destructive !== true, "deferred_deletion_undeclared", foreign.map(d => `${d.in} deletes ${d.table}`).join("; "));
      bad(e.destructive === true && !DELETION_GATES.includes(e.deletionGate), "deletion_without_gate", "destructive entries name a deletionGate");
      if (e.deletionGate === "owner_retention_policy") {
        const ungatedNew = foreign.filter(d => d.gatedBy.length === 0 && !preexistingDeletion(migrations, manifest.baseline, d));
        bad(ungatedNew.length > 0, "retention_not_gated", ungatedNew.map(d => `${d.in} deletes ${d.table} without vie.retention_policy_enabled(...)`).join("; "));
      }
      if (e.deletionGate === "owner_run_function") {
        const scheduled = a.cron.filter(c => foreign.some(d => c.command.includes(d.in.replace(/^vie\./u, ""))));
        bad(scheduled.length > 0, "owner_run_function_scheduled", scheduled.map(c => c.job).join(", ") + " schedules a deleting function");
      }
    }
    bad(a.cron.length > 0 && e.class !== "operational", "scheduled_job_requires_operational", a.cron.map(c => c.job).join(", "));
    bad(e.reversibility === "irreversible_data" && e.requiresBackup !== true, "irreversible_without_backup", "irreversible entries require a verified backup before they are applied");
    bad(e.oldApp !== "compatible" && (e.maintenanceWindow == null || e.maintenanceWindow.length < 10), "incompatible_without_window", "say when and how long the old application runs degraded");

    bad(e.resolvedBy !== undefined && (e.oldApp === "compatible" || e.resolvedBy !== "resolvedReader"), "resolved_by_invalid", "resolvedBy names the application property that removes a degradation (resolvedReader)");

    // Candidate dependency claims against the candidate's code.
    const createdHere = a.created.map(objectName).filter(o => candRefs.has(o));
    if (createdHere.length > 0 && e.candidateRequires === false && !/fall(s)? ?back|not provisioned|null when absent|42P01|reporting only|operator|hardening|not read/iu.test(e.candidateDetail)) {
      out.push(finding("error", "candidate_dependency_unexplained", m.version, `the candidate references ${createdHere.join(", ")} created here; set candidateRequires or say how it falls back`));
    }

    // From the declarations cut-over on, the SQL itself must declare what the manifest claims, so the
    // running release's schema gate and this validator agree.
    if (m.version.slice(0, 3) >= declarationsFrom) {
      const d = a.declarations.find(x => x.version === m.version);
      bad(d === undefined, "missing_compatibility_declaration", "migrations from " + declarationsFrom + " insert their row into vie.schema_migration_compatibility");
      if (d !== undefined) bad(d.compatible !== (e.oldApp === "compatible" && e.class === "expand"), "declaration_contradicts_manifest", `SQL declares ${d.compatible}; manifest says ${e.class}/${e.oldApp}`);
    } else {
      bad(a.declarations.length > 0, "early_compatibility_declaration", "versions before " + declarationsFrom + " are covered by this release's image and must not declare");
    }
  }
  return out;
}

function preexistingDeletion(migrations, baseline, d) {
  // The function already deleted from this table in an earlier migration (behaviour the production
  // release has today): not newly enabled by this release.
  return migrations.some(x => x.version <= baseline && analyseMigrationSql(x.sql).deletes.some(o => o.when === "deferred" && o.table === d.table && o.in === d.in));
}

// ---------------------------------------------------------------- plan evaluation

/**
 * Walk the planned release steps in order and report hazards. Errors can never be acknowledged; a
 * warning passes only when plan.acknowledgements names it (code:stepId) with a reason.
 *
 * Render deploys main automatically, so a `merge` step is also a deploy (unless it changes only ignored paths).
 * The plan's `applications` say what each merged tree needs: the last migration it ships, whether its schema gate
 * refuses pending ones, and whether it reads 5m bars after 046. While the service is suspended a merge may or may
 * not have been deployed, so every application that could be live is checked. `verify_live` settles which one is (the
 * service itself reports its commit), and a migration that degrades any application still possible is an error.
 */
export function evaluatePlan({ plan, manifest, migrations, production, fileExists = p => existsSync(path.join(ROOT, p)) }) {
  const out = [];
  const err = (code, subject, detail) => out.push(finding("error", code, subject, detail));
  const warn = (code, subject, detail) => out.push(finding("warning", code, subject, detail));
  const entries = new Map(manifest.migrations.map(e => [e.version, e]));
  const shipped = migrations.map(m => m.version);
  const latest = shipped.at(-1);
  const apps = plan.applications ?? {};
  let applied = plan.productionLedger;
  let recorded = plan.productionLedger;   // the level the deploy guard on main compares with
  let onMain = "production";              // application at main's tip: the database workflow runs from it
  let live = new Set(["production"]);     // applications that may be serving
  let verified = false;
  let backupVerified = false;
  let ledgerReconciled = plan.ledgerDrift !== true;
  const provided = new Set();
  const windows = [];
  const seen = new Set();
  // Effect of an applied migration on one application.
  const effect = (name, v) => {
    const e = entries.get(v);
    if (e === undefined || v <= manifest.baseline) return "compatible";
    if (e.oldApp !== "compatible" && e.resolvedBy && apps[name]?.[e.resolvedBy] === true) return "compatible";
    return e.oldApp;
  };
  if (!shipped.includes(plan.productionLedger)) err("plan_unknown_ledger", plan.productionLedger, "productionLedger is not a shipped migration");
  if (plan.autoDeploy !== "checksPass") err("auto_deploy_must_stay_on", "plan", `autoDeploy is ${plan.autoDeploy ?? "not declared"}; Render auto-deploy stays on (owner decision), so the plan must be safe with checksPass`);
  for (const k of ["production", "candidate"]) if (apps[k] === undefined) err("plan_unknown_application", k, "describe it under applications");
  for (const [k, a] of Object.entries(apps)) if (!shipped.includes(a.shipsThrough)) err("plan_unknown_migration", k, `shipsThrough ${a.shipsThrough}`);
  if (apps.candidate && apps.candidate.shipsThrough !== latest) err("plan_application_mismatch", "candidate", `ships through ${latest}`);
  // An owner operation calls a function that a migration creates: it cannot run before that migration is applied.
  const createdBy = fn => migrations.find(m => new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+${fn.replace(".", "\\.")}\\s*\\(`, "iu").test(stripSqlComments(m.sql)))?.version ?? null;
  for (const [index, step] of plan.steps.entries()) {
    if (seen.has(step.id)) err("plan_duplicate_step", step.id, "step ids are unique");
    seen.add(step.id);
    if (step.kind === "deploy") { err("manual_deploy_step", step.id, "deploying a specific commit from the dashboard switches Render auto-deploy off; the merge is the deploy"); continue; }
    if (!STEP_KINDS.includes(step.kind)) { err("plan_bad_step_kind", step.id, String(step.kind)); continue; }
    if (DESTRUCTIVE_STEPS.has(step.kind) || ["merge", "backup", "migrate", "ledger_reconcile"].includes(step.kind)) {
      if (typeof step.approvalGate !== "string" || step.approvalGate.length < 2) err("step_without_approval_gate", step.id, "every production-changing step names its own owner approval gate");
    }
    if (step.kind === "merge") {
      const app = apps[step.application];
      if (app === undefined) { err("plan_unknown_application", step.id, String(step.application)); continue; }
      if (typeof step.deploys !== "boolean") err("merge_without_deploy_effect", step.id, "say whether the merge changes a path that deploys");
      if (step.application !== onMain && step.deploys !== true) err("merge_deploy_effect_wrong", step.id, "a merge that changes the application on main always deploys");
      // The state main is in after this merge must work on the database as it is now.
      if (app.shipsThrough < applied) err("merge_drops_applied_migrations", step.id, `main would ship through ${app.shipsThrough} while production is at ${applied}`);
      if (step.deploys === true) {
        const missing = shipped.filter(v => v > applied && v <= app.shipsThrough);
        if (app.schemaGate === true && missing.length > 0) err("merge_deploys_before_migration", step.id, `the merge auto-deploys an application whose schema gate refuses readiness until ${missing.length} more migration(s) are applied (${missing[0]}…${missing.at(-1)})`);
        if (app.schemaGate === true && !ledgerReconciled) err("merge_deploys_with_ledger_drift", step.id, "the schema gate refuses checksum drift; reconcile (C1) first");
        if (app.schemaGate === true && missing.length === 0 && recorded !== applied) err("merge_without_recorded_level", step.id, `the deploy guard on main still reads ${recorded}; record ${applied} with its evidence first`);
        const bad = shipped.filter(v => v <= applied && effect(step.application, v) !== "compatible");
        if (bad.length > 0) err("merge_deploys_after_incompatible_migration", step.id, `${step.application} does not work fully on ${bad.join(", ")}`);
        // Rollback under auto-deploy is a revert on main: its result must also be deployable.
        const back = apps[step.rollback?.to];
        if (step.rollback?.method !== "revert_merge") err("merge_without_revert_rollback", step.id, "roll back by reverting the merge on main: a dashboard rollback switches auto-deploy off");
        if (back === undefined) err("merge_without_rollback_target", step.id, "name the application the revert returns main to");
        else {
          if (back.shipsThrough < applied) err("rollback_drops_applied_migrations", step.id, `${step.rollback.to} ships through ${back.shipsThrough}; production is at ${applied}`);
          const degraded = shipped.filter(v => v <= applied && effect(step.rollback.to, v) !== "compatible");
          if (degraded.length > 0) warn("app_rollback_degraded", step.id, `reverting to ${step.rollback.to} runs it against ${degraded.join(", ")}`);
        }
        live = plan.serviceSuspended === true ? new Set([...live, step.application]) : new Set([step.application]);
        verified = false;
      }
      onMain = step.application;
      for (const x of step.provides ?? []) provided.add(x);
    }
    if (step.kind === "backup") {
      if (!provided.has("one_off_backup")) err("backup_workflow_not_on_main", step.id, "the one-off backup runs from main only; merge it first");
      if (step.coverage !== "complete" || step.encrypted !== true || step.restoreVerified !== true) err("backup_not_verifiable", step.id, "a release backup must be complete, encrypted and restore-verified");
      else backupVerified = true;
    }
    if (step.kind === "ledger_reconcile") {
      if (!backupVerified) err("reconcile_before_backup", step.id, "C1 rewrites ledger rows; take and verify the backup first");
      ledgerReconciled = true;
    }
    if (step.kind === "migrate") {
      const target = step.through;
      if (!shipped.includes(target)) { err("plan_unknown_migration", step.id, String(target)); continue; }
      if (target <= applied) { err("plan_migration_order", step.id, `${target} is not after ${applied}`); continue; }
      if ((apps[onMain]?.shipsThrough ?? "") < target) err("migration_files_not_on_main", step.id, `the database workflow runs from main, which ships through ${apps[onMain]?.shipsThrough}`);
      if (!backupVerified) err("migrate_before_backup", step.id, "no migration runs before a verified backup");
      if (!ledgerReconciled) err("migrate_with_ledger_drift", step.id, "the database workflow refuses checksum drift; reconcile (C1) first");
      if (step.rollback === undefined || String(step.rollback).length < 10) err("missing_rollback_plan", step.id, "each migration step states its rollback");
      const batch = shipped.filter(v => v > applied && v <= target);
      for (const v of batch) {
        const e = entries.get(v);
        if (e === undefined) { err("plan_unclassified_migration", step.id, v); continue; }
        if ((e.requiresBackup || e.reversibility === "irreversible_data" || e.destructive) && !backupVerified) err("missing_backup_before_irreversible", step.id, `${v} (${e.reversibility}) needs a verified backup earlier in the plan`);
        for (const name of live) {
          const x = effect(name, v);
          if (x === "compatible") continue;
          // Degrading the application at main's tip is never acceptable: a compatible release must be merged first.
          if (name === onMain || x === "incompatible") { if (step.applicationStopped !== true) err("migration_breaks_serving_application", step.id, `${v} leaves the serving application (${name}) ${x}`); }
          else err("migration_before_live_verified", step.id, `${v}: ${name} may still be the live image; see the compatible release running (verify_live) first. ${e.oldAppDetail}`);
        }
        if (e.maintenanceWindow) windows.push({ step: step.id, version: v, window: e.maintenanceWindow, locks: e.locks });
      }
      applied = target;
    }
    if (step.kind === "record_ledger") {
      if (step.level !== applied) err("recorded_level_not_applied", step.id, `records ${step.level}; production would be at ${applied}`);
      if (typeof step.evidence !== "string" || step.evidence.length < 10) err("recorded_level_without_evidence", step.id, "cite the migrate run");
      recorded = step.level;
    }
    if (STEP_FUNCTIONS[step.kind]) {
      const fn = STEP_FUNCTIONS[step.kind];
      const by = createdBy(fn);
      if (by === null) err("step_function_missing", step.id, `no shipped migration creates ${fn}`);
      else if (applied < by) err("step_before_its_migration", step.id, `${step.kind} calls ${fn}, which ${by} creates; the plan has applied only through ${applied}`);
    }
    if (step.kind === "vacuum" && step.mode === "full") {
      const later = plan.steps.slice(index + 1).find(s => s.kind === "retire_mirror");
      if (later) err("vacuum_before_retirement", step.id, `${later.id} deletes rows afterwards: this ACCESS EXCLUSIVE window would reclaim nothing it is meant to; schedule it after ${later.id}`);
    }
    if (step.kind === "verify_live") {
      if (step.application !== onMain) err("verify_live_wrong_application", step.id, `main has ${onMain}, not ${step.application}`);
      else live = new Set([step.application]);
    }
    if (step.kind === "verify") {
      if (onMain !== "candidate") err("verify_before_deploy", step.id, "the release health verification can only follow the merge that deploys the candidate");
      else { verified = true; live = new Set(["candidate"]); }
    }
    if (DESTRUCTIVE_STEPS.has(step.kind)) {
      if (!backupVerified) err("destructive_without_backup", step.id, `${step.kind} deletes or rewrites data; a verified backup must come first`);
      if (!verified) err("destructive_before_health_verified", step.id, "delete or rewrite data only after the live release is verified: until then a rollback or an older image may still need the rows");
      if (step.kind === "vacuum" && step.mode === "full") {
        // VACUUM FULL rewrites the table under ACCESS EXCLUSIVE: readers and writers of that table block for its
        // duration. Allowed only as an owner maintenance window, acknowledged as such.
        if (typeof step.window !== "string" || step.window.length < 10) err("vacuum_full_without_window", step.id, "VACUUM FULL needs a declared maintenance window");
        else warn("vacuum_full_blocks_table", step.id, `ACCESS EXCLUSIVE on ${step.table ?? "the table"} for the rewrite: ${step.window}`);
      }
      if (step.kind === "enable_retention" && (typeof step.decision !== "string" || step.decision.length < 2)) err("retention_without_decision", step.id, "enabling retention needs the owner's recorded retention decision");
      windows.push({ step: step.id, version: null, window: step.window ?? "owner-scheduled", locks: step.kind === "vacuum" ? (step.mode === "full" ? "ACCESS EXCLUSIVE (VACUUM FULL rewrite)" : "SHARE UPDATE EXCLUSIVE (plain VACUUM)") : "row deletes" });
    }
  }
  if (applied !== latest) err("plan_incomplete", "plan", `the plan ends at ${applied}; the candidate ships ${latest}`);
  if (onMain !== "candidate") err("plan_without_deploy", "plan", "the plan never merges (and so never deploys) the candidate");
  const irreversible = plan.steps.some(s => DESTRUCTIVE_STEPS.has(s.kind)) || manifest.migrations.some(e => e.reversibility === "irreversible_data");
  for (const [k, p] of Object.entries(plan.evidence ?? {})) if (!fileExists(p)) err("evidence_missing", k, p + " does not exist");
  if (irreversible) for (const k of ["backupRestoreRehearsal", "rollbackRehearsal"]) if (!plan.evidence?.[k]) err("recovery_evidence_missing", k, "irreversible steps need recorded recovery evidence");
  // Acknowledgements downgrade named warnings only.
  const acks = new Map((plan.acknowledgements ?? []).map(a => [a.finding, a]));
  for (const f of out) {
    const key = `${f.code}:${f.subject}`;
    if (f.severity === "warning" && acks.has(key) && String(acks.get(key).reason ?? "").length >= 20) { f.severity = "acknowledged"; f.reason = acks.get(key).reason; acks.delete(key); }
  }
  for (const key of acks.keys()) err("stale_acknowledgement", key, "acknowledges a finding that does not occur (or an error, which cannot be acknowledged)");
  return { findings: out, windows };
}

/** The plan's statements about the candidate and the recorded level must match this tree (deploy-guard.mjs). */
export function checkPlanAgainstTree({ plan, tree, ledger, manifest }) {
  const out = [];
  const c = plan.applications?.candidate ?? {};
  for (const [k, v] of [["shipsThrough", tree.shipped.at(-1)], ["schemaGate", tree.schemaGate], ["resolvedReader", tree.resolvedReader]]) {
    if (c[k] !== v) out.push(finding("error", "plan_application_mismatch", "candidate", `${k} is ${v} in this tree; the plan says ${c[k]}`));
  }
  if (tree.render.trigger !== plan.autoDeploy) out.push(finding("error", "plan_application_mismatch", "autoDeploy", `render.yaml says ${tree.render.trigger}`));
  if (ledger.latest < plan.productionLedger) out.push(finding("error", "plan_unknown_ledger", "production-ledger", `${ledger.latest} is recorded; the plan starts at ${plan.productionLedger}`));
  if (plan.productionLedger !== manifest.baseline) out.push(finding("error", "plan_unknown_ledger", "baseline", "the manifest baseline and the plan's starting level differ"));
  return out;
}

// ---------------------------------------------------------------- driver

export function loadMigrations(root = ROOT) {
  const dir = path.join(root, "db/migrations");
  return readdirSync(dir).filter(f => f.endsWith(".up.sql")).sort().map(f => ({ version: f.replace(/\.up\.sql$/u, ""), sql: readFileSync(path.join(dir, f), "utf8") }));
}

export function runValidator({ root = ROOT, plan, manifest, production, candidateRefs, migrations } = {}) {
  migrations ??= loadMigrations(root);
  manifest ??= JSON.parse(readFileSync(path.join(root, "release/migration-compatibility.json"), "utf8"));
  plan ??= JSON.parse(readFileSync(path.join(root, "release/release-plan.json"), "utf8"));
  production ??= JSON.parse(readFileSync(path.join(root, "release/production-app-requirements.json"), "utf8"));
  candidateRefs ??= scanTree(root);
  const manifestFindings = checkManifest({ migrations, manifest, production, candidateRefs });
  const { findings, windows } = evaluatePlan({ plan, manifest, migrations, production, fileExists: p => existsSync(path.join(root, p)) });
  const treeFindings = checkPlanAgainstTree({ plan, manifest, tree: describeTree(root), ledger: JSON.parse(readFileSync(path.join(root, LEDGER_FILE), "utf8")) });
  const all = [...manifestFindings, ...treeFindings, ...findings];
  const blocking = all.filter(f => f.severity === "error" || f.severity === "warning");
  const digest = createHash("sha256").update(JSON.stringify({ manifest, plan, production, migrations: migrations.map(m => [m.version, createHash("sha256").update(m.sql).digest("hex")]) })).digest("hex");
  return { ok: blocking.length === 0, findings: all, windows, inputsSha256: digest };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const w = args.indexOf("--write-requirements");
  if (w >= 0) {
    const tree = path.resolve(args[w + 1]);
    const current = JSON.parse(readFileSync(path.join(ROOT, "release/production-app-requirements.json"), "utf8"));
    const next = { ...current, references: scanTree(tree) };
    writeFileSync(path.join(ROOT, "release/production-app-requirements.json"), JSON.stringify(next, null, 2) + "\n");
    console.log(`wrote ${next.references.length} references`);
    process.exit(0);
  }
  const report = runValidator();
  if (args.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else {
    for (const f of report.findings) console.log(`${f.severity.padEnd(12)} ${f.code} [${f.subject}] ${f.detail}${f.reason ? " — acknowledged: " + f.reason : ""}`);
    for (const x of report.windows) console.log(`window       ${x.step}${x.version ? " " + x.version : ""}: ${x.window} (${x.locks})`);
    console.log(report.ok ? `release compatibility: OK (inputs ${report.inputsSha256.slice(0, 12)})` : "release compatibility: BLOCKED");
  }
  process.exit(report.ok ? 0 : 1);
}
