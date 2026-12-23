// C1 and M1 release controls that need no database: which target may be written from where, the workflow wiring, and
// the C1 classification. The behaviour on PostgreSQL is in test/integration/release-c1-m1.integration.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PRODUCTION_PROJECT_REF, describeReleaseTarget, releaseWriteProblems, unexpectedLedgerState } from "../../packages/persistence/dist/index.js";
import { C1_LEVEL, c1Rows, classifyC1 } from "../../scripts/release/c1.mjs";
import { connectionProblems } from "../../scripts/release/lib/database.mjs";
import { expectedAt, fingerprintProblems, loadReference } from "../../scripts/release/lib/schema-fingerprint.mjs";
import { C1_CONFIRM, STAGES, confirmProblems } from "../../scripts/release/migrate-guard.mjs";
import { STAGE, levelProblems } from "../../scripts/release/stage-preflight.mjs";

const REF = PRODUCTION_PROJECT_REF, POOL = "aws-0-eu-central-1.pooler.supabase.com";
const PROD = `postgresql://postgres.${REF}:pw@${POOL}:5432/postgres`;
const WORKFLOW = { SPATIUM_ENVIRONMENT: "production", GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main", GITHUB_WORKFLOW_REF: "Acme/App/.github/workflows/spatium-production-database.yml@refs/heads/main" };
const LOCAL = "postgres://u:p@127.0.0.1:5432/x";

test("[CR1] production is written only from the workflow on main, over a session connection", () => {
  assert.deepEqual(releaseWriteProblems(PROD, WORKFLOW), []);
  assert.deepEqual(releaseWriteProblems(`postgresql://postgres:pw@db.${REF}.supabase.co:5432/postgres`, WORKFLOW), []);
  assert.match(releaseWriteProblems(PROD, {}).join(), /SPATIUM_ENVIRONMENT is not production.*only from the database workflow/u, "a laptop with the production URL");
  for (const [k, value] of [["GITHUB_REF", "refs/heads/feature"], ["GITHUB_EVENT_NAME", "push"], ["GITHUB_ACTIONS", undefined], ["GITHUB_WORKFLOW_REF", undefined],
    ["GITHUB_WORKFLOW_REF", WORKFLOW.GITHUB_WORKFLOW_REF.replace("production-", "")], ["GITHUB_WORKFLOW_REF", WORKFLOW.GITHUB_WORKFLOW_REF.replace("heads/main", "heads/x")]]) {
    assert.match(releaseWriteProblems(PROD, { ...WORKFLOW, [k]: value }).join(), /only from the database workflow/u, k);
  }
  assert.match(releaseWriteProblems(PROD.replace(":5432", ":6543"), WORKFLOW).join(), /transaction pooler/u);
  assert.match(releaseWriteProblems(PROD.replace(REF, "a".repeat(20)), WORKFLOW).join(), /not Supabase project/u);
  assert.match(releaseWriteProblems(LOCAL, WORKFLOW).join(), /not the production Supabase project/u, "the workflow cannot 'succeed' against another database");
  assert.match(releaseWriteProblems(LOCAL + "?host=" + POOL, WORKFLOW).join(), /not the production/u);
  assert.equal(describeReleaseTarget(LOCAL + "?host=" + POOL).kind, "other", "a host override is not taken for local");
  assert.deepEqual(releaseWriteProblems(LOCAL, {}), []);
  assert.deepEqual(releaseWriteProblems("postgres://u:p@staging.example.com/x", {}), [], "other servers are not this guard's business");
  // Forms that would connect somewhere else, or as someone else, than the part that was checked.
  for (const url of [PROD + "?user=postgres." + "a".repeat(20), PROD + "?port=6543", LOCAL + "?host=" + POOL, PROD.replace(".com:", ".com.:")]) {
    assert.ok(releaseWriteProblems(url, {}).length > 0, "laptop: " + url);
    assert.ok(releaseWriteProblems(url, WORKFLOW).length > 0, "workflow: " + url);
  }
});

test("[CR2] the command line tools refuse production before connecting, and never print the password", () => {
  const env = { PATH: process.env.PATH, DATABASE_URL: PROD, VIE_DATABASE_SSL_MODE: "verify-full", VIE_DATABASE_SSL_ROOT_CERT_PATH: "deploy/supabase/prod-ca-2021.crt" };
  const cases = [
    [["apps/worker/dist/admin.js", "migrate", "--to", STAGE], {}, /migrate refused: .*only from the database workflow/u],
    [["apps/worker/dist/admin.js", "migrate"], WORKFLOW, /--to is required/u],
    [["scripts/release/c1.mjs", "apply"], {}, /only from the database workflow/u],
    [["scripts/release/c1.mjs", "check"], { VIE_DATABASE_SSL_MODE: "require" }, /verify-full/u],
    [["scripts/release/c1.mjs", "check"], { DATABASE_URL: "postgres://u:pw@db.example.com/x" }, /neither a local database nor/u],
    [["scripts/release/c1.mjs", "check"], { DATABASE_URL: "" }, /not set/u],
    [["scripts/release/c1.mjs"], {}, /usage/u],
    [["scripts/release/stage-preflight.mjs", "before", "--through", STAGES[1]], {}, /no schema check exists for 046_/u]
  ];
  for (const [args, extra, message] of cases) {
    const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 20_000, env: { ...env, ...extra } });
    assert.notEqual(r.status, 0, args.join(" "));
    assert.match(r.stdout + r.stderr, message, args.join(" "));
    assert.doesNotMatch(r.stdout + r.stderr, /pw@|:pw/u);
  }
  assert.deepEqual(connectionProblems(LOCAL, {}), []);
});

test("[CR3] workflow: C1 needs main, the typed phrase, a verified backup and a clean state before it is applied", () => {
  const w = readFileSync(".github/workflows/spatium-production-database.yml", "utf8");
  const step = name => { const i = w.indexOf("- name: " + name); assert.ok(i > 0, name); return w.slice(i, w.indexOf("\n      - name:", i + 1)); };
  const guard = step("C1 state and guard (read-only)"), apply = step("Apply C1");
  const order = ["refs/heads/main", 'migrate-guard.mjs --c1 --confirm "$CONFIRM" --backup-run "$BACKUP_RUN"', "c1.mjs check"].map(s => guard.indexOf(s));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], order.join());
  assert.match(apply, /if: env\.OPERATION == 'c1-apply'\n\s+env:\n\s+DATABASE_URL: \$\{\{ secrets\.SPATIUM_DATABASE_URL \}\}\n\s+run: node scripts\/release\/c1\.mjs apply/u);
  assert.equal(w.match(/c1\.mjs apply/gu).length, 1);
  assert.ok(w.indexOf("Apply C1") > w.indexOf("C1 state and guard"));
  // M1: preflight after the backup guard and before the stage; postcheck after it.
  const at = ["migrate-guard.mjs --through", "stage-preflight.mjs before --through \"$THROUGH\"\n\n", "Apply the approved stage", "stage-preflight.mjs after --through \"$THROUGH\"\n"].map(s => w.indexOf(s));
  assert.ok(at.every((x, i) => x > 0 && (i === 0 || x > at[i - 1])), at.join());
  assert.doesNotMatch(w, /continue-on-error/u);
  // Only c1-check, which reports the drift itself, skips the integrity gate.
  assert.match(step("Schema integrity status"), /if: env\.OPERATION != 'c1-check'/u);
  assert.match(w, /environment: spatium-production/u);
  assert.match(w, /^on:\n {2}workflow_dispatch:/mu);
  assert.doesNotMatch(w, /^ {2}(push|schedule|pull_request|workflow_run|repository_dispatch):/mu);
  // Inputs reach the shell as environment variables, never as text in a script.
  for (const m of w.matchAll(/\$\{\{\s*inputs\.(confirm|backup_run|through)\s*\}\}/gu)) assert.match(w.slice(w.lastIndexOf("\n", m.index), m.index), /^\n\s+[A-Z_]+: $/u);
  assert.deepEqual(confirmProblems(C1_CONFIRM), []);
  for (const bad of ["", "yes", C1_CONFIRM + " ", C1_CONFIRM.toUpperCase()]) assert.equal(confirmProblems(bad).length, 1);
  assert.equal(STAGE, STAGES[0]);
  assert.ok(C1_CONFIRM.endsWith(REF));
});

test("[CR4] classifyC1: only the reviewed state is ready, only an audited result is reconciled", () => {
  const expected = c1Rows();
  const files = expected.map(e => ({ version: e.version, checksum: e.repository })).concat([{ version: C1_LEVEL, checksum: "x" }, { version: "040_later", checksum: "y" }]);
  const rows = key => [...expected.map(e => ({ version: e.version, checksum: e[key] })), { version: C1_LEVEL, checksum: "x" }];
  const applied = expected.map(e => ({ name: e.version, statements: 1, sha256: e.repository }));
  const event = (type, at) => expected.map(e => ({ type: "schema_migration." + type, at, version: e.version, previous: e.recorded, next: e.repository }));
  const done = event("checksum_reconciled", "100.5"), undone = event("checksum_reconciliation_reverted", "200.5"), again = event("checksum_reconciled", "1000.25");
  const state = x => classifyC1({ files, expected, applied, events: [], ledger: rows("recorded"), ...x }).state;
  assert.equal(state({}), "ready");
  assert.equal(state({ ledger: rows("repository"), events: done }), "reconciled");
  assert.equal(state({ events: [...done, ...undone] }), "ready", "rolled back");
  assert.equal(state({ ledger: rows("repository"), events: [...done, ...undone, ...again] }), "reconciled");
  assert.equal(state({ ledger: [...rows("repository"), { version: "040_later", checksum: "y" }], events: done }), "reconciled", "stays evidenced after later stages");
  assert.equal(state({ ledger: rows("repository"), events: done.slice(1) }), "unexpected");
  assert.equal(state({ ledger: rows("repository"), events: [...done, ...undone] }), "unexpected");
  assert.equal(state({ ledger: rows("repository"), events: done.map(e => ({ ...e, previous: "z" })) }), "unexpected");
  assert.equal(state({ events: done }), "unexpected", "events without the change");
  assert.equal(state({ ledger: [] }), "unexpected", "an empty database");
  assert.equal(state({ applied: applied.slice(1) }), "unexpected");
  assert.equal(state({ ledger: rows("recorded").map((r, i) => (i === 0 ? { ...r, checksum: expected[0].repository } : r)) }), "partial");
  assert.equal(state({ files: files.map((f, i) => (i === 0 ? { ...f, checksum: "edited" } : f)) }), "unexpected", "the migration file no longer matches the reviewed target");
});

test("[CR5] stage levels, ledger gaps and the schema reference", () => {
  assert.deepEqual(levelProblems("before", [C1_LEVEL]), []);
  assert.deepEqual(levelProblems("before", [C1_LEVEL, "042_fundamental_intelligence_foundation"]), [], "resuming inside the stage");
  assert.equal(levelProblems("before", ["038_forward_shadow_daily_backfill_throughput"]).length, 1);
  assert.equal(levelProblems("before", [C1_LEVEL, STAGE]).length, 1);
  assert.equal(levelProblems("before", []).length, 1);
  assert.deepEqual(levelProblems("after", [STAGE]), []);
  assert.equal(levelProblems("after", ["043_fundamental_surge_context"]).length, 1);
  const f = ["001_a", "002_b", "003_c"].map(version => ({ version, checksum: version, sql: "" })), row = (version, checksum = version) => ({ version, checksum });
  assert.deepEqual(unexpectedLedgerState([row("001_a"), row("002_b")], f), []);
  assert.deepEqual(unexpectedLedgerState([row("001_a"), row("003_c")], f), ["migration_gap:002_b"]);
  assert.deepEqual(unexpectedLedgerState([row("001_a", null)], f), ["checksum_not_recorded:001_a"]);
  assert.deepEqual(unexpectedLedgerState([row("001_a", null)], f, false), [], "a ledger from before the checksum column");
  assert.match(unexpectedLedgerState([row("001_a"), row("009_x")], f).join(), /unknown_applied_migration:009_x/u);
  const reference = loadReference();
  assert.equal(reference.base, C1_LEVEL);
  assert.equal(Object.keys(reference.changes).at(-1), STAGE);
  const last = expectedAt(reference, STAGE);
  assert.deepEqual(fingerprintProblems(last, last), []);
  const { ["table vie.scan_markets"]: gone, ...rest } = last;
  assert.ok(gone);
  assert.deepEqual(fingerprintProblems(last, { ...rest, "table vie.extra": "1", "table vie.scan_bars": "0" }).sort(), ["differs: table vie.scan_bars", "missing: table vie.scan_markets", "unexpected: table vie.extra"]);
});

/** The shell text of a workflow step, as GitHub runs it (bash -e). */
function stepScript(name) {
  const w = readFileSync(".github/workflows/spatium-production-database.yml", "utf8"), i = w.indexOf("- name: " + name);
  assert.ok(i > 0, name);
  const lines = w.slice(w.indexOf("run: |\n", i) + 7).split("\n"), end = lines.findIndex(l => l.trim() !== "" && !l.startsWith("          "));
  return lines.slice(0, end).map(l => l.slice(10)).join("\n");
}
const DAY = 86_400_000, ago = d => new Date(Date.now() - d * DAY).toISOString();
const goodRun = { id: 77, path: ".github/workflows/spatium-full-backup.yml", head_branch: "main", event: "workflow_dispatch", status: "completed", conclusion: "success", updated_at: ago(1) };
const goodArtifact = { name: "spatium-full-backup-77", created_at: ago(1), expired: false, size_in_bytes: 1000 };

test("[CR6] the workflow's own C1 step stops at the guard unless a qualifying A0′ run is named; M1's guard does the same", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "c1m1-"));
  try {
    const stub = path.join(dir, "github.mjs"), plan = path.join(dir, "plan.json"), script = stepScript("C1 state and guard (read-only)");
    writeFileSync(stub, `globalThis.fetch = async url => { const x = JSON.parse(process.env.FAKE_GITHUB); if (!url.startsWith("https://api.github.com/repos/o/r/actions/runs/")) throw new Error("unexpected " + url);
      return x.status ? new Response("{}", { status: x.status }) : Response.json(url.endsWith("/artifacts") ? { artifacts: x.artifacts } : x.run); };`);
    writeFileSync(plan, JSON.stringify({ plan: ["040_strategy_neutral_evaluations", STAGE] }));
    const base = { PATH: process.env.PATH, NODE_OPTIONS: "--import=" + stub, GITHUB_REPOSITORY: "o/r", GITHUB_REF: "refs/heads/main", OPERATION: "c1-apply", CONFIRM: C1_CONFIRM, BACKUP_RUN: "77", DATABASE_URL: "" };
    const github = x => ({ FAKE_GITHUB: JSON.stringify({ run: goodRun, artifacts: [goodArtifact], ...x }) });
    const c1 = extra => spawnSync("bash", ["-e", "-c", script], { encoding: "utf8", timeout: 30_000, env: { ...base, ...extra } });
    const m1 = extra => spawnSync(process.execPath, ["scripts/release/migrate-guard.mjs", "--through", STAGE, "--backup-run", extra.BACKUP_RUN ?? "77", "--plan", plan], { encoding: "utf8", timeout: 30_000, env: { ...base, ...extra } });

    const ok = c1(github({}));
    assert.match(ok.stdout, /migrate guard: C1, backup run 77 verified[\s\S]*DATABASE_URL is not set/u, "past the guard, the state check runs next");
    assert.equal(m1(github({})).status, 0);
    const refused = [
      ["no run id", { BACKUP_RUN: "", ...github({}) }, /must be the numeric id/u],
      ["an option instead of an id", { BACKUP_RUN: "--c1", ...github({}) }, /must be the numeric id/u],
      ["older than seven days", github({ run: { ...goodRun, updated_at: ago(7.01) }, artifacts: [{ ...goodArtifact, created_at: ago(7.01) }] }), /older than 7 days/u],
      ["an old artifact on a run that looks recent", github({ artifacts: [{ ...goodArtifact, created_at: ago(7.01) }] }), /artifact is older than 7 days/u],
      ["failed", github({ run: { ...goodRun, conclusion: "failure" } }), /did not succeed/u],
      ["rejected or skipped", github({ run: { ...goodRun, conclusion: "skipped" } }), /did not succeed/u],
      ["still running", github({ run: { ...goodRun, status: "in_progress", conclusion: null } }), /did not succeed/u],
      ["from a branch", github({ run: { ...goodRun, head_branch: "x" } }), /not dispatched from main/u],
      ["the daily backup", github({ run: { ...goodRun, path: ".github/workflows/spatium-production-database.yml" } }), /not a run of the one-off/u],
      ["artifact expired", github({ artifacts: [{ ...goodArtifact, expired: true }] }), /missing or expired/u],
      ["no artifact", github({ artifacts: [] }), /missing or expired/u],
      ["GitHub does not answer", github({ status: 500 }), /could not be checked/u]
    ];
    for (const [name, extra, message] of refused) for (const [stage, r] of [["C1", c1(extra)], ["M1", m1(extra)]]) {
      assert.notEqual(r.status, 0, stage + ": " + name);
      assert.match(r.stdout, message, stage + ": " + name);
      assert.doesNotMatch(r.stdout, /DATABASE_URL|verified/u, stage + ": nothing runs after the guard: " + name);
    }
    for (const extra of [{ CONFIRM: "yes" }, { GITHUB_REF: "refs/heads/feature" }]) {
      const r = c1({ ...github({}), ...extra });
      assert.notEqual(r.status, 0);
      assert.doesNotMatch(r.stdout, /DATABASE_URL|verified/u);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("[CR7] a guard started through a symbolic link still guards", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "c1m1-"));
  try {
    symlinkSync(process.cwd(), path.join(dir, "tree"));
    for (const args of [["migrate-guard.mjs", "--c1", "--confirm", "no", "--backup-run", "x"], ["c1.mjs", "check"], ["stage-preflight.mjs", "before", "--through", STAGE]]) {
      const r = spawnSync(process.execPath, [path.join(dir, "tree/scripts/release", args[0]), ...args.slice(1)], { encoding: "utf8", env: { PATH: process.env.PATH } });
      assert.equal(r.status, 1, args[0] + r.stdout + r.stderr);
      assert.match(r.stdout, /::error::/u, args[0]);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("[CR8] plan for M1 checks before the stage while anything is pending, and after it once all of it is applied", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "c1m1-"));
  try {
    writeFileSync(path.join(dir, "node"), `#!/bin/sh\necho "$*" >> "$LOG"\ncase "$*" in *--plan*) echo "$PLAN";; esac\n`);
    chmodSync(path.join(dir, "node"), 0o755);
    for (const [plan, phase] of [['{"plan":["043_x"]}', "before"], ['{"plan":[]}', "after"], ["", "before"]]) {
      const LOG = path.join(dir, "log"); writeFileSync(LOG, "");
      const r = spawnSync("bash", ["-e", "-c", stepScript("Migration plan and guard (read-only)")], { encoding: "utf8", env: { PATH: dir + ":" + process.env.PATH, LOG, PLAN: plan, OPERATION: "plan", THROUGH: STAGE, RUNNER_TEMP: dir, GITHUB_REF: "refs/heads/main" } });
      const calls = readFileSync(LOG, "utf8").trim().split("\n");
      assert.equal(r.status, 0, r.stderr);
      assert.equal(calls.at(-1), `scripts/release/stage-preflight.mjs ${phase} --through ${STAGE}`);
      assert.ok(calls.filter(c => c.includes("migrate")).every(c => c.includes("--plan true")), "plan applies nothing");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
