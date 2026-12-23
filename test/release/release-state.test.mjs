// Release state machine: every transition needs its evidence; nothing can be skipped; CI is not an approval.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { STATES, advance, credentialEnv, initRecord, verifyRecord } from "../../scripts/release/state.mjs";

const CAND = "c".repeat(40), PROD = "d".repeat(40);
const RUN = "https://github.com/example/repo/actions/runs/123";
const owner = what => ({ approver: "owner", approvedAt: "2026-12-22T10:00:00Z", statement: `I approve ${what} for this candidate` });
const EVIDENCE = {
  candidate_reviewed: { candidateCommit: CAND, pullRequest: "https://github.com/example/repo/pull/80", ciRun: RUN, ciConclusion: "success", review: owner("the code review") },
  deployment_protection_verified: { renderAutoDeploy: "checksPass", deployGuardOnMain: true, productionEnvironmentProtected: true, verifiedBy: "owner", method: "Render dashboard and GitHub environment settings, read only" },
  backup_verified: { coverage: "complete", encrypted: true, manifestSha256: "e".repeat(64), backupRun: RUN, restoreVerified: true, restoreEvidence: "restore on disposable PG17, row counts matched", takenAt: "2026-12-22T09:00:00Z", approval: owner("A0") },
  migration_history_reconciled: { ledgerVerdict: "ok", ledgerLatest: "039_volume_profile_baseline_ranges", reconciliation: "applied", reconciliationEvidence: "C1 run: 7 rows updated, verdict ok", approval: owner("C1") },
  migrations_validated: { validationRun: RUN, commit: CAND, result: "success" },
  migration_compatibility_confirmed: { validatorOk: true, validatorInputsSha256: "f".repeat(64), commit: CAND, acknowledged: ["migration_before_deploy_degraded:M3"], approval: owner("the acknowledged warnings") },
  application_deployment_authorized: { commit: CAND, migrationsApproved: ["M1", "M2", "M3"], rollbackTo: PROD, approval: owner("M1-M3 and the merge that deploys") },
  deployment_health_verified: { deployedCommit: CAND, productGate: "ready", workerSchema: "ok", checkedAt: "2026-12-22T12:00:00Z", checkedBy: "owner" },
  release_certified: { certificateSha256: "a".repeat(64), approval: owner("certification") }
};
const through = n => STATES.slice(0, n).reduce((r, s) => advance(r, s, EVIDENCE[s], { actor: "owner", at: "2026-12-22T12:00:00Z" }), initRecord({ candidate: CAND, production: PROD, createdAt: "2026-12-22T08:00:00Z" }));

test("a release with complete evidence reaches certified and verifies", () => {
  const r = through(9);
  assert.deepEqual(verifyRecord(r), { ok: true, problems: [], state: "release_certified", certified: true });
  assert.throws(() => advance(r, "release_certified", EVIDENCE.release_certified, { actor: "owner" }), /already certified/u);
});

test("prerequisites cannot be skipped: every out-of-order transition is refused", () => {
  for (let i = 0; i < STATES.length; i++) {
    const r = through(i);
    for (let j = 0; j < STATES.length; j++) {
      if (j === i) continue;
      assert.throws(() => advance(r, STATES[j], EVIDENCE[STATES[j]], { actor: "owner" }), /next state is|already certified/u, `${i} -> ${STATES[j]}`);
    }
  }
});

test("green CI is not production approval: approvals by automation or carrying a CI result are refused", () => {
  const r = through(6);
  for (const approver of ["github-actions", "github-actions[bot]", "ci", "claude", "renovate[bot]"]) {
    assert.throws(() => advance(r, "application_deployment_authorized", { ...EVIDENCE.application_deployment_authorized, approval: { ...owner("deploy"), approver } }, { actor: "owner" }), /automation/u, approver);
  }
  assert.throws(() => advance(r, "application_deployment_authorized", { ...EVIDENCE.application_deployment_authorized, approval: { ...owner("deploy"), ciRun: RUN } }, { actor: "owner" }), /CI result is evidence, not an approval/u);
  assert.throws(() => advance(r, "application_deployment_authorized", { ...EVIDENCE.application_deployment_authorized, approval: undefined }, { actor: "owner" }), /owner approval required/u);
});

test("each state rejects missing or contradictory evidence", () => {
  const cases = [
    [0, { ...EVIDENCE.candidate_reviewed, ciConclusion: "failure" }, /ciConclusion/u],
    [0, { ...EVIDENCE.candidate_reviewed, candidateCommit: "0".repeat(40) }, /differs from the record/u],
    [1, { ...EVIDENCE.deployment_protection_verified, renderAutoDeploy: "off" }, /renderAutoDeploy/u],
    [1, { ...EVIDENCE.deployment_protection_verified, deployGuardOnMain: false }, /deployGuardOnMain/u],
    [2, { ...EVIDENCE.backup_verified, coverage: "partial" }, /coverage/u],
    [2, { ...EVIDENCE.backup_verified, restoreVerified: false }, /restoreVerified/u],
    [3, { ...EVIDENCE.migration_history_reconciled, ledgerVerdict: "invalid" }, /ledgerVerdict/u],
    [4, { ...EVIDENCE.migrations_validated, commit: PROD }, /candidate commit/u],
    [5, { ...EVIDENCE.migration_compatibility_confirmed, validatorOk: false }, /validatorOk/u],
    [6, { ...EVIDENCE.application_deployment_authorized, commit: PROD }, /candidate commit/u],
    [7, { ...EVIDENCE.deployment_health_verified, productGate: "not_ready" }, /productGate/u],
    [7, { ...EVIDENCE.deployment_health_verified, deployedCommit: PROD }, /authorized candidate/u],
    [8, { ...EVIDENCE.release_certified, certificateSha256: "x" }, /certificateSha256/u]
  ];
  for (const [i, ev, re] of cases) assert.throws(() => advance(through(i), STATES[i], ev, { actor: "owner" }), re, STATES[i]);
  assert.throws(() => advance(through(0), STATES[0], EVIDENCE.candidate_reviewed, {}), /actor required/u);
});

test("the record is tamper-evident: editing, dropping or reordering entries breaks verification", () => {
  const r = through(5);
  const edited = structuredClone(r);
  edited.entries[2].evidence.coverage = "partial";
  assert.equal(verifyRecord(edited).ok, false);
  const quietly = structuredClone(r);
  quietly.entries[2].evidence.manifestSha256 = "0".repeat(64);
  assert.match(verifyRecord(quietly).problems.join(), /hash chain broken/u);
  const dropped = structuredClone(r);
  dropped.entries.splice(1, 1);
  assert.equal(verifyRecord(dropped).ok, false);
  assert.throws(() => advance(edited, STATES[5], EVIDENCE[STATES[5]], { actor: "owner" }), /does not verify/u);
});

test("the CLI never runs with production credentials in its environment, and records transitions", () => {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/release/state.mjs");
  const dir = mkdtempSync(path.join(tmpdir(), "release-record-"));
  const rec = path.join(dir, "record.json");
  const ev = path.join(dir, "ev.json");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => credentialEnv({ [k]: "x" }).length === 0));
  execFileSync(process.execPath, [cli, "init", rec, "--candidate", CAND, "--production", PROD], { env });
  writeFileSync(ev, JSON.stringify(EVIDENCE.candidate_reviewed));
  execFileSync(process.execPath, [cli, "advance", rec, "candidate_reviewed", "--evidence", ev, "--actor", "owner"], { env });
  assert.match(execFileSync(process.execPath, [cli, "verify", rec], { env, encoding: "utf8" }), /state candidate_reviewed; verifies/u);
  writeFileSync(ev, JSON.stringify(EVIDENCE.backup_verified));
  assert.throws(() => execFileSync(process.execPath, [cli, "advance", rec, "backup_verified", "--evidence", ev, "--actor", "owner"], { env, stdio: "pipe" }));
  const withSecret = { ...env, ["SPATIUM_" + "DATABASE_URL"]: "postgres://placeholder" };
  let status = 0;
  try { execFileSync(process.execPath, [cli, "verify", rec], { env: withSecret, stdio: "pipe" }); } catch (e) { status = e.status; }
  assert.equal(status, 2);
  assert.deepEqual(credentialEnv({ RENDER_API_KEY: "x", PATH: "/bin", SUPABASE_SERVICE_ROLE_KEY: "y" }).sort(), ["RENDER_API_KEY", "SUPABASE_SERVICE_ROLE_KEY"]);
});
