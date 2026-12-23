import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { certify } from "../../scripts/release-certificate.mjs";
import { evaluateGate } from "../../scripts/release-gate.mjs";
import { checkMigrations } from "../../scripts/check-migrations.mjs";
import { RESEARCH_REGISTRY } from "../../packages/research/dist/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const real = JSON.parse(readFileSync(path.join(ROOT, "release/approvals.json"), "utf8"));
// The fixtures pin a state with pending migrations, so these tests hold before and after production reaches the latest level.
const LEVEL = "039_volume_profile_baseline_ranges";
const approvals = { ...real, migrations: { ...real.migrations, productionApplied: LEVEL, pendingApprovedForProduction: [] } };
const gateFor = o => evaluateGate({ recordedLevel: LEVEL, ...o });
const renderText = readFileSync(path.join(ROOT, "render.yaml"), "utf8");
const { migrations } = checkMigrations(ROOT);
const COMMIT = "a".repeat(40);
const ciEvidence = { class: "ci", complete: true, commit: COMMIT, steps: [{ name: "verify", pass: true }, { name: "postgres integration", pass: true }] };

/** The repository's real approvals, plus every owner decision a release needs (fixture, not a real approval). */
function fullyApproved() {
  const a = structuredClone(approvals);
  const pending = migrations.filter(m => m.version > a.migrations.productionApplied).map(m => m.version);
  a.migrations.pendingApprovedForProduction = pending.map(version => ({ version, approver: "fixture-owner", date: "2026-12-20" }));
  a.release = { approvedCommit: COMMIT, approvedBy: "fixture-owner", approvedAt: "2026-12-20T00:00:00Z" };
  return a;
}
const base = a => ({ commit: COMMIT, dirty: false, gate: gateFor({ renderText, approvals: a, deployMigrations: true }), migrations, approvals: a,
  evidence: ciEvidence, registry: RESEARCH_REGISTRY, nowIso: "2026-12-20T00:00:00.000Z" });
const ids = c => c.blockers.map(b => b.id.split(":")[0]);

test("[RC01] with every owner decision recorded, CI evidence for the commit and a clean tree, the certificate passes", () => {
  const c = certify(base(fullyApproved()));
  assert.deepEqual(c.blockers, []);
  assert.equal(c.verdict, "CERTIFIED");
  assert.equal(c.migrationState.unapproved.length, 0);
});

test("[RC02] each missing approval or condition alone blocks (fail closed)", () => {
  const a = fullyApproved();
  const cases = {
    release_not_approved: { approvals: { ...a, release: undefined } },
    migrations_unapproved: (() => { const b = structuredClone(a); b.migrations.pendingApprovedForProduction.pop(); return { approvals: b, gate: gateFor({ renderText, approvals: b, deployMigrations: true }) }; })(),
    ci_evidence_absent: { evidence: { ...ciEvidence, class: "local" } },
    test_evidence_missing: { evidence: null },
    test_evidence_wrong_commit: { evidence: { ...ciEvidence, commit: "b".repeat(40) } },
    test_evidence_incomplete: { evidence: { ...ciEvidence, complete: false } },
    test_failed: { evidence: { ...ciEvidence, steps: [...ciEvidence.steps, { name: "e2e", pass: false }] } },
    working_tree_dirty: { dirty: true },
    commit_unknown: { commit: null },
    release_gate_not_run: { gate: null },
    strategy_production_eligible: { registry: [...RESEARCH_REGISTRY, { id: "rogue", productionEligible: true }] },
    strategy_registry_unreadable: { registry: null },
  };
  for (const [expected, over] of Object.entries(cases)) {
    const c = certify({ ...base(a), ...over });
    assert.equal(c.verdict, "NOT_CERTIFIED", expected);
    assert.ok(ids(c).includes(expected), expected + " → " + JSON.stringify(ids(c)));
  }
});

test("[RC03] local evidence passes only with an owner acceptance that names this commit", () => {
  const a = fullyApproved();
  const local = { ...ciEvidence, class: "local" };
  assert.equal(certify({ ...base({ ...a, release: { ...a.release, localEvidenceAcceptedFor: "c".repeat(40), localEvidenceAcceptedBy: "owner" } }), evidence: local }).verdict, "NOT_CERTIFIED");
  assert.equal(certify({ ...base({ ...a, release: { ...a.release, localEvidenceAcceptedFor: COMMIT, localEvidenceAcceptedBy: "owner" } }), evidence: local }).verdict, "CERTIFIED");
  assert.equal(certify({ ...base(a), evidence: local }).tests.class, "local", "the class is reported as given, never upgraded");
});

test("[RC04] a capability switched on without approval blocks through the gate", () => {
  const on = renderText.replace(/(key:\s*SPATIUM_STRATEGY_ENGINE_ENABLED\s*\n\s*value:\s*)"?false"?/u, '$1"true"');
  assert.notEqual(on, renderText, "fixture edit applied");
  const a = fullyApproved();
  const c = certify({ ...base(a), gate: gateFor({ renderText: on, approvals: a, deployMigrations: true }) });
  assert.equal(c.verdict, "NOT_CERTIFIED");
  assert.ok(c.blockers.some(b => b.id.startsWith("gate:capability:")), JSON.stringify(c.blockers));
});

test("[RC05] the CLI on the real repository today is NOT_CERTIFIED and names the real blockers", () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/release-certificate.mjs")], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 1);
  const c = JSON.parse(r.stdout);
  assert.equal(c.verdict, "NOT_CERTIFIED");
  assert.equal(c.commit, execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim());
  for (const id of ["release_not_approved", "test_evidence_missing"]) assert.ok(ids(c).includes(id), id);
  const pending = migrations.some(m => m.version > real.migrations.productionApplied);
  assert.equal(ids(c).includes("migrations_unapproved"), pending, "blocked for as long as a shipped migration is not on production");
});

test("[RC06] once every migration is applied and recorded, only the owner's release approval and CI evidence remain", () => {
  const a = fullyApproved();
  const latest = migrations.at(-1).version;
  a.migrations = { ...a.migrations, productionApplied: latest, pendingApprovedForProduction: [] };
  const at = over => certify({ ...base(a), gate: evaluateGate({ renderText, approvals: a, deployMigrations: true, recordedLevel: latest }), ...over });
  assert.equal(at({}).verdict, "CERTIFIED");
  assert.equal(at({}).tracks.productionMigrationApproval, "none_pending");
  assert.deepEqual(ids(at({ approvals: { ...a, release: undefined } })), ["release_not_approved"]);
  const mismatch = evaluateGate({ renderText, approvals: a, recordedLevel: LEVEL });
  assert.equal(mismatch.checks.find(c => c.id === "migrations:recorded_level").pass, false, "approvals ahead of the ledger record");
});

test("[RC-TRACKS] CI success, owner release approval and production-migration approval are reported as independent tracks", () => {
  const a = fullyApproved();
  const all = certify(base(a));
  assert.equal(all.tracks.ciEvidence, "ci_passed_for_commit");
  assert.equal(all.tracks.ownerReleaseApproval, "approved_for_commit");
  assert.equal(all.tracks.productionMigrationApproval, "all_pending_approved");
  // CI green alone: neither the release nor any migration is approved.
  const b = structuredClone(a); b.migrations.pendingApprovedForProduction = []; delete b.release;
  const ciOnly = certify({ ...base(b), gate: gateFor({ renderText, approvals: b, deployMigrations: true }) });
  assert.equal(ciOnly.verdict, "NOT_CERTIFIED");
  assert.equal(ciOnly.tracks.ciEvidence, "ci_passed_for_commit");
  assert.equal(ciOnly.tracks.ownerReleaseApproval, "not_approved");
  assert.match(ciOnly.tracks.productionMigrationApproval, /^not_approved \(/u);
  // Owner release approval without migration approvals still leaves the migration track unapproved.
  const c = structuredClone(a); c.migrations.pendingApprovedForProduction = [];
  const releaseOnly = certify({ ...base(c), gate: gateFor({ renderText, approvals: c, deployMigrations: true }) });
  assert.equal(releaseOnly.tracks.ownerReleaseApproval, "approved_for_commit");
  assert.match(releaseOnly.tracks.productionMigrationApproval, /^not_approved/u);
  assert.equal(certify({ ...base(a), evidence: null }).tracks.ciEvidence, "missing");
});
