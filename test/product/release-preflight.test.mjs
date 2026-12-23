// Production preflight (scripts/release/preflight.mjs): every required check must PASS before A0′; missing, stale,
// unsourced or future-dated evidence is BLOCKED, never PASS; a contrary observation is FAIL. Deterministic: no network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { test } from "node:test";
import { evaluate, REPO_CHECKS, LIVE_CHECKS, STAGES, CONFIRM_PHRASE } from "../../scripts/release/preflight.mjs";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const fresh = "2026-12-23T11:00:00Z";

// The repository as it will be once PRs #82, #84, #83 and #85 are on main: PR #82's files from this tree, PR #84's
// workflow shape and PR #85's files synthesised (they live on other branches).
const RENDER_ON = `services:\n  - type: web\n    name: spatium\n    autoDeployTrigger: checksPass\n    healthCheckPath: /api/app/v1/health\n`;
const DAILY_OK = `name: db\non:\n  workflow_dispatch:\n    inputs:\n      operation:\n        type: choice\n\npermissions:\n  contents: read\njobs:\n  x:\n    steps:\n      - run: node scripts/ops/backup-run-summary.mjs a\n      - run: node scripts/ops/encrypt-backup-sidecars.mjs "$dir"\n      - run: node scripts/release/migrate-guard.mjs --to x\n`;
const CI_OK = "jobs:\n  deploy-guard:\n    steps:\n      - run: node scripts/release/deploy-guard.mjs --verify-evidence $MODE\n";
const BRIDGE = { ".github/workflows/ci.yml": CI_OK, "apps/product/src/runtime.ts": "// no gate\n", ...Object.fromEntries(["scripts/release/deploy-guard.mjs",
  "scripts/release/migrate-guard.mjs", "release/production-ledger.json", "packages/persistence/src/candle-source.ts", "db/migrations/051_product_schema_status.up.sql"].map(f => [f, "x"])) };
const disk = p => existsSync(p) ? readFileSync(p) : null;
function repoWith(overrides = {}) {
  const files = { "render.yaml": RENDER_ON, ".github/workflows/spatium-production-database.yml": DAILY_OK, "scripts/ops/encrypt-backup-sidecars.mjs": "//", ...BRIDGE, ...overrides };
  const get = p => (p in files ? (files[p] === null ? null : Buffer.from(files[p])) : disk(p));
  return { read: p => get(p)?.toString("utf8") ?? null, readBuffer: get, fileTime: () => "2026-12-23T08:00:00Z" };
}
function evidence(over = {}) {
  const o = (value, extra = {}) => ({ value, observedAt: fresh, source: "test fixture", ...extra });
  return { observations: {
    "render.service": o({ autoDeploy: "yes", autoDeployTrigger: "checksPass", healthCheckPath: "/api/app/v1/health", suspended: "suspended", suspenders: ["billing"] }),
    "render.blueprint": o({ autoSync: true, branch: "main", path: "render.yaml", status: "in_sync", lastSync: "2026-12-23T08:00:05Z" }),
    "github.environment": o({ requiredReviewers: 1, adminsCanBypass: false, deploymentBranches: ["main"] }),
    "github.secrets": o({ SPATIUM_DATABASE_URL: true, SPATIUM_BACKUP_KEY_PRODUCTION: true }),
    "github.databaseUrl": o({ hostKind: "session_pooler", port: 5432, projectRef: "xvlahjereqrwamjhnqhc", sslmode: false }, { attestedBy: "owner" }),
    "github.backupKey": o({ base64Bytes: 32, offlineCopy: true }, { attestedBy: "owner" }),
    "supabase.ledger": o({ count: 39, latest: "039_volume_profile_baseline_ranges", otherMatching: 32, driftMatchingC1From: 7, unknown: 0 }),
    "supabase.size": o({ bytes: 758789811 }),
    ...over
  } };
}
const byId = (r, id) => r.results.find(x => x.id === id);

test("all controls in place and freshly evidenced: READY", () => {
  const r = evaluate({ repo: repoWith(), evidence: evidence(), now: NOW });
  assert.deepEqual(r.results.filter(x => x.required && x.status !== "PASS").map(x => x.id + ": " + x.detail), []);
  assert.equal(r.verdict, "READY");
});

test("every stage requirement names a real check, and every live check is required or informational", () => {
  const ids = new Set([...REPO_CHECKS, ...LIVE_CHECKS].map(c => c.id));
  for (const id of STAGES.A0.requires) assert.ok(ids.has(id), id);
  for (const c of LIVE_CHECKS) assert.ok(c.informational || STAGES.A0.requires.includes(c.id), c.id + " is neither required nor informational");
});

test("today's main (no #82/#84/#85): repository checks FAIL with the PR that fixes each", () => {
  const main = repoWith({
    "scripts/release/deploy-guard.mjs": null,
    ".github/workflows/spatium-production-database.yml": DAILY_OK.replace("  workflow_dispatch:", "  workflow_dispatch:\n  schedule:\n    - cron: \"17 3 * * *\"").replace(/.*encrypt-backup-sidecars.*\n/u, ""),
    "scripts/ops/encrypt-backup-sidecars.mjs": null,
    ".github/workflows/spatium-full-backup.yml": null,
    "scripts/ops/full-backup-oneoff.mjs": null,
    "docs/release/sql/c1-reconcile-019-025.sql": null
  });
  const r = evaluate({ repo: main, evidence: evidence(), now: NOW });
  for (const id of ["repo.bridge_release", "repo.daily_backup_unscheduled", "repo.daily_backup_sidecars_encrypted", "repo.a0_workflow", "repo.a0_script", "repo.c1_sql"]) {
    assert.equal(byId(r, id).status, "FAIL", id);
  }
  assert.equal(r.verdict, "NOT READY (FAIL)");
});

test("live contrary observations FAIL: auto-deploy off or not behind CI, transaction pooler, direct host, no reviewer, drifted ledger", () => {
  const cases = [
    ["render.service", { autoDeploy: "no", autoDeployTrigger: "off", healthCheckPath: "/api/app/v1/health" }, "live.render_auto_deploy_on"],
    ["render.service", { autoDeploy: "yes", autoDeployTrigger: "commit", healthCheckPath: "/api/app/v1/health" }, "live.render_auto_deploy_on"],
    ["render.service", { autoDeploy: "yes", autoDeployTrigger: "checksPass", healthCheckPath: "/healthz" }, "live.render_health_path"],
    ["render.blueprint", { autoSync: true, branch: "main", path: "render.yaml", status: "in_sync", lastSync: "2026-12-23T07:59:00Z" }, "live.render_blueprint_durable"],
    ["render.blueprint", { autoSync: false, branch: "main", path: "render.yaml", status: "paused", lastSync: "2026-12-23T09:00:00Z" }, "live.render_blueprint_durable"],
    ["github.databaseUrl", { hostKind: "session_pooler", port: 6543, projectRef: "xvlahjereqrwamjhnqhc" }, "live.github_database_url_shape"],
    ["github.databaseUrl", { hostKind: "direct", port: 5432, projectRef: "xvlahjereqrwamjhnqhc" }, "live.github_database_url_shape"],
    ["github.environment", { requiredReviewers: 0 }, "live.github_environment_reviewer"],
    ["github.environment", { requiredReviewers: 0, adminsCanBypass: false, deploymentBranches: ["main"], ownerAcceptedNoReviewer: { by: "owner", at: "2026-12-23", statement: "Accepted before the gate required one." } }, "live.github_environment_reviewer"],
    ["github.environment", { requiredReviewers: 1, deploymentBranches: ["main"] }, "live.github_environment_reviewer"],
    ["github.environment", { requiredReviewers: 1, adminsCanBypass: true, deploymentBranches: ["main"] }, "live.github_environment_reviewer"],
    ["github.environment", { requiredReviewers: 1, adminsCanBypass: false }, "live.github_environment_reviewer"],
    ["github.environment", { requiredReviewers: 1, adminsCanBypass: false, deploymentBranches: ["main", "release/*"] }, "live.github_environment_reviewer"],
    ["github.backupKey", { base64Bytes: 32, offlineCopy: false }, "live.github_backup_key_format"],
    ["github.secrets", { SPATIUM_DATABASE_URL: true }, "live.github_secrets_present"],
    ["supabase.ledger", { count: 39, latest: "039_volume_profile_baseline_ranges", otherMatching: 32, driftMatchingC1From: 6, unknown: 0 }, "live.db_ledger_precondition"],
    ["supabase.ledger", { count: 40, latest: "040_x", otherMatching: 32, driftMatchingC1From: 7, unknown: 1 }, "live.db_ledger_precondition"]
  ];
  for (const [key, value, id] of cases) {
    const r = evaluate({ repo: repoWith(), evidence: evidence({ [key]: { value, observedAt: fresh, source: "t" } }), now: NOW });
    assert.equal(byId(r, id).status, "FAIL", id + " with " + JSON.stringify(value));
    assert.equal(r.verdict, "NOT READY (FAIL)");
  }
});

test("auto-deploy stays on and behind CI in render.yaml; the bridge must be complete and PR #80 not merged yet", () => {
  const run = (id, over) => REPO_CHECKS.find(c => c.id === id).run(repoWith(over)).status;
  const y = "repo.render_auto_deploy_after_checks", b = "repo.bridge_release";
  assert.equal(run(y, {}), "PASS");
  for (const t of ['"off"', "off", "commit"]) assert.equal(run(y, { "render.yaml": RENDER_ON.replace("checksPass", t) }), "FAIL", t);
  assert.equal(run(y, { "render.yaml": RENDER_ON + "    preDeployCommand: node apps/worker/dist/admin.js migrate\n" }), "FAIL");
  assert.equal(run(b, {}), "PASS");
  for (const f of Object.keys(BRIDGE).filter(f => f !== "apps/product/src/runtime.ts")) assert.equal(run(b, { [f]: null }), "FAIL", f);
  assert.equal(run(b, { ".github/workflows/ci.yml": CI_OK + "        continue-on-error: true\n" }), "FAIL");
  assert.equal(run(b, { "apps/product/src/runtime.ts": "const g = new SchemaGate({});" }), "FAIL", "PR #80 merged before the migrations");
});

test("missing, stale, future-dated or unsourced evidence is BLOCKED, never PASS", () => {
  const base = evidence();
  const variants = {
    missing: (() => { const e = evidence(); delete e.observations["github.databaseUrl"]; return e; })(),
    stale: evidence({ "github.databaseUrl": { ...base.observations["github.databaseUrl"], observedAt: "2026-12-21T11:00:00Z" } }),
    future: evidence({ "github.databaseUrl": { ...base.observations["github.databaseUrl"], observedAt: "2026-12-24T11:00:00Z" } }),
    unsourced: evidence({ "github.databaseUrl": { ...base.observations["github.databaseUrl"], source: "" } }),
    undated: evidence({ "github.databaseUrl": { ...base.observations["github.databaseUrl"], observedAt: "yesterday" } })
  };
  for (const [name, ev] of Object.entries(variants)) {
    const r = evaluate({ repo: repoWith(), evidence: ev, now: NOW });
    assert.equal(byId(r, "live.github_database_url_shape").status, "BLOCKED", name);
    assert.equal(r.verdict, "NOT READY (BLOCKED)", name);
  }
  assert.equal(evaluate({ repo: repoWith(), evidence: {}, now: NOW }).verdict, "NOT READY (BLOCKED)");
});

test("A0′ workflow check refuses weakened variants of the real workflow", () => {
  const real = readFileSync(".github/workflows/spatium-full-backup.yml", "utf8");
  assert.equal(REPO_CHECKS.find(c => c.id === "repo.a0_workflow").run(repoWith()).status, "PASS");
  const weakened = [
    ["extra push trigger", real.replace("on:\n  workflow_dispatch:", "on:\n  push:\n  workflow_dispatch:")],
    ["schedule", real.replace("on:\n  workflow_dispatch:", "on:\n  schedule:\n    - cron: '0 0 * * *'\n  workflow_dispatch:")],
    ["phrase removed", real.replace(" && inputs.confirm == '" + CONFIRM_PHRASE + "'", "")],
    ["any branch", real.replace("github.ref == 'refs/heads/main' && ", "")],
    ["no environment", real.replace("    environment: spatium-production\n", "")],
    ["write token", real.replace("permissions:\n  contents: read", "permissions:\n  contents: write")],
    ["plaintext allowed", real.replace("SPATIUM-BACKUP-1", "")],
    ["extra secret", real.replace("${{ secrets.SPATIUM_BACKUP_KEY_PRODUCTION }}\n        run: node", "${{ secrets.SPATIUM_BACKUP_KEY_PRODUCTION }}\n          X: ${{ secrets.RENDER_API_KEY }}\n        run: node")]
  ];
  for (const [name, text] of weakened) {
    assert.notEqual(text, real, name + ": fixture must change the workflow");
    const r = REPO_CHECKS.find(c => c.id === "repo.a0_workflow").run(repoWith({ ".github/workflows/spatium-full-backup.yml": text }));
    assert.equal(r.status, "FAIL", name);
  }
});

test("C1 check binds every target checksum to the migration file at the ref", () => {
  const c1 = REPO_CHECKS.find(c => c.id === "repo.c1_sql");
  assert.equal(c1.run(repoWith()).status, "PASS");
  const edited = readFileSync("db/migrations/021_user_volume_alert_controls.up.sql", "utf8") + "\n-- edited\n";
  const r = c1.run(repoWith({ "db/migrations/021_user_volume_alert_controls.up.sql": edited }));
  assert.equal(r.status, "FAIL");
  assert.match(r.detail, /021_user_volume_alert_controls/u);
  const sql = readFileSync("docs/release/sql/c1-reconcile-019-025.sql", "utf8");
  const sixRows = sql.replace(/\s*\('025_volume_surge_thread_history'[^)]*\)/u, "");
  assert.equal(c1.run(repoWith({ "docs/release/sql/c1-reconcile-019-025.sql": sixRows })).status, "FAIL");
});

test("CLI against this checkout: refuses to report READY without evidence, and never needs a network", () => {
  const out = spawnSync(process.execPath, ["scripts/release/preflight.mjs", "--ref", "HEAD", "--json"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(out.status, 1, out.stderr);
  const report = JSON.parse(out.stdout);
  assert.equal(report.stage, "A0");
  assert.match(report.verdict, /^NOT READY/u);
  assert.equal(report.results.find(x => x.id === "repo.a0_workflow").status, "PASS", "PR #82's own workflow passes on its branch");
  for (const r of report.results.filter(x => x.kind === "live")) assert.equal(r.status, "BLOCKED", r.id);
});
