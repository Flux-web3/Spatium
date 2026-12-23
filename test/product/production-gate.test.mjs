// Production access from GitHub Actions: only from main, only through the approved environment, and never with a
// credential before both are proven. [PG6] walks the real workflow files the way GitHub runs them, with the real guard
// scripts, a stand-in for GitHub's API and a stand-in for the database tool, and records whether a migration ran.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { PRODUCTION_DATABASE_WORKFLOW } from "../../packages/persistence/dist/index.js";
import { DATABASE_WORKFLOW, ENVIRONMENT, PRODUCTION_WORKFLOWS, RETIRED_DATABASE_WORKFLOW, jobs, steps, workflowProblems } from "../../scripts/release/lib/workflow-policy.mjs";
import { approvalProblems, environmentProblems, runProblems, secretScopeProblems } from "../../scripts/release/production-gate.mjs";

const DIR = ".github/workflows/";
const FILES = Object.fromEntries(readdirSync(DIR).map(f => [DIR + f, readFileSync(DIR + f, "utf8")]));
const HEAD = "a".repeat(40), M1 = "044_fundamental_forecast_research";
const RUN = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main", GITHUB_REF_TYPE: "branch", GITHUB_RUN_ATTEMPT: "1",
  GITHUB_SHA: HEAD, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "900", GITHUB_WORKFLOW_REF: `o/r/${DATABASE_WORKFLOW}@refs/heads/main` };
const ENV_OK = { name: ENVIRONMENT, can_admins_bypass: false, protection_rules: [{ type: "required_reviewers", prevent_self_review: false, reviewers: [{ type: "User", reviewer: { login: "owner" } }] }, { type: "branch_policy" }],
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
const POLICIES_OK = { total_count: 1, branch_policies: [{ name: "main", type: "branch" }] };
const APPROVED = [{ state: "approved", comment: "", environments: [{ name: ENVIRONMENT }], user: { login: "owner", type: "User" } }];
/** Every kind of ref that is not the branch main, including names that resemble it. */
const OTHER_REFS = [["refs/heads/feature", "branch"], ["refs/heads/main2", "branch"], ["refs/heads/x/main", "branch"], ["refs/heads/MAIN", "branch"], ["refs/tags/main", "tag"], ["refs/tags/v1", "tag"], ["refs/pull/88/merge", "branch"], ["main", "branch"], ["", ""]];

test("[PG1] every workflow of this tree meets the policy, and each way around it is found", () => {
  assert.deepEqual(workflowProblems(FILES), []);
  assert.equal(DATABASE_WORKFLOW, PRODUCTION_DATABASE_WORKFLOW, "the migration tool accepts the same workflow");
  assert.ok(!existsSync(RETIRED_DATABASE_WORKFLOW), "the retired path must not return");
  const db = FILES[DATABASE_WORKFLOW], rights = DIR + "spatium-rights.yml", full = DIR + "spatium-full-backup.yml";
  const change = (file, from, to) => { assert.ok(FILES[file].includes(from), from); return { ...FILES, [file]: FILES[file].replace(from, to) }; };
  const APPROVAL = /      - name: This run was approved[\s\S]*?\n\n/u;
  const cases = {
    "the retired workflow is back": [{ ...FILES, [RETIRED_DATABASE_WORKFLOW]: db }, /retired path/u],
    "a copy under a new name": [{ ...FILES, [DIR + "x.yml"]: db }, /x\.yml: reaches production but is not one of the reviewed/u],
    "a new workflow reads the secret without the environment": [{ ...FILES, [DIR + "x.yml"]: "on:\n  push:\njobs:\n  a:\n    steps:\n      - run: psql\n        env:\n          U: ${{ secrets.SPATIUM_DATABASE_URL }}\n" }, /x\.yml: reaches production/u],
    "a new workflow takes every secret": [{ ...FILES, [DIR + "x.yml"]: "on:\n  push:\njobs:\n  a:\n    uses: ./y.yml\n    secrets: inherit\n" }, /cannot be checked/u],
    "all secrets as JSON": [change(rights, "COMMAND: ${{ inputs.command }}", "COMMAND: ${{ toJSON(secrets) }}"), /cannot be checked/u],
    "a secret by index": [change(rights, "COMMAND: ${{ inputs.command }}", "COMMAND: ${{ secrets['SPATIUM_DATABASE_URL'] }}"), /cannot be checked/u],
    "a secret in other letter case": [change(DIR + "ci.yml", "run: npm run verify", "run: npm run verify\n        env:\n          U: ${{ Secrets.spatium_database_url }}"), /ci\.yml: uses the secrets context in a form/u],
    "an environment in another notation": [{ ...FILES, [DIR + "x.yml"]: "on: push\njobs:\n  a: { runs-on: x, 'environment': spatium-production }\n" }, /x\.yml: reaches production/u],
    "a job in another notation": [change(DATABASE_WORKFLOW, "  database:\n", "  other: { runs-on: x, steps: [{ run: psql }] }\n  database:\n"), /job in a form that cannot be checked/u],
    "the sealing step ignores the approval check": [change(DATABASE_WORKFLOW, "steps.approved.outcome == 'success' && ", ""), /after a failed approval check/u],
    "a secret in a step that always runs": [change(DATABASE_WORKFLOW, "        if: env.OPERATION != 'c1-check'\n        env:\n          DATABASE_URL", "        if: ${{ always() }}\n        env:\n          DATABASE_URL"), /after a failed approval check/u],
    "the approval result is taken from another step": [change(DATABASE_WORKFLOW, "      - name: Required secrets are present\n", "      - name: Required secrets are present\n        id: approved\n"), /the one step with the id approved/u],
    "CI gets a secret": [change(DIR + "ci.yml", "run: npm run verify", "run: npm run verify\n        env:\n          U: ${{ secrets.SPATIUM_DATABASE_URL }}"), /ci\.yml: reaches production/u],
    "no environment": [change(DATABASE_WORKFLOW, "    environment: spatium-production\n", ""), /does not run in spatium-production/u],
    "another environment": [change(DATABASE_WORKFLOW, "    environment: spatium-production\n", "    environment: staging\n"), /does not run in/u],
    "an environment chosen by the caller": [change(DATABASE_WORKFLOW, "    environment: spatium-production\n", "    environment: ${{ inputs.confirm }}\n"), /does not run in/u],
    "the job does not wait for the gate": [change(DATABASE_WORKFLOW, "    needs: gate\n", ""), /does not wait for the gate/u],
    "the job runs although the gate failed": [change(DATABASE_WORKFLOW, "if: ${{ github.ref", "if: ${{ always() && github.ref"), /not limited to the first attempt of a run on main/u],
    "or-ed condition": [change(DATABASE_WORKFLOW, "github.run_attempt == 1 }}", "github.run_attempt == 1 || inputs.confirm == 'x' }}"), /not limited/u],
    "no main condition": [change(rights, "    if: ${{ github.ref == 'refs/heads/main' && github.run_attempt == 1 }}\n", ""), /not limited/u],
    "the gate is optional": [change(DATABASE_WORKFLOW, "    name: Production gate\n", "    name: Production gate\n    if: inputs.operation == 'migrate'\n"), /must always run/u],
    "the gate may fail": [change(full, "production-gate.mjs entry\n", "production-gate.mjs entry\n        continue-on-error: true\n"), /must not continue on error/u],
    "the gate reads a secret": [change(DATABASE_WORKFLOW, "          REPOSITORY_LEVEL_SECRETS: >-\n", "          U: ${{ secrets.SPATIUM_DATABASE_URL }}\n          REPOSITORY_LEVEL_SECRETS: >-\n"), /never read one/u],
    "the gate forgets a secret": [change(DATABASE_WORKFLOW, "            ${{ secrets.SPATIUM_DATABASE_URL != '' && 'SPATIUM_DATABASE_URL' || '' }}\n", ""), /repository-level copy of SPATIUM_DATABASE_URL/u],
    "no approval check": [{ ...FILES, [DATABASE_WORKFLOW]: db.replace(APPROVAL, "") }, /does not run production-gate\.mjs approved/u],
    "a conditional approval check": [{ ...FILES, [rights]: FILES[rights].replace("head of main\n        id: approved\n", "head of main\n        id: approved\n        if: inputs.command != 'list'\n") }, /must not be conditional/u],
    "a secret before the approval check": [change(DATABASE_WORKFLOW, "      - name: This run was approved", "      - name: Early\n        env:\n          U: ${{ secrets.SPATIUM_DATABASE_URL }}\n        run: psql\n\n      - name: This run was approved"), /before the approval check/u],
    "a secret for the whole job": [change(rights, "      COMMAND: ${{ inputs.command }}\n", "      COMMAND: ${{ inputs.command }}\n      DATABASE_URL: ${{ secrets.SPATIUM_DATABASE_URL }}\n"), /to every step/u],
    "a push trigger": [change(DATABASE_WORKFLOW, "on:\n  workflow_dispatch:", "on:\n  push:\n  workflow_dispatch:"), /manual dispatch only/u],
    "callable by another workflow": [change(DATABASE_WORKFLOW, "on:\n  workflow_dispatch:", "on:\n  workflow_call:\n  workflow_dispatch:"), /manual dispatch only/u],
    "a migration in another workflow": [change(rights, 'node apps/worker/dist/admin.js "${args[@]}"', "node apps/worker/dist/admin.js migrate"), /outside the database workflow/u],
    "a second production job without controls": [change(DATABASE_WORKFLOW, "  database:\n", "  other:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node apps/worker/dist/admin.js migrate\n  database:\n"), /job other: does not run in/u]
  };
  for (const [name, [files, message]] of Object.entries(cases)) assert.match(workflowProblems(files).join("\n"), message, name);
});

test("[PG2] the run: first attempt, manual dispatch, the current head of main, a reviewed workflow", () => {
  assert.deepEqual(runProblems(RUN, HEAD), []);
  for (const f of PRODUCTION_WORKFLOWS) assert.deepEqual(runProblems({ ...RUN, GITHUB_WORKFLOW_REF: `o/r/${f}@refs/heads/main` }, HEAD), []);
  for (const [ref, type] of OTHER_REFS) assert.match(runProblems({ ...RUN, GITHUB_REF: ref, GITHUB_REF_TYPE: type }, HEAD).join(), /branch main only/u, ref);
  for (const [change, head, message] of [
    [{ GITHUB_RUN_ATTEMPT: "2" }, HEAD, /re-run/u], [{ GITHUB_RUN_ATTEMPT: undefined }, HEAD, /re-run/u],
    [{ GITHUB_EVENT_NAME: "schedule" }, HEAD, /manual dispatch/u], [{ GITHUB_EVENT_NAME: "push" }, HEAD, /manual dispatch/u], [{ GITHUB_ACTIONS: undefined }, HEAD, /manual dispatch/u],
    [{ GITHUB_WORKFLOW_REF: `o/r/${RETIRED_DATABASE_WORKFLOW}@refs/heads/main` }, HEAD, /reviewed production workflows/u],
    [{ GITHUB_WORKFLOW_REF: `o/r/${DATABASE_WORKFLOW}@refs/heads/feature` }, HEAD, /reviewed production workflows/u],
    [{ GITHUB_WORKFLOW_REF: undefined }, HEAD, /reviewed production workflows/u],
    [{}, "b".repeat(40), /current head of main/u], [{}, null, /could not be read/u], [{ GITHUB_SHA: undefined }, undefined, /could not be read/u]
  ]) assert.match(runProblems({ ...RUN, ...change }, head).join(), message, JSON.stringify(change));
});

test("[PG3] the environment: exists, needs a reviewer, no administrator bypass, main only; anything unreadable is refused", () => {
  assert.deepEqual(environmentProblems(ENV_OK, POLICIES_OK), []);
  for (const missing of [null, undefined, {}, { ...ENV_OK, name: "other" }]) assert.match(environmentProblems(missing, POLICIES_OK).join(), /does not exist or could not be read/u);
  for (const rules of [undefined, [], [{ type: "branch_policy" }], [{ type: "wait_timer", wait_timer: 5 }], [{ type: "required_reviewers", reviewers: [] }], [{ type: "required_reviewers" }]]) {
    assert.match(environmentProblems({ ...ENV_OK, protection_rules: rules }, POLICIES_OK).join(), /no required reviewer/u);
  }
  assert.match(environmentProblems({ ...ENV_OK, can_admins_bypass: true }, POLICIES_OK).join(), /administrators can bypass/u);
  assert.match(environmentProblems({ ...ENV_OK, can_admins_bypass: undefined }, POLICIES_OK).join(), /could not be read/u);
  for (const policy of [null, undefined, { protected_branches: true, custom_branch_policies: false }]) assert.match(environmentProblems({ ...ENV_OK, deployment_branch_policy: policy }, POLICIES_OK).join(), /branch main and nothing else/u);
  for (const list of [[], [{ name: "*", type: "branch" }], [{ name: "main", type: "tag" }], [{ name: "main", type: "branch" }, { name: "release/*", type: "branch" }]]) {
    assert.match(environmentProblems(ENV_OK, { total_count: list.length, branch_policies: list }).join(), /branch main and nothing else/u);
  }
  assert.match(environmentProblems(ENV_OK, { total_count: 31, branch_policies: POLICIES_OK.branch_policies }).join(), /nothing else/u, "a further page of policies");
  assert.match(environmentProblems(ENV_OK, null).join(), /nothing else/u);
});

test("[PG4] the approval: a person approved this run for this environment, and nobody rejected it", () => {
  assert.deepEqual(approvalProblems(APPROVED), []);
  const [a] = APPROVED;
  for (const reviews of [null, undefined, {}]) assert.match(approvalProblems(reviews).join(), /could not be read/u);
  for (const reviews of [[], [{ ...a, environments: [{ name: "staging" }] }], [{ ...a, environments: undefined }], [{ ...a, user: { type: "Bot" } }], [{ ...a, user: null }]]) assert.match(approvalProblems(reviews).join(), /records no approval/u);
  for (const reviews of [[{ ...a, state: "rejected" }], [a, { ...a, state: "rejected" }], [{ ...a, state: "pending" }]]) assert.match(approvalProblems(reviews).join(), /was not approved/u);
});

test("[PG5] a production secret visible outside the environment is a repository secret: refused, by name only", () => {
  assert.deepEqual(secretScopeProblems("   "), [], "none visible");
  assert.equal(secretScopeProblems("SPATIUM_DATABASE_URL  SPATIUM_BOT_TOKEN").length, 2);
  assert.match(secretScopeProblems(undefined).join(), /was not checked/u, "a gate step without the check");
});

// --- [PG6] the workflows, run -----------------------------------------------------------------------------------

let dir;
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), "gate-"));
  writeFileSync(path.join(dir, "github.mjs"), `import { appendFileSync } from "node:fs";
globalThis.fetch = async url => { const g = JSON.parse(process.env.FAKE_GITHUB), base = "https://api.github.com/repos/o/r/";
  if (!String(url).startsWith(base)) throw new Error("unexpected " + url);
  const p = String(url).slice(base.length); appendFileSync(process.env.LOG, "github " + p + "\\n");
  return p in g && g[p] !== null ? Response.json(g[p]) : new Response("{}", { status: 404 }); };\n`);
  // Only the tools that need a database are replaced. They record their call; every guard script is the real one.
  writeFileSync(path.join(dir, "node"), `#!/bin/sh
case "$*" in
  *admin.js\\ schema-status*) echo "status" >> "$LOG"; exit "$FAKE_STATUS";;
  *admin.js*--plan\\ true*) echo "plan" >> "$LOG"; echo "$FAKE_PLAN";;
  *admin.js\\ migrate*) echo "MIGRATE $*" >> "$LOG";;
  *stage-preflight.mjs*${M1}*) echo "preflight $*" >> "$LOG"; exit "$FAKE_PREFLIGHT";;
  *) exec "${process.execPath}" "$@";;
esac\n`);
  writeFileSync(path.join(dir, "docker"), "#!/bin/sh\nexit 0\n");
  for (const f of ["node", "docker"]) chmodSync(path.join(dir, f), 0o755);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const DAY = 86_400_000, ago = d => new Date(Date.now() - d * DAY).toISOString();
const BACKUP = { id: 77, path: DIR + "spatium-full-backup.yml", head_branch: "main", event: "workflow_dispatch", status: "completed", conclusion: "success", updated_at: ago(1) };
const ARTIFACT = { name: "spatium-full-backup-77", created_at: ago(1), expired: false, size_in_bytes: 1000 };
const PLAN = ["040_strategy_neutral_evaluations", "041_harden_function_search_path", "042_fundamental_intelligence_foundation", "043_fundamental_surge_context", M1];

/** What a step contains: its name, condition, environment and script. */
function parse(step) {
  const env = {};
  for (const m of (/^ {8}env:\n((?: {10,}.*\n)+)/mu.exec(step)?.[1] ?? "").matchAll(/^ {10}([A-Z_]+): (>-\n(?: {12}.*\n)+|.*\n)/gmu)) env[m[1]] = m[2].replace(/^>-\n/u, "").replace(/\s*\n\s*/gu, " ").trim();
  const block = /^ {8}run: \|\n((?: {10}.*\n|\s*\n)+)/mu.exec(step), line = /^ {8}run: (?!\|)(.+)$/mu.exec(step);
  return { id: /^ {8}id: (\w+)$/mu.exec(step)?.[1], name: /name: (.+)/u.exec(step)?.[1] ?? "", cond: /^ {8}if: (.+)$/mu.exec(step)?.[1], env, run: block ? block[1].replace(/^ {10}/gmu, "") : line?.[1] };
}

/** Runs a workflow as GitHub would, up to the step named `until`. `skipGate`: as if the gate job had been removed. */
function dispatch(file, { run = {}, github = {}, inputs = {}, secrets = {}, repositorySecrets = {}, fake = {}, skipGate = false, ignoreJobIf = false, until = "(Re)key the product login role" } = {}) {
  const LOG = path.join(dir, "log"); writeFileSync(LOG, "");
  const api = { "git/ref/heads/main": { object: { sha: HEAD } }, [`environments/${ENVIRONMENT}`]: ENV_OK, [`environments/${ENVIRONMENT}/deployment-branch-policies`]: POLICIES_OK,
    "actions/runs/900/approvals": APPROVED, "actions/runs/77": BACKUP, "actions/runs/77/artifacts": { artifacts: [ARTIFACT] }, ...github };
  const all = jobs(FILES[file]), given = [], ran = [];
  const context = { ...RUN, GITHUB_WORKFLOW_REF: `o/r/${file}@${run.GITHUB_REF ?? RUN.GITHUB_REF}`, ...run };
  const base = { PATH: dir + ":" + process.env.PATH, RUNNER_TEMP: dir, LOG, NODE_OPTIONS: "--import=" + path.join(dir, "github.mjs"), FAKE_GITHUB: JSON.stringify(api),
    FAKE_PLAN: JSON.stringify({ plan: PLAN }), FAKE_STATUS: "0", FAKE_PREFLIGHT: "0", ...fake, ...context };
  const value = (text, visible) => text.replace(/\$\{\{ (.+?) \}\}/gu, (_, e) => {
    const named = /^secrets\.(\w+) != '' && '(\w+)' \|\| ''$/u.exec(e);
    if (named) return (visible[named[1]] ?? "") !== "" ? named[2] : "";
    if (e.startsWith("secrets.")) return visible[e.slice(8)] ?? "";
    if (e.startsWith("inputs.")) return inputs[e.slice(7)] ?? "";
    return e === "github.token" ? "token" : "";
  }).replace(/^""$/u, "");
  let output = "";
  const runJob = (id, visible) => {
    const top = Object.fromEntries([...(/^ {4}env:\n((?: {6}.*\n)+)/mu.exec(all[id])?.[1] ?? "").matchAll(/^ {6}([A-Z_]+): (.*)$/gmu)].map(m => [m[1], value(m[2], visible)]));
    let failed = false;
    const outcome = {};
    const holds = t => { // one term of a condition; an unknown one is an error in this test
      let m;
      if (t === "always()") return true;
      if ((m = /^env\.OPERATION (==|!=) '([\w-]+)'$/u.exec(t))) return (top.OPERATION === m[2]) === (m[1] === "==");
      if ((m = /^steps\.(\w+)\.outcome == 'success'$/u.exec(t))) return outcome[m[1]] === "success";
      if (t === "steps.seal.outputs.upload == 'true'") return false;
      throw new Error("condition not understood: " + t);
    };
    for (const s of steps(all[id]).map(parse)) {
      if (s.name.startsWith(until) && !failed) return "until";
      if (s.run === undefined || /npm ci|apt-get/u.test(s.run)) continue;
      if (failed && !(s.cond ?? "").includes("always()")) continue;
      if (s.cond !== undefined && !s.cond.replace(/^\$\{\{|\}\}$/gu, "").split("||").some(c => c.split("&&").every(t => holds(t.trim())))) continue;
      ran.push(s.name);
      const env = Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, value(v, visible)]));
      if (Object.entries(s.env).some(([k, v]) => v.includes("secrets.") && k !== "REPOSITORY_LEVEL_SECRETS" && env[k] !== "")) given.push(s.name);
      const r = spawnSync("bash", ["-e", "-c", s.run], { encoding: "utf8", timeout: 30_000, env: { ...base, ...top, ...env } });
      output += r.stdout + r.stderr;
      if (s.id !== undefined) outcome[s.id] = r.status === 0 ? "success" : "failure";
      if (r.status !== 0) failed = true;
    }
    return failed ? "failed" : "done";
  };
  const [, main] = Object.keys(all);
  let gate = "skipped", result = "not started";
  if (!skipGate) gate = runJob("gate", repositorySecrets);
  const jobIf = context.GITHUB_REF === "refs/heads/main" && context.GITHUB_RUN_ATTEMPT === "1"; // the condition itself is pinned by [PG1]
  if (gate !== "failed" && (jobIf || ignoreJobIf)) result = runJob(main, { ...repositorySecrets, ...secrets });
  const log = readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean);
  return { gate, result, ran, given, output, log, migrated: log.some(l => l.startsWith("MIGRATE")) };
}
const SECRETS = { SPATIUM_DATABASE_URL: "postgresql://canary-url", SPATIUM_PRODUCT_DB_PASSWORD: "canary-product", SPATIUM_ENGINE_DB_PASSWORD: "canary-engine", SPATIUM_BACKUP_KEY_PRODUCTION: "canary-key", SPATIUM_BOT_TOKEN: "canary-bot" };
const MIGRATE = { inputs: { operation: "migrate", through: M1, backup_run: "77" }, secrets: SECRETS };
const migrate = extra => dispatch(DATABASE_WORKFLOW, { ...MIGRATE, ...extra });

test("[PG6] migrate, with everything in order: gate, approval, guards, preflight, one bounded migration, postcheck", () => {
  const r = migrate();
  assert.equal(r.migrated, true, r.output);
  assert.equal(r.result, "until");
  assert.match(r.output, /production gate \(entry\): OK[\s\S]*production gate \(approved\): OK[\s\S]*migrate guard: 5 migration\(s\)/u);
  const own = r.log.filter(l => !l.startsWith("github "));
  assert.deepEqual(own.map(l => l.split(" ")[0]), ["status", "plan", "preflight", "MIGRATE", "preflight"]);
  assert.match(own[2], / before --through /u);
  assert.match(own[3], new RegExp(`migrate --to ${M1} --lock-timeout-ms 5000$`, "u"));
  assert.match(own[4], / after --through /u);
  assert.doesNotMatch(r.output, /canary/u, "no secret is printed");
});

test("[PG7] from any ref but main no step gets a credential and no migration runs, whichever single control is left", () => {
  for (const [ref, type] of OTHER_REFS) {
    const run = { GITHUB_REF: ref, GITHUB_REF_TYPE: type };
    for (const file of PRODUCTION_WORKFLOWS) {
      const r = dispatch(file, { run, secrets: SECRETS, inputs: MIGRATE.inputs });
      assert.deepEqual([r.gate, r.result, r.given, r.migrated], ["failed", "not started", [], false], file + " " + ref);
      assert.deepEqual(r.log, ["github git/ref/heads/main"], "nothing else is even looked at");
    }
    // The gate job gone: the job's own condition. That gone too: the approval check. Both gone: the migrate step's guard.
    assert.deepEqual([migrate({ run, skipGate: true })].map(r => [r.result, r.given, r.migrated]), [["not started", [], false]], ref);
    assert.deepEqual([migrate({ run, skipGate: true, ignoreJobIf: true })].map(r => [r.result, r.given, r.migrated]), [["failed", [], false]], ref);
  }
  const guard = steps(jobs(FILES[DATABASE_WORKFLOW]).database).map(parse).find(s => s.name.startsWith("Migration plan and guard"));
  const LOG = path.join(dir, "log");
  for (const [ref] of OTHER_REFS) {
    writeFileSync(LOG, "");
    const r = spawnSync("bash", ["-e", "-c", guard.run], { encoding: "utf8", env: { PATH: dir + ":" + process.env.PATH, LOG, FAKE_STATUS: "0", RUNNER_TEMP: dir, OPERATION: "migrate", THROUGH: M1, BACKUP_RUN: "77", GITHUB_REF: ref } });
    assert.notEqual(r.status, 0, ref);
    assert.match(r.stdout, /migrate runs from main only/u);
  }
});

test("[PG8] approval, environment and credential faults stop a run on main before any step gets a credential", () => {
  const envPath = `environments/${ENVIRONMENT}`, approvals = "actions/runs/900/approvals";
  const atGate = {
    "the environment does not exist": [{ github: { [envPath]: null } }, /does not exist or could not be read/u],
    "no required reviewer": [{ github: { [envPath]: { ...ENV_OK, protection_rules: [] } } }, /no required reviewer/u],
    "administrators may bypass": [{ github: { [envPath]: { ...ENV_OK, can_admins_bypass: true } } }, /administrators can bypass/u],
    "any branch may deploy": [{ github: { [envPath]: { ...ENV_OK, deployment_branch_policy: null } } }, /nothing else/u],
    "branch rules unreadable": [{ github: { [envPath + "/deployment-branch-policies"]: null } }, /nothing else/u],
    "the secret is at repository level": [{ repositorySecrets: { SPATIUM_DATABASE_URL: SECRETS.SPATIUM_DATABASE_URL } }, /SPATIUM_DATABASE_URL exists as a repository secret/u],
    "a re-run": [{ run: { GITHUB_RUN_ATTEMPT: "2" } }, /re-run/u],
    "main has moved on": [{ github: { "git/ref/heads/main": { object: { sha: "b".repeat(40) } } } }, /current head of main/u],
    "GitHub does not answer": [{ github: { "git/ref/heads/main": null } }, /could not be read/u]
  };
  for (const [name, [scenario, message]] of Object.entries(atGate)) {
    const r = migrate(scenario);
    assert.deepEqual([r.gate, r.result, r.given, r.migrated], ["failed", "not started", [], false], name);
    assert.match(r.output, message, name);
    assert.doesNotMatch(r.output, /canary/u, name);
  }
  const atApproval = {
    "started without an approval": [{ github: { [approvals]: [] } }, /records no approval/u],
    "rejected": [{ github: { [approvals]: [{ ...APPROVED[0], state: "rejected" }] } }, /was not approved/u],
    "approved for another environment": [{ github: { [approvals]: [{ ...APPROVED[0], environments: [{ name: "staging" }] }] } }, /records no approval/u],
    "approvals unreadable": [{ github: { [approvals]: null } }, /could not be read/u],
    "only the failed job is re-run, after its gate passed": [{ skipGate: true, ignoreJobIf: true, run: { GITHUB_RUN_ATTEMPT: "2" } }, /re-run/u]
  };
  for (const [name, [scenario, message]] of Object.entries(atApproval)) {
    const r = migrate(scenario);
    assert.deepEqual([r.result, r.given, r.migrated], ["failed", [], false], name);
    assert.match(r.output, message, name);
    // A backup run has steps that also run after a failure; the one that seals files must not get the key either.
    const b = migrate({ ...scenario, inputs: { operation: "backup" }, until: "Isolated PostgreSQL 17" });
    assert.deepEqual([b.result, b.given], ["failed", []], name + " (backup)");
    assert.ok(b.ran.some(s => s.startsWith("Remove the restore server")), "the steps after a failure were walked");
  }
  const none = migrate({ secrets: {} });
  assert.deepEqual([none.result, none.migrated], ["failed", false]);
  assert.match(none.output, /Missing environment secrets: SPATIUM_DATABASE_URL/u);
});

test("[PG9] backup, order, checksum, schema and stage faults on an approved run stop before the migration", () => {
  const input = x => ({ inputs: { ...MIGRATE.inputs, ...x } }), plan = p => ({ fake: { FAKE_PLAN: JSON.stringify({ plan: p }) } });
  const backup = (x, a = {}) => ({ github: { "actions/runs/77": { ...BACKUP, ...x }, "actions/runs/77/artifacts": { artifacts: [{ ...ARTIFACT, ...a }] } } });
  const cases = {
    "no backup named": [input({ backup_run: "" }), /numeric id/u],
    "the backup run does not exist": [{ github: { "actions/runs/77": null } }, /could not be checked/u],
    "the backup failed": [backup({ conclusion: "failure" }), /did not succeed/u],
    "the backup is too old": [backup({ updated_at: ago(8) }, { created_at: ago(8) }), /older than 7 days/u],
    "the backup file is gone": [backup({}, { expired: true }), /missing or expired/u],
    "no stage chosen": [input({ through: "none" }), /Choose the stage/u],
    "a level that is not a stage": [{ ...input({ through: "042_fundamental_intelligence_foundation" }), ...plan(PLAN.slice(0, 3)) }, /not an approved stage/u],
    "a stage is skipped": [{ ...input({ through: "051_product_schema_status" }), ...plan([...PLAN, "045_x", "046_x", "051_product_schema_status"]) }, /earlier stage is not applied/u],
    "already applied": [plan([]), /already applied/u],
    "the plan goes past the stage": [plan([...PLAN, "045_x"]), /does not end at the requested stage/u],
    "the plan cannot be read": [{ fake: { FAKE_PLAN: "oops" } }, /could not be read/u],
    "checksum drift or an unknown migration": [{ fake: { FAKE_STATUS: "1" } }, /production gate \(approved\): OK/u],
    "the schema differs from the reference": [{ fake: { FAKE_PREFLIGHT: "1" } }, /migrate guard: 5/u]
  };
  for (const [name, [scenario, message]] of Object.entries(cases)) {
    const r = migrate(scenario);
    assert.deepEqual([r.result, r.migrated], ["failed", false], name + "\n" + r.output);
    assert.match(r.output, message, name);
    assert.ok(!r.ran.some(s => s.startsWith("Apply")), name);
  }
});

test("[PG10] a stage without a schema reference cannot run: the real preflight refuses it", () => {
  for (const stage of ["046_derive_baseline_5m_from_scan_bars", "051_product_schema_status", "052_alert_lifecycle_retention"]) {
    const r = spawnSync(process.execPath, ["scripts/release/stage-preflight.mjs", "before", "--through", stage], { encoding: "utf8", env: { PATH: process.env.PATH } });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /no schema check exists for/u);
  }
  const guard = steps(jobs(FILES[DATABASE_WORKFLOW]).database).find(s => s.includes("Migration plan and guard"));
  assert.match(guard, /\n {10}node scripts\/release\/stage-preflight\.mjs before --through "\$THROUGH"\n/u, "for every stage, unconditionally");
});
