// Merge/auto-deploy guard and staged migrate guard: deterministic, with negative controls.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { describeTree, evaluateDeploy, evidenceRunProblems, ledgerProblems, migrateRunTitle } from "../../scripts/release/deploy-guard.mjs";
import { COMMIT_HEADER, BACKUP_WORKFLOW, LIVE_READER_STAGE, READER_FILE, STAGES, backupProblems, liveProblems, readLive, stageProblems } from "../../scripts/release/migrate-guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = p => readFileSync(path.join(ROOT, p), "utf8");
const codes = r => r.problems.map(p => p.code).sort();
const HERE = describeTree(ROOT);
const V = n => HERE.shipped.find(v => v.startsWith(n));
const RUN = "https://github.com/acme/app/actions/runs/123";
const at = (n, over = {}) => ({ latest: V(n), checksumDrift: [], evidenceRun: n > "039" ? RUN : null, ...over });
const RENDER = { trigger: "checksPass", healthCheckPath: "/api/app/v1/health", dockerCommand: "node apps/product/dist/main.js", preDeployCommand: null, plan: "free" };
const OLD = { shipped: HERE.shipped.filter(v => v <= V("039")), schemaGate: false, resolvedReader: false, migratesAtStart: false, render: RENDER };
const BRIDGE = { ...OLD, shipped: HERE.shipped, resolvedReader: true };
const CANDIDATE = { ...BRIDGE, schemaGate: true };

test("[DG1] a gated release may deploy only when every migration it ships is applied", () => {
  for (const n of ["039", "040", "044", "045", "046", "050", "051"]) assert.deepEqual(codes(evaluateDeploy({ tree: CANDIDATE, ledger: at(n) })), ["deploy_before_migration"], n);
  assert.deepEqual(codes(evaluateDeploy({ tree: CANDIDATE, ledger: at("052") })), []);
  assert.deepEqual(codes(evaluateDeploy({ tree: CANDIDATE, ledger: at("039", { checksumDrift: ["019"] }) })), ["deploy_before_migration", "deploy_with_ledger_drift"]);
});

test("[DG2] the bridge release may deploy at every level, drift or not", () => {
  for (const v of HERE.shipped.filter(x => x >= V("039"))) assert.deepEqual(codes(evaluateDeploy({ tree: BRIDGE, ledger: at(v.slice(0, 3)) })), [], v);
  assert.deepEqual(codes(evaluateDeploy({ tree: BRIDGE, ledger: at("039", { checksumDrift: ["019"] }) })), []);
});

test("[DG3] negative control: the pre-bridge tree is refused once migrations are applied (a revert past the bridge)", () => {
  assert.deepEqual(codes(evaluateDeploy({ tree: OLD, ledger: at("039") })), []);
  assert.deepEqual(codes(evaluateDeploy({ tree: OLD, ledger: at("044") })), ["tree_missing_applied_migration"]);
  assert.deepEqual(codes(evaluateDeploy({ tree: OLD, ledger: at("046") })), ["reader_predates_046", "tree_missing_applied_migration"]);
});

test("[DG4] Render settings: auto-deploy stays on and behind CI; nothing in a deploy can migrate", () => {
  const on = r => codes(evaluateDeploy({ tree: { ...BRIDGE, ...r }, ledger: at("039") }));
  for (const trigger of ["off", "commit", null]) assert.deepEqual(on({ render: { ...RENDER, trigger } }), ["auto_deploy_trigger_changed"]);
  assert.deepEqual(on({ render: { ...RENDER, healthCheckPath: "/livez" } }), ["health_check_changed"]);
  assert.deepEqual(on({ render: { ...RENDER, plan: "starter" } }), ["plan_changed"]);
  assert.deepEqual(on({ render: { ...RENDER, preDeployCommand: "node apps/worker/dist/admin.js migrate" } }), ["deploy_could_migrate"]);
  assert.deepEqual(on({ render: { ...RENDER, dockerCommand: "sh -c 'migrate && start'" } }), ["deploy_could_migrate"]);
  assert.deepEqual(on({ migratesAtStart: true }), ["deploy_could_migrate"]);
});

test("[DG5] the recorded level needs the run that applied it", () => {
  assert.deepEqual(ledgerProblems(at("051", { evidenceRun: null }), HERE.shipped).map(p => p.code), ["ledger_record_without_evidence"]);
  assert.deepEqual(ledgerProblems(at("051", { checksumDrift: ["019"] }), HERE.shipped).map(p => p.code), ["ledger_record_contradictory"]);
  assert.deepEqual(ledgerProblems({ latest: "latest" }, HERE.shipped).map(p => p.code), ["ledger_record_invalid"]);
  const run = { id: 123, path: ".github/workflows/spatium-production-database.yml", event: "workflow_dispatch", head_branch: "main", status: "completed", conclusion: "success", display_title: migrateRunTitle(V("051")) };
  assert.deepEqual(evidenceRunProblems(run, at("051"), "Acme/App"), []);
  for (const [bad, why] of [[{ display_title: migrateRunTitle(V("046")) }, "another stage"], [{ conclusion: "failure" }, "failed"], [{ head_branch: "x" }, "branch"], [{ path: ".github/workflows/ci.yml" }, "workflow"], [{ id: 9 }, "id"]]) {
    assert.equal(evidenceRunProblems({ ...run, ...bad }, at("051"), "acme/app").length, 1, why);
  }
  assert.equal(evidenceRunProblems(run, at("051"), "other/repo").length, 1);
});

test("[DG6] tree facts come from the code: this tree now, and copies with the relevant code changed", () => {
  assert.equal(HERE.resolvedReader, true);
  assert.equal(HERE.migratesAtStart, false);
  assert.deepEqual(HERE.render, RENDER);
  const dir = mkdtempSync(path.join(os.tmpdir(), "dg-"));
  try {
    for (const p of ["db/migrations", "apps/product/src", "packages/persistence/src", "render.yaml"]) { mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); cpSync(path.join(ROOT, p), path.join(dir, p), { recursive: true }); }
    assert.deepEqual(describeTree(dir), HERE);
    writeFileSync(path.join(dir, "apps/product/src/zz-note.ts"), "// new SchemaGate( applyMigrations in a comment changes nothing\n");
    assert.deepEqual(describeTree(dir), HERE);
    writeFileSync(path.join(dir, "apps/product/src/zz-note.ts"), "export const g = new SchemaGate({});\nexport { applyMigrations } from 'x';\n");
    assert.equal(describeTree(dir).schemaGate, true);
    assert.equal(describeTree(dir).migratesAtStart, true);
    const repo = path.join(dir, "packages/persistence/src/candle-repository.ts");
    writeFileSync(repo, readFileSync(repo, "utf8").replaceAll("candleReadRelation(", "stored("));
    assert.equal(describeTree(dir).resolvedReader, false);
    const y = path.join(dir, "render.yaml");
    writeFileSync(y, readFileSync(y, "utf8").replace("autoDeployTrigger: checksPass", 'autoDeployTrigger: "off"'));
    assert.equal(describeTree(dir).render.trigger, "off");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("[DG7] migrate guard: stages in order, one at a time", () => {
  const from = (a, b) => HERE.shipped.filter(v => v > V(a) && v <= V(b));
  assert.deepEqual(STAGES, [V("044"), V("046"), V("051"), V("052")]);
  assert.deepEqual(stageProblems(V("044"), from("039", "044")), []);
  assert.deepEqual(stageProblems(V("046"), from("044", "046")), []);
  assert.deepEqual(stageProblems(V("046"), from("045", "046")), [], "resume after a failure inside the stage");
  assert.deepEqual(stageProblems(V("051"), from("046", "051")), []);
  assert.deepEqual(stageProblems(V("052"), from("051", "052")), []);
  for (const [t, p] of [["046", from("039", "046")], ["051", from("039", "051")], ["051", from("045", "051")], ["052", from("050", "052")], ["052", from("039", "052")]]) assert.match(stageProblems(V(t), p)[0], /earlier stage/u);
  assert.match(stageProblems(V("050"), from("046", "050"))[0], /not an approved stage/u);
  assert.match(stageProblems("none", [])[0], /not an approved stage/u);
  assert.match(stageProblems(V("044"), [])[0], /already applied/u);
  assert.match(stageProblems(V("044"), null)[0], /could not be read/u);
});

test("[DG8] migrate guard: no migration without a recent, successful, restore-verified backup from main", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  const run = { id: 77, path: BACKUP_WORKFLOW, head_branch: "main", event: "workflow_dispatch", status: "completed", conclusion: "success", updated_at: "2026-12-24T10:00:00Z" };
  const art = [{ name: "spatium-full-backup-77", created_at: "2026-12-24T09:59:00Z", expired: false, size_in_bytes: 1000 }];
  assert.deepEqual(backupProblems(run, art, now), []);
  assert.match(backupProblems({ ...run, conclusion: "failure" }, art, now)[0], /did not succeed/u);
  assert.match(backupProblems({ ...run, conclusion: "skipped" }, art, now)[0], /did not succeed/u);
  assert.match(backupProblems({ ...run, updated_at: "2026-12-10T10:00:00Z" }, art, now)[0], /older/u);
  assert.match(backupProblems({ ...run, path: ".github/workflows/spatium-production-database.yml" }, art, now)[0], /not a run/u);
  assert.match(backupProblems({ ...run, head_branch: "x" }, art, now)[0], /main/u);
  assert.match(backupProblems(run, [{ ...art[0], expired: true }], now)[0], /missing or expired/u);
  assert.match(backupProblems(run, [{ ...art[0], size_in_bytes: 0 }], now)[0], /missing or expired/u);
  assert.match(backupProblems(run, [{ ...art[0], name: "spatium-backup-77" }], now)[0], /missing or expired/u, "another artifact is not the backup");
  // The run looks recent (its own time moved), the stored backup is not.
  assert.match(backupProblems(run, [{ ...art[0], created_at: "2026-12-10T10:00:00Z" }], now)[0], /artifact is older than 7 days/u);
  assert.match(backupProblems(run, [{ ...art[0], created_at: undefined }], now)[0], /artifact is older/u, "no creation time is not recent");
  assert.ok(backupProblems(undefined, undefined, now).length >= 4, "an unreadable run is refused");
});

test("[DG9] workflow wiring: guard before apply, main only, bounded lock, no unstaged migrate; CI enforces the guard on main", () => {
  const w = read(".github/workflows/spatium-production-database.yml");
  assert.ok(w.indexOf("migrate-guard.mjs") > 0 && w.indexOf("migrate-guard.mjs") < w.indexOf("Apply the approved stage"));
  const applies = [...w.matchAll(/admin\.js migrate[^\n]*/gu)].map(m => m[0]).filter(l => !l.includes("--plan true"));
  assert.deepEqual(applies, ['admin.js migrate --to "$THROUGH" --lock-timeout-ms 5000']);
  assert.match(w, /schema-status --allow-pending true\n\s+if \[ "\$OPERATION" = plan \]/u, "drift is refused before the plan");
  assert.match(w, /\[ "\$GITHUB_REF" = refs\/heads\/main \]/u);
  for (const s of STAGES) assert.ok(w.includes(s), s + " is a choice");
  assert.match(w, /^run-name: "SPATIUM database: /mu);
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /types: \[opened, synchronize, reopened, ready_for_review\]/u);
  assert.match(ci, /MODE: \$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.draft && '--report-only' \|\| '' \}\}\n\s+run: node scripts\/release\/deploy-guard\.mjs --verify-evidence \$MODE/u);
  assert.doesNotMatch(ci, /continue-on-error/u);
});

test("[DG11] 046 needs the bridge seen running: suspended, unidentified, foreign or pre-bridge images are refused", async () => {
  const commit = "c".repeat(40);
  assert.equal(LIVE_READER_STAGE, V("046"));
  assert.deepEqual(liveProblems({ status: 200, commit }, "identical", true), []);
  assert.deepEqual(liveProblems({ status: 200, commit }, "ahead", true), [], "main may have moved on");
  assert.match(liveProblems(null, null, false)[0], /did not answer/u, "suspended");
  assert.match(liveProblems({ status: 503, commit }, "identical", true)[0], /answered 503/u);
  assert.match(liveProblems({ status: 200, commit: null }, "identical", true)[0], /does not report its commit/u, "8801c02 sends no commit header");
  assert.match(liveProblems({ status: 200, commit }, "diverged", true)[0], /not part of main/u);
  assert.match(liveProblems({ status: 200, commit }, null, true)[0], /not part of main/u, "an unreadable answer is refused");
  assert.match(liveProblems({ status: 200, commit }, "ahead", false)[0], /046-safe reader/u);
  assert.ok(readdirSync(path.join(ROOT, path.dirname(READER_FILE))).includes(path.basename(READER_FILE)));
  // A sleeping instance answers after a retry; a suspended one never does.
  let n = 0;
  const waking = async () => { if (++n < 3) throw new Error("starting"); return { status: 200, headers: new Headers({ [COMMIT_HEADER]: commit }) }; };
  assert.deepEqual(await readLive("https://x.invalid", { waitMs: 0, fetchImpl: waking }), { status: 200, commit });
  assert.equal(await readLive("https://x.invalid", { waitMs: 0, fetchImpl: async () => { throw new Error("down"); } }), null);
});

test("[DG10] every down migration the rollback plan uses is shipped", () => {
  const files = new Set(readdirSync(path.join(ROOT, "db/migrations")));
  for (const v of HERE.shipped.filter(x => x > V("039"))) assert.ok(files.has(v + ".down.sql"), v);
});
