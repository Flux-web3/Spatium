// C1 and M1 release controls that need no database: which target may be written from where, the workflow wiring, and
// the C1 classification. The behaviour on PostgreSQL is in test/integration/release-c1-m1.integration.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PRODUCTION_PROJECT_REF, describeReleaseTarget, releaseWriteProblems, unexpectedLedgerState } from "../../packages/persistence/dist/index.js";
import { C1_LEVEL, c1Rows, classifyC1 } from "../../scripts/release/c1.mjs";
import { connectionProblems } from "../../scripts/release/lib/database.mjs";
import { expectedAt, fingerprintProblems, loadReference } from "../../scripts/release/lib/schema-fingerprint.mjs";
import { C1_CONFIRM, STAGES, confirmProblems } from "../../scripts/release/migrate-guard.mjs";
import { STAGE, levelProblems } from "../../scripts/release/stage-preflight.mjs";

const REF = PRODUCTION_PROJECT_REF, POOL = "aws-0-eu-central-1.pooler.supabase.com";
const PROD = `postgresql://postgres.${REF}:pw@${POOL}:5432/postgres`;
const WORKFLOW = { SPATIUM_ENVIRONMENT: "production", GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main" };
const LOCAL = "postgres://u:p@127.0.0.1:5432/x";

test("[CR1] production is written only from the workflow on main, over a session connection", () => {
  assert.deepEqual(releaseWriteProblems(PROD, WORKFLOW), []);
  assert.deepEqual(releaseWriteProblems(`postgresql://postgres:pw@db.${REF}.supabase.co:5432/postgres`, WORKFLOW), []);
  assert.match(releaseWriteProblems(PROD, {}).join(), /SPATIUM_ENVIRONMENT is not production.*only from the database workflow/u, "a laptop with the production URL");
  for (const [k, value] of [["GITHUB_REF", "refs/heads/feature"], ["GITHUB_EVENT_NAME", "push"], ["GITHUB_ACTIONS", undefined]]) {
    assert.match(releaseWriteProblems(PROD, { ...WORKFLOW, [k]: value }).join(), /only from the database workflow/u, k);
  }
  assert.match(releaseWriteProblems(PROD.replace(":5432", ":6543"), WORKFLOW).join(), /transaction pooler/u);
  assert.match(releaseWriteProblems(PROD.replace(REF, "a".repeat(20)), WORKFLOW).join(), /not Supabase project/u);
  assert.match(releaseWriteProblems(LOCAL, WORKFLOW).join(), /not the production Supabase project/u, "the workflow cannot 'succeed' against another database");
  assert.match(releaseWriteProblems(LOCAL + "?host=" + POOL, WORKFLOW).join(), /not the production/u);
  assert.equal(describeReleaseTarget(LOCAL + "?host=" + POOL).kind, "other", "a host override is not taken for local");
  assert.deepEqual(releaseWriteProblems(LOCAL, {}), []);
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
    [["scripts/release/stage-preflight.mjs", "before", "--through", STAGES[1]], {}, /usage/u]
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
  const w = readFileSync(".github/workflows/spatium-database.yml", "utf8");
  const step = name => { const i = w.indexOf("- name: " + name); assert.ok(i > 0, name); return w.slice(i, w.indexOf("\n      - name:", i + 1)); };
  const guard = step("C1 state and guard (read-only)"), apply = step("Apply C1");
  const order = ["refs/heads/main", 'migrate-guard.mjs --c1 --confirm "$CONFIRM" --backup-run "$BACKUP_RUN"', "c1.mjs check"].map(s => guard.indexOf(s));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], order.join());
  assert.match(apply, /if: env\.OPERATION == 'c1-apply'\n\s+run: node scripts\/release\/c1\.mjs apply/u);
  assert.equal(w.match(/c1\.mjs apply/gu).length, 1);
  assert.ok(w.indexOf("Apply C1") > w.indexOf("C1 state and guard"));
  // M1: preflight after the backup guard and before the stage; postcheck after it.
  const at = ["migrate-guard.mjs --through", "stage-preflight.mjs before --through \"$THROUGH\"; fi\n\n", "Apply the approved stage", "stage-preflight.mjs after --through " + STAGE].map(s => w.indexOf(s));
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
