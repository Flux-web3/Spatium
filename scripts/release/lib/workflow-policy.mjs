// What every GitHub Actions workflow of this repository must look like, so that production credentials are reachable
// only from main, only in the spatium-production environment, and only after scripts/release/production-gate.mjs.
// Checked by test/product/production-gate.test.mjs on every pull request.
//
// It accepts the reviewed form and refuses the rest, instead of looking for known tricks: the gate job, the checkout and
// the approval check must be exactly the text below, and every other key, action, environment variable and condition of
// a production workflow must be on a list here. It reads text, not YAML: what it does not recognise is refused.
//
// It judges the files of this tree only. A copy of a workflow on another branch is governed by the settings of the
// GitHub environment, and whoever can change main can change this file too (docs/release/PRODUCTION-ACCESS.md).
//
// Every refusal is one `say("<rule>", …)`. The test removes each of them in turn and must then miss a forbidden change.
import { createHash } from "node:crypto";

export const ENVIRONMENT = "spatium-production";
export const DATABASE_WORKFLOW = ".github/workflows/spatium-production-database.yml";
/** The path until 23 Dec 2026. Older branches still hold copies of it without the guards, so main must not have it. */
export const RETIRED_DATABASE_WORKFLOW = ".github/workflows/spatium-database.yml";
export const BACKUP_WORKFLOW = ".github/workflows/spatium-full-backup.yml";
export const PRODUCTION_WORKFLOWS = [DATABASE_WORKFLOW, BACKUP_WORKFLOW, ".github/workflows/spatium-rights.yml", ".github/workflows/spatium-admin.yml"];

export const PRODUCTION_IF = "github.ref == 'refs/heads/main' && github.run_attempt == 1";
/**
 * The whole condition of a production job. Only `&& inputs.x == 'text'` may follow, because that can only narrow it.
 * How a condition begins proves nothing: `… && github.run_attempt == 1 != 2` compares the answer of `== 1` with 2,
 * which is always true, so every re-run would start.
 */
const JOB_CONDITION = new RegExp("^\\$\\{\\{ " + PRODUCTION_IF.replaceAll(".", "\\.") + "(?: && inputs\\.[a-z_]+ == '[\\w -]*')* \\}\\}$", "u");

const CHECKOUT = `      - name: Checkout
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
`;
const APPROVED = `      - name: This run was approved, and still is the head of main
        id: approved
        env:
          GITHUB_TOKEN: \${{ github.token }}
        run: node scripts/release/production-gate.mjs approved
`;
/** The gate job for these secrets. The only thing it may do with a secret is to say whether it can see one, by name. */
const gateJob = names => `    name: Production gate
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
${CHECKOUT}      - name: Main only, environment protected, no repository-level production secret
        env:
          GITHUB_TOKEN: \${{ github.token }}
          REPOSITORY_LEVEL_SECRETS: >-
${names.map(n => `            \${{ secrets.${n} != '' && '${n}' || '' }}\n`).join("")}        run: node scripts/release/production-gate.mjs entry
`;
const PERMISSIONS = "permissions:\n  contents: read\n  actions: read\n";
/** The throwaway PostgreSQL that the one-off backup restores into. */
const SERVICES = `      restore:
        image: postgres:17
        env:
          POSTGRES_PASSWORD: restore-only-local
        ports: ["55432:5432"]
        options: >-
          --health-cmd "pg_isready -U postgres" --health-interval 5s --health-timeout 5s --health-retries 20
`;
const TOP_KEYS = ["name", "run-name", "on", "permissions", "concurrency", "jobs"];
const JOB_KEYS = ["name", "needs", "if", "runs-on", "timeout-minutes", "environment", "services", "env", "steps"];
const STEP_KEYS = ["name", "id", "if", "env", "uses", "with", "run"];
/** Pinned by commit. A second checkout is refused: it could replace the guards that later steps run. */
const ACTIONS = ["actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1", "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02"];
/** Others could change what a step runs: NODE_OPTIONS, PATH, BASH_ENV, LD_PRELOAD, proxies, GITHUB_*. */
const ENV_NAMES = new Set(["OPERATION", "THROUGH", "BACKUP_RUN", "CONFIRM", "DATABASE_URL", "PRODUCT_PASSWORD", "BACKUP_KEY", "PGSSLMODE", "PGSSLROOTCERT", "GITHUB_TOKEN",
  "COMMAND", "ARG", "TELEGRAM_ID", "OWNER_TELEGRAM_ID", "REASON", "CONFIRM_BOT", "RELEASE_AUTHORIZATION", "GITHUB_ACTOR_ID_VALUE", "GITHUB_ACTOR_LOGIN", "DROP_PENDING",
  "ENTITLEMENT_ID", "STATUS", "REVIEWER", "NOTE", "TERRITORY", "TERMS", "PERMS", "REVIEW_DUE_DAYS", "EVIDENCE_URI"]);
const envAllowed = n => ENV_NAMES.has(n) || /^(?:SPATIUM|VIE)_[A-Z0-9_]+$/u.test(n);
const weakTls = job => /^ +(?:PGSSLMODE|VIE_DATABASE_SSL_MODE): (?!verify-full$)/mu.test(job);
/** Outputs that change later steps. One line may use GITHUB_ENV, one GITHUB_OUTPUT. */
const RUNNER_FILE_LINES = ['echo "SPATIUM_OUT_DIR=$RUNNER_TEMP/spatium-full-backup" >> "$GITHUB_ENV"', 'echo "upload=true" >> "$GITHUB_OUTPUT"'];
const AFTER_FAILURE = "${{ always() && steps.approved.outcome == 'success' && ";
/** Everything that changes the production schema, its roles or its scheduled jobs. */
const RELEASE_WRITE = /admin\.js migrate|(?:run|--) migrate\b|db\/migrations|\bsupabase (?:db|migration)\b|c1\.mjs apply|roles\.mjs apply|:login-role|platform\.sql/u;
/**
 * In the database workflow each of these is a step of its own, for one operation, after the step that holds its guards.
 * A guard step is pinned by the digest of its text, because one `exit 0` in the right place would switch it off. After a
 * reviewed change to one, take the new digest from the message.
 */
const GUARDED_WRITES = [
  { operation: "c1-apply", run: "node scripts/release/c1.mjs apply", guard: "C1 state and guard (read-only)", digest: "99befd7616c0c4c3" },
  { operation: "migrate", run: 'node apps/worker/dist/admin.js migrate --to "$THROUGH" --lock-timeout-ms 5000', guard: "Migration plan and guard (read-only)", digest: "5920dd0295cfb916" },
  { operation: "roles", run: 'node scripts/release/roles.mjs apply --confirm "$CONFIRM"', guard: "Roles plan and guard (read-only)", digest: "d0e0914c118e891d" }
];

const uncomment = text => text.replace(/^[ \t]*#.*\n?/gmu, "");
/** For comparing with a text above: no comments, blank lines or trailing spaces. */
const plain = text => uncomment(text).replace(/^((?: {6}- | {8})uses: \S+)[ \t]+#.*$/gmu, "$1").replace(/^( {2}[\w-]+: \w+)[ \t]+#.*$/gmu, "$1").split("\n").map(l => l.trimEnd()).filter(l => l !== "").join("\n") + "\n";
const digest = text => createHash("sha256").update(plain(text)).digest("hex").slice(0, 16);
const secretNames = t => [...new Set([...t.matchAll(/\bsecrets\.([A-Z0-9_]+)/gu)].map(m => m[1]))].sort();

/** Job id -> its text, comments removed. */
export function jobs(text) {
  const body = uncomment(text).split(/^jobs:[ \t]*\n/mu)[1] ?? "";
  const parts = body.split(/^ {2}([\w-]+):[ \t]*\n/mu);
  return Object.fromEntries(parts.slice(1).flatMap((id, i, all) => (i % 2 === 0 ? [[id, all[i + 1]]] : [])));
}
/** The text of each step of a job, in order. */
export const steps = job => (job.split(/^ {4}steps:[ \t]*\n/mu)[1] ?? "").split(/^ {6}- /mu).slice(1);

/**
 * The keys of a mapping whose keys stand at `indent`: Map of key -> { value, body }. null when a line is anything else,
 * a key is repeated, or a value uses YAML that could hide something (anchor, alias, tag, flow mapping, quoted key).
 */
function mapping(text, indent) {
  const out = new Map(), key = new RegExp(`^ {${indent}}([A-Za-z_][\\w-]*):(?: +(.*))?$`, "u"), deeper = new RegExp(`^ {${indent + 1},}\\S`, "u");
  let last = null;
  for (const line of text.split("\n").map(l => l.trimEnd()).filter(l => l !== "")) {
    const m = key.exec(line);
    if (m !== null) {
      if (out.has(m[1]) || /^[&*!{]/u.test(m[2] ?? "")) return null;
      out.set(m[1], last = { value: (m[2] ?? "").replace(/^([^"'].*?)[ \t]+#.*$/u, "$1"), body: [] });
    } else if (last !== null && deeper.test(line)) last.body.push(line);
    else return null;
  }
  return out;
}
/** A value that is one line of plain text: no block and no continuation on the next line. */
const oneLine = e => e === undefined || (e.body.length === 0 && !/^[|>]/u.test(e.value));
/** One expression. `${{ a }} ${{ b }}` would be a text, which GitHub always takes as true. */
const oneExpression = v => /^\$\{\{ (?:(?!\$\{\{|\}\}).)+ \}\}$/u.test(v);
/** `env:` as [name, value] pairs, or null. */
function environment(entry, indent) {
  if (entry === undefined) return [];
  const m = entry.value === "" ? mapping(entry.body.join("\n"), indent) : null;
  return m === null || [...m.values()].some(e => !oneLine(e)) ? null : [...m].map(([k, e]) => [k, e.value]);
}

function jobProblems(path, id, job, report) {
  const say = (rule, p) => report(rule, `job ${id}: ${p}`);
  const keys = mapping(job, 4);
  if (keys === null) { say("job-form", "is written in a form that cannot be checked"); return; }
  const value = k => (oneLine(keys.get(k)) ? keys.get(k)?.value ?? "" : "(more than one line)");
  const unknown = [...keys.keys()].filter(k => !JOB_KEYS.includes(k));
  if (unknown.length > 0) say("job-key", `${unknown.join(", ")} is not allowed in a production job`);
  if (value("runs-on") !== "ubuntu-latest") say("job-runner", "does not run on GitHub's own ubuntu-latest");
  if (value("environment") !== ENVIRONMENT) say("job-environment", `does not run in ${ENVIRONMENT}`);
  if (value("needs") !== "gate") say("job-needs", "does not wait for the gate job");
  if (!JOB_CONDITION.test(value("if"))) say("job-condition", "is not limited to the first attempt of a run on main");
  if (weakTls(job)) say("tls", "connects to the database without verified TLS");
  if (keys.has("services") && (path !== BACKUP_WORKFLOW || plain(keys.get("services").body.join("\n")) !== SERVICES)) say("job-service", "starts a service container that was not reviewed");
  const env = environment(keys.get("env"), 6);
  if (env === null || env.some(([k]) => !envAllowed(k))) say("job-variable", "sets an environment variable that is not allowed");
  if ([...keys].some(([k, e]) => k !== "steps" && /\bsecrets\b/u.test(e.value + e.body.join("\n")))) say("job-secret", "gives a secret to every step instead of the steps that need it");

  const list = steps(job).map(s => "      - " + s);
  if (plain(list[0] ?? "") !== CHECKOUT) say("first-checkout", "the first step is not the reviewed checkout of the dispatched commit");
  if (plain(list[1] ?? "") !== APPROVED) say("second-approval", "the second step is not exactly the approval check");
  list.forEach((text, i) => stepProblems(path, text, i, list, say));
}

function stepProblems(path, text, i, list, say) {
  const step = mapping(text.replace(/^ {6}- /u, "        "), 8);
  if (step === null || ["name", "id", "if", "uses"].some(k => !oneLine(step.get(k))) || /^>/u.test(step.get("run")?.value ?? "")) { say("step-form", `step ${i + 1} is written in a form that cannot be checked`); return; }
  const at = `step "${step.get("name")?.value ?? i + 1}"`, cond = step.get("if")?.value, uses = step.get("uses")?.value;
  const unknown = [...step.keys()].filter(k => !STEP_KEYS.includes(k));
  if (unknown.length > 0) say("step-key", `${at}: ${unknown.join(", ")} is not allowed`);
  if (i > 1 && step.get("id")?.value === "approved") say("approval-id", `${at} takes the id of the approval check`);
  if (i > 0 && uses !== undefined && !ACTIONS.includes(uses)) say("step-action", `${at} uses an action that was not reviewed, or checks out other code`);
  const env = environment(step.get("env"), 10);
  if (env === null || env.some(([k]) => !envAllowed(k))) say("step-variable", `${at} sets an environment variable that is not allowed`);

  // A step runs after a failed approval check only if its condition calls a status function.
  if (cond !== undefined) {
    if (/\b(?:always|failure|cancelled|success)\s*\(/iu.test(cond) && (!cond.startsWith(AFTER_FAILURE) || cond.includes("||") || /\w\s*\(/u.test(cond.slice(AFTER_FAILURE.length)))) say("after-failure", `${at} would also run after a failed approval check`);
    if (/^["']/u.test(cond) || (cond.includes("${{") && !oneExpression(cond))) say("step-condition", `${at} has a condition that is always true or cannot be checked`);
  }

  const script = [step.get("run")?.value ?? "", ...(step.get("run")?.body ?? [])].map(l => l.trim());
  // A secret is handed to one step as one variable: not printed into a script, an action's input or a condition.
  const elsewhere = text.replace(/^ {10}[A-Z0-9_]+: \$\{\{ secrets\.[A-Z0-9_]+ \}\}$/gmu, "");
  if (/\$\{\{(?:(?!\}\})[\s\S])*\bsecrets\b/u.test(elsewhere) || /\bsecrets\b/u.test(cond ?? "")) say("secret-form", `${at} uses a secret other than as an environment variable`);
  const secret = (env ?? []).some(([, v]) => /\bsecrets\b/u.test(v));
  if (secret && script.some(l => /\b(?:npm|npx|pnpm|yarn|apt-get|pip3?)\b/u.test(l))) say("install-secret", `${at} gives a secret to a package installation`);
  if (script.some(l => l.replaceAll("${{ github.run_id }}", "").includes("${{"))) say("script-expression", `${at} puts an expression into its script; pass it as an environment variable`);
  if (script.some(l => /GITHUB_(?:ENV|PATH|OUTPUT|STATE)|::(?:set-env|add-path|stop-commands)/u.test(l) && !RUNNER_FILE_LINES.includes(l))) say("runner-file", `${at} changes the environment of later steps`);
  if (script.some(l => /(?:^|[\s;&|($`"'/])(?:git|gh|curl|wget)(?=\s|$)/u.test(l))) say("other-code", `${at} could fetch other code or call GitHub`);

  if (path !== DATABASE_WORKFLOW) return;
  const pinned = GUARDED_WRITES.find(w => w.guard === step.get("name")?.value);
  if (pinned !== undefined) {
    if (digest(text) !== pinned.digest) say("guard-text", `${at} is not the reviewed text (digest now ${digest(text)})`);
    return;
  }
  const lines = script.filter(l => l !== "" && !l.startsWith("#"));
  if (!lines.some(l => RELEASE_WRITE.test(l))) return;
  const w = GUARDED_WRITES.find(x => x.run === lines[0]);
  const guarded = w !== undefined && list.slice(2, i).some(s => s.startsWith(`      - name: ${w.guard}\n`));
  if (!guarded || lines.length !== 1 || cond !== `env.OPERATION == '${w.operation}'`) say("unguarded-write", `${at} changes production without its reviewed guard step before it`);
}

/** `files`: { path: text } of every workflow. Returns [{ rule, problem }], or []. */
export function workflowFindings(files) {
  const out = [];
  const all = (rule, problem) => out.push({ rule, problem });
  {
    const say = all;
    if (RETIRED_DATABASE_WORKFLOW in files) say("retired-path", `${RETIRED_DATABASE_WORKFLOW}: retired path; unguarded copies on older branches could be dispatched again`);
    for (const p of PRODUCTION_WORKFLOWS) if (!(p in files)) say("missing-workflow", `${p}: missing`);
  }
  for (const [path, text] of Object.entries(files)) {
    const say = (rule, p) => all(rule, `${path}: ${p}`);
    // Tabs and the line breaks that only some readers see would make this file and GitHub disagree about the text.
    if (/[\t\r\u0085\u2028\u2029\ufeff]|\\[xuU][0-9a-fA-F]{2}/u.test(text)) say("characters", "contains a tab, another kind of line break or an escaped character: it cannot be checked");
    const code = uncomment(text);
    // GitHub's expressions ignore case and allow secrets['X'], toJSON(secrets) and more: only secrets.NAME is accepted.
    const expressions = [...code.matchAll(/\$\{\{[\s\S]*?\}\}|^\s*(?:- )?if:.*$/gmu)].map(m => m[0]).join("\n");
    if (/\bsecrets\b/iu.test(expressions.replace(/\bsecrets\.[A-Z0-9_]+\b/gu, "")) || /["']?\bsecrets\b["']?\s*:/iu.test(code.replace(/^\s*(?:description:|(?:if|echo|fail|\[) ).*$/gmu, ""))) say("secret-notation", "uses the secrets context in a form that cannot be checked");
    if (!PRODUCTION_WORKFLOWS.includes(path)) {
      if (/\bsecrets\b/iu.test(expressions) || /["']?\benvironment\b["']?\s*:/u.test(code) || code.includes(ENVIRONMENT)) say("unreviewed-workflow", "reaches production but is not one of the reviewed production workflows");
      // With a writing token a workflow could dispatch a production run or change main.
      if (!/^permissions:[ \t]*\n(?: {2}[\w-]+: (?:read|none)\n)+/mu.test(plain(code)) || /\bwrite(?:-all)?\b["']?\s*(?:[,}#]|$)/mu.test(code)) say("writing-token", "must declare its permissions, and none that write");
      continue;
    }
    const top = mapping(code, 0);
    if (top === null || [...top.keys()].some(k => !TOP_KEYS.includes(k))) say("top-level", "has a top-level key that is not allowed in a production workflow");
    const on = mapping((top?.get("on")?.body ?? []).join("\n"), 2);
    if (top !== null && (on === null || on.size !== 1 || !on.has("workflow_dispatch"))) say("trigger", "must start by manual dispatch only");
    if (!plain(code).includes("\n" + PERMISSIONS + "concurrency:\n")) say("permissions", "must have exactly the permissions contents: read and actions: read");
    // A cancelled migration is a half-finished one; two runs at once are not reviewed.
    const group = path === DATABASE_WORKFLOW || path === BACKUP_WORKFLOW ? "spatium-database" : path.replace(/^.*\/|\.yml$/gu, "");
    if (!plain(code).includes(`\nconcurrency:\n  group: ${group}\n  cancel-in-progress: false\njobs:\n`)) say("concurrency", "must wait for the run before it, and never cancel one");
    if (path !== DATABASE_WORKFLOW && RELEASE_WRITE.test(code)) say("schema-elsewhere", "changes the database schema or roles outside the database workflow");
    // A job written any other way would be read as part of the job above it.
    if ((code.split(/^jobs:[ \t]*\n/mu)[1] ?? "").split("\n").some(l => /^ {0,3}\S/u.test(l) && !/^ {2}[\w-]+:[ \t]*$/u.test(l))) say("job-notation", "has a job in a form that cannot be checked");
    const { gate, ...rest } = jobs(text);
    const seen = [...(gate ?? "").matchAll(/^ {12}\$\{\{ secrets\.([A-Z0-9_]+) /gmu)].map(m => m[1]);
    if (gate === undefined || plain(gate) !== gateJob(seen)) say("gate-job", "the gate job is not exactly the reviewed one");
    const missing = secretNames(code).filter(n => !seen.includes(n));
    if (missing.length > 0) say("gate-secret", "the gate job does not check for a repository-level copy of " + missing.join(", "));
    if (Object.keys(rest).length === 0) say("no-job", "has no production job");
    for (const [id, job] of Object.entries(rest)) jobProblems(path, id, job, say);
  }
  return out;
}

export const workflowProblems = files => workflowFindings(files).map(f => f.problem);
