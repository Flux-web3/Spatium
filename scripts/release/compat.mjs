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
// (3) the planned release sequence (release/release-plan.json) and (4) each migration's SQL, against the
// classification in release/migration-compatibility.json, and reports deploy-before-migration and
// migration-before-deploy hazards, unsafe coexistence, irreversible steps without backup or recovery
// evidence, and the maintenance windows the plan needs. Exit 1 on any error or unacknowledged warning.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const CLASSES = ["expand", "migrate", "contract", "operational"];
export const OLD_APP = ["compatible", "degraded", "incompatible"];
export const REVERSIBILITY = ["lossless", "schema_only", "irreversible_data"];
export const DELETION_GATES = ["owner_retention_policy", "owner_run_function"];
// Owner operations and the function each one calls (created by a release migration).
export const STEP_FUNCTIONS = { enable_retention: "vie.set_retention_policy", retire_mirror: "vie.retire_redundant_mirror_candles" };
export const STEP_KINDS = ["backup", "ledger_reconcile", "migrate", "deploy", "enable_retention", "retire_mirror", "vacuum", "verify"];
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
 */
export function evaluatePlan({ plan, manifest, migrations, production, fileExists = p => existsSync(path.join(ROOT, p)) }) {
  const out = [];
  const entries = new Map(manifest.migrations.map(e => [e.version, e]));
  const shipped = migrations.map(m => m.version);
  const latest = shipped.at(-1);
  let applied = plan.productionLedger;
  const appliedSet = () => shipped.filter(v => v <= applied);
  let serving = "production";       // which application version is serving traffic
  let backupVerified = false;
  let ledgerReconciled = plan.ledgerDrift !== true;
  const windows = [];
  const seen = new Set();
  if (!shipped.includes(plan.productionLedger)) out.push(finding("error", "plan_unknown_ledger", plan.productionLedger, "productionLedger is not a shipped migration"));
  // An owner operation calls a function that a migration creates: it cannot run before that migration is applied.
  const createdBy = fn => migrations.find(m => new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+${fn.replace(".", "\\.")}\\s*\\(`, "iu").test(stripSqlComments(m.sql)))?.version ?? null;
  for (const [index, step] of plan.steps.entries()) {
    if (seen.has(step.id)) out.push(finding("error", "plan_duplicate_step", step.id, "step ids are unique"));
    seen.add(step.id);
    if (!STEP_KINDS.includes(step.kind)) { out.push(finding("error", "plan_bad_step_kind", step.id, String(step.kind))); continue; }
    if (DESTRUCTIVE_STEPS.has(step.kind) || step.kind === "migrate" || step.kind === "deploy" || step.kind === "ledger_reconcile") {
      if (typeof step.approvalGate !== "string" || step.approvalGate.length < 2) out.push(finding("error", "step_without_approval_gate", step.id, "every production-changing step names its own owner approval gate"));
    }
    if (step.kind === "backup") {
      if (step.coverage !== "complete" || step.encrypted !== true || step.restoreVerified !== true) out.push(finding("error", "backup_not_verifiable", step.id, "a release backup must be complete, encrypted and restore-verified"));
      else backupVerified = true;
    }
    if (step.kind === "ledger_reconcile") {
      if (!backupVerified) out.push(finding("error", "reconcile_before_backup", step.id, "C1 rewrites ledger rows; take and verify the backup first"));
      ledgerReconciled = true;
    }
    if (step.kind === "migrate") {
      const target = step.through;
      if (!shipped.includes(target)) { out.push(finding("error", "plan_unknown_migration", step.id, String(target))); continue; }
      if (target <= applied) { out.push(finding("error", "plan_migration_order", step.id, `${target} is not after ${applied}`)); continue; }
      if (!ledgerReconciled) out.push(finding("error", "migrate_with_ledger_drift", step.id, "the database workflow refuses checksum drift; reconcile (C1) first"));
      const batch = shipped.filter(v => v > applied && v <= target);
      for (const v of batch) {
        const e = entries.get(v);
        if (e === undefined) { out.push(finding("error", "plan_unclassified_migration", step.id, v)); continue; }
        if ((e.requiresBackup || e.reversibility === "irreversible_data" || e.destructive) && !backupVerified) out.push(finding("error", "missing_backup_before_irreversible", step.id, `${v} (${e.reversibility}) needs a verified backup earlier in the plan`));
        if (serving === "production") {
          if (e.oldApp === "incompatible" && step.applicationStopped !== true) out.push(finding("error", "migration_before_deploy_incompatible", step.id, `${v} breaks the serving production application`));
          if (e.oldApp === "degraded") out.push(finding("warning", "migration_before_deploy_degraded", step.id, `${v}: ${e.oldAppDetail}`));
        }
        if (e.maintenanceWindow) windows.push({ step: step.id, version: v, window: e.maintenanceWindow, locks: e.locks });
        if (step.rollback === undefined || String(step.rollback).length < 10) out.push(finding("error", "missing_rollback_plan", step.id, "each migration step states its rollback"));
      }
      if (serving === "production" && production.ledgerRule?.toleratesUnknownApplied === false && batch.length > 0) {
        out.push(finding("warning", "old_tooling_refuses_new_migrations", step.id, production.ledgerRule.detail));
      }
      applied = target;
    }
    if (step.kind === "deploy") {
      const missing = shipped.filter(v => v > applied);
      if (missing.length > 0) out.push(finding("error", "deploy_before_migration", step.id, `the candidate's schema gate refuses readiness until ${missing.length} more migration(s) are applied (${missing[0]}…${missing.at(-1)}); deploying now is an outage`));
      if (step.commit !== "HEAD" && (step.commit === undefined || !/^[0-9a-f]{40}$/u.test(step.commit))) out.push(finding("error", "deploy_without_commit", step.id, "name the candidate commit (40 hex) or HEAD: the tree being validated; the release record pins the exact SHA"));
      if (step.rollbackTo === undefined || !/^[0-9a-f]{40}$/u.test(step.rollbackTo)) out.push(finding("error", "deploy_without_rollback_target", step.id, "name the commit to roll back to"));
      else {
        // Rolling back the application is only safe if every applied migration keeps the old app working.
        const unsafe = appliedSet().filter(v => v > manifest.baseline && entries.get(v)?.oldApp !== "compatible");
        if (unsafe.length > 0) out.push(finding("warning", "app_rollback_degraded", step.id, `rolling back to ${step.rollbackTo.slice(0, 7)} runs it against ${unsafe.join(", ")} (${unsafe.map(v => entries.get(v)?.oldApp).join(", ")})`));
      }
      serving = "candidate";
    }
    if (STEP_FUNCTIONS[step.kind]) {
      const fn = STEP_FUNCTIONS[step.kind];
      const by = createdBy(fn);
      if (by === null) out.push(finding("error", "step_function_missing", step.id, `no shipped migration creates ${fn}`));
      else if (applied < by) out.push(finding("error", "step_before_its_migration", step.id, `${step.kind} calls ${fn}, which ${by} creates; the plan has applied only through ${applied}`));
    }
    if (step.kind === "vacuum" && step.mode === "full") {
      const later = plan.steps.slice(index + 1).find(s => s.kind === "retire_mirror");
      if (later) out.push(finding("error", "vacuum_before_retirement", step.id, `${later.id} deletes rows afterwards: this ACCESS EXCLUSIVE window would reclaim nothing it is meant to; schedule it after ${later.id}`));
    }
    if (step.kind === "verify" && serving !== "candidate") out.push(finding("error", "verify_before_deploy", step.id, "the release health verification can only follow the deploy of the candidate"));
    if (DESTRUCTIVE_STEPS.has(step.kind)) {
      if (!backupVerified) out.push(finding("error", "destructive_without_backup", step.id, `${step.kind} deletes or rewrites data; a verified backup must come first`));
      if (step.kind === "vacuum" && step.mode === "full") {
        // VACUUM FULL rewrites the table under ACCESS EXCLUSIVE: readers and writers of that table block for its
        // duration. Allowed only as an owner maintenance window, acknowledged as such.
        if (typeof step.window !== "string" || step.window.length < 10) out.push(finding("error", "vacuum_full_without_window", step.id, "VACUUM FULL needs a declared maintenance window"));
        else out.push(finding("warning", "vacuum_full_blocks_table", step.id, `ACCESS EXCLUSIVE on ${step.table ?? "the table"} for the rewrite: ${step.window}`));
      }
      if (step.kind === "enable_retention" && (typeof step.decision !== "string" || step.decision.length < 2)) out.push(finding("error", "retention_without_decision", step.id, "enabling retention needs the owner's recorded retention decision"));
      windows.push({ step: step.id, version: null, window: step.window ?? "owner-scheduled", locks: step.kind === "vacuum" ? (step.mode === "full" ? "ACCESS EXCLUSIVE (VACUUM FULL rewrite)" : "SHARE UPDATE EXCLUSIVE (plain VACUUM)") : "row deletes" });
    }
  }
  if (applied !== latest) out.push(finding("error", "plan_incomplete", "plan", `the plan ends at ${applied}; the candidate ships ${latest}`));
  if (serving !== "candidate") out.push(finding("error", "plan_without_deploy", "plan", "the plan never deploys the candidate"));
  const irreversible = plan.steps.some(s => DESTRUCTIVE_STEPS.has(s.kind)) || manifest.migrations.some(e => e.reversibility === "irreversible_data");
  for (const [k, p] of Object.entries(plan.evidence ?? {})) if (!fileExists(p)) out.push(finding("error", "evidence_missing", k, p + " does not exist"));
  if (irreversible) for (const k of ["backupRestoreRehearsal", "rollbackRehearsal"]) if (!plan.evidence?.[k]) out.push(finding("error", "recovery_evidence_missing", k, "irreversible steps need recorded recovery evidence"));
  // Acknowledgements downgrade named warnings only.
  const acks = new Map((plan.acknowledgements ?? []).map(a => [a.finding, a]));
  for (const f of out) {
    const key = `${f.code}:${f.subject}`;
    if (f.severity === "warning" && acks.has(key) && String(acks.get(key).reason ?? "").length >= 20) { f.severity = "acknowledged"; f.reason = acks.get(key).reason; acks.delete(key); }
  }
  for (const key of acks.keys()) out.push(finding("error", "stale_acknowledgement", key, "acknowledges a finding that does not occur (or an error, which cannot be acknowledged)"));
  return { findings: out, windows };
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
  const all = [...manifestFindings, ...findings];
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
