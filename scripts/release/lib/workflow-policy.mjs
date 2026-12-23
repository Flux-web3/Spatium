// What every GitHub Actions workflow of this repository must look like, so that production credentials are reachable
// only from main, only in the spatium-production environment, and only after scripts/release/production-gate.mjs.
// Checked by test/product/production-gate.test.mjs on every pull request. It reads text, not YAML: a workflow written
// in a form it does not recognise is refused, not skipped.
//
// It judges the files of this tree only. A copy of a workflow on another branch is governed by the settings of the
// GitHub environment (docs/release/PRODUCTION-ACCESS.md).
export const ENVIRONMENT = "spatium-production";
export const DATABASE_WORKFLOW = ".github/workflows/spatium-production-database.yml";
/** The path until 23 Dec 2026. Older branches still hold copies of it without the guards, so main must not have it. */
export const RETIRED_DATABASE_WORKFLOW = ".github/workflows/spatium-database.yml";
export const PRODUCTION_WORKFLOWS = [DATABASE_WORKFLOW, ".github/workflows/spatium-full-backup.yml", ".github/workflows/spatium-rights.yml", ".github/workflows/spatium-admin.yml"];

export const PRODUCTION_IF = "github.ref == 'refs/heads/main' && github.run_attempt == 1";
const GATE_RUN = "run: node scripts/release/production-gate.mjs ";
/** The only thing a job outside the environment may do with a secret: say whether it can see one, by name. */
const NAME_ONLY = /\$\{\{ secrets\.([A-Z0-9_]+) != '' && '([A-Z0-9_]+)' \|\| '' \}\}/gu;
const CHANGES_SCHEMA = /admin\.js migrate|(?:run|--) migrate\b|db\/migrations|\bsupabase (?:db|migration)\b|c1\.mjs apply|:login-role|platform\.sql/u;

/** Top-level keys below `on:`, or null when it is not a plain mapping. */
export function triggers(text) {
  const block = /^on:[ \t]*\n((?:[ \t]+.*\n|[ \t]*\n)+)/mu.exec(text);
  return block === null ? null : [...block[1].matchAll(/^ {2}([a-z_]+):/gmu)].map(m => m[1]);
}

/** Job id -> its text, comments removed. */
export function jobs(text) {
  const body = text.replace(/^\s*#.*$/gmu, "").split(/^jobs:[ \t]*\n/mu)[1] ?? "";
  const parts = body.split(/^ {2}([\w-]+):[ \t]*\n/mu);
  return Object.fromEntries(parts.slice(1).flatMap((id, i, all) => (i % 2 === 0 ? [[id, all[i + 1]]] : [])));
}

const secretNames = t => [...new Set([...t.matchAll(/\bsecrets\.([A-Z0-9_]+)/gu)].map(m => m[1]))].sort();
/** The text of each step of a job, in order. */
export const steps = job => (job.split(/^ {4}steps:[ \t]*\n/mu)[1] ?? "").split(/^ {6}- /mu).slice(1);

function gateProblems(job, used) {
  const out = [];
  if (job === undefined) return ["has no gate job"];
  if (/^ {4}(environment|if|continue-on-error|needs):/mu.test(job)) out.push("the gate job must always run, first, and outside the environment");
  if (/continue-on-error/u.test(job)) out.push("the gate job must not continue on error");
  if (!job.includes(GATE_RUN + "entry\n")) out.push("the gate job does not run production-gate.mjs entry");
  const seen = [...job.matchAll(NAME_ONLY)];
  if (seen.some(m => m[1] !== m[2])) out.push("the gate job reports a secret under another name");
  if (/\bsecrets\b/u.test(job.replace(NAME_ONLY, ""))) out.push("the gate job may only test whether a secret is visible to it, never read one");
  const missing = used.filter(n => !seen.some(m => m[1] === n));
  if (missing.length > 0) out.push("the gate job does not check for a repository-level copy of " + missing.join(", "));
  return out;
}

function productionJobProblems(id, job) {
  const out = [], say = p => out.push(`job ${id}: ${p}`);
  if (!new RegExp(`^ {4}environment: ${ENVIRONMENT}$`, "mu").test(job)) say(`does not run in ${ENVIRONMENT}`);
  if (!/^ {4}needs: gate$/mu.test(job)) say("does not wait for the gate job");
  const cond = /^ {4}if: \$\{\{ (.*) \}\}$/mu.exec(job)?.[1] ?? "";
  if (!cond.startsWith(PRODUCTION_IF) || /\|\||always\(|failure\(|cancelled\(/u.test(cond)) say("is not limited to the first attempt of a run on main");
  if (/continue-on-error/u.test(job)) say("must not continue on error");
  if (/\bsecrets\b/u.test(job.split(/^ {4}steps:/mu)[0])) say("gives a secret to every step instead of the steps that need it");
  const list = steps(job), at = list.findIndex(s => s.includes(GATE_RUN + "approved\n"));
  if (at < 0) say("does not run production-gate.mjs approved");
  else {
    if (/^ {8}if:/mu.test(list[at])) say("the approval check must not be conditional");
    if (list.slice(0, at + 1).some(s => /\bsecrets\./u.test(s))) say("uses a secret before the approval check");
  }
  if (list.filter(s => /^ {8}id: approved$/mu.test(s)).length !== 1 || !/^ {8}id: approved$/mu.test(list[at] ?? "")) say("the approval check must be the one step with the id approved");
  // Such a step also runs after the approval check has failed, unless it asks for its result.
  const after = s => { const c = /^(?: {8})?if: (.*)$/mu.exec(s)?.[1] ?? ""; return /\b(?:always|failure|cancelled)\s*\(/iu.test(c) && (!c.includes("&& steps.approved.outcome == 'success' &&") || c.includes("||")); };
  if (list.some(s => /\bsecrets\./u.test(s) && after(s))) say("uses a secret in a step that runs after a failed approval check");
  return out;
}

/** `files`: { path: text } of every workflow. Returns problems, or []. */
export function workflowProblems(files) {
  const out = [];
  if (RETIRED_DATABASE_WORKFLOW in files) out.push(`${RETIRED_DATABASE_WORKFLOW}: retired path; unguarded copies on older branches could be dispatched again`);
  for (const p of PRODUCTION_WORKFLOWS) if (!(p in files)) out.push(`${p}: missing`);
  for (const [path, text] of Object.entries(files)) {
    const say = p => out.push(`${path}: ${p}`);
    const code = text.replace(/^\s*#.*$/gmu, "");
    // GitHub's expressions ignore case and allow secrets['X'], toJSON(secrets) and more: only secrets.NAME is accepted.
    const expressions = [...code.matchAll(/\$\{\{[\s\S]*?\}\}|^\s*(?:- )?if:.*$/gmu)].map(m => m[0]).join("\n");
    if (/\bsecrets\b/iu.test(expressions.replace(/\bsecrets\.[A-Z0-9_]+\b/gu, "")) || /["']?\bsecrets\b["']?\s*:/iu.test(code.replace(/^\s*(?:description:|(?:if|echo|fail|\[) ).*$/gmu, ""))) say("uses the secrets context in a form that cannot be checked");
    const production = /\bsecrets\b/iu.test(expressions) || /["']?\benvironment\b["']?\s*:/u.test(code) || code.includes(ENVIRONMENT);
    if (!PRODUCTION_WORKFLOWS.includes(path)) {
      if (production) say("reaches production but is not one of the reviewed production workflows");
      continue;
    }
    const on = triggers(code);
    if (on === null || on.length !== 1 || on[0] !== "workflow_dispatch") say("must start by manual dispatch only");
    if (path !== DATABASE_WORKFLOW && CHANGES_SCHEMA.test(code)) say("changes the database schema or roles outside the database workflow");
    // A job written any other way would be read as part of the job above it.
    if ((code.split(/^jobs:[ \t]*\n/mu)[1] ?? "").split("\n").some(l => /^ {0,3}\S/u.test(l) && !/^ {2}[\w-]+:[ \t]*$/u.test(l))) say("has a job in a form that cannot be checked");
    const { gate, ...rest } = jobs(text);
    for (const p of gateProblems(gate, secretNames(code))) say(p);
    if (Object.keys(rest).length === 0) say("has no production job");
    for (const [id, job] of Object.entries(rest)) for (const p of productionJobProblems(id, job)) say(p);
    if (/\bsecrets\./u.test(code.split(/^jobs:/mu)[0])) say("uses a secret outside a job");
  }
  return out;
}
