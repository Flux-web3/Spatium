#!/usr/bin/env node
// Release certificate (B28). Fails closed: the certificate is CERTIFIED only when every condition
// below holds for the exact commit; anything absent, unknown or unapproved is a blocker.
//
//   node scripts/release-certificate.mjs [--evidence <test-evidence.json>] [--out <file>] [--render render.yaml] [--approvals release/approvals.json]
//
// Conditions:
//   1. a clean working tree at a known commit;
//   2. the release gate passes, including the migration approval check (--deploy-migrations);
//   3. every migration after the production-applied one has an owner approval;
//   4. test evidence exists for this exact commit, the run completed, every step passed, and it is CI evidence, or the
//      owner has recorded that local evidence is accepted for this commit (a local run is not CI);
//   5. no research strategy is production-eligible and no unapproved strategy or source capability is on;
//   6. an owner release approval names this exact commit.
// Exit 0 only when CERTIFIED. The script never approves anything and never writes outside --out.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateGate } from "./release-gate.mjs";
import { checkMigrations } from "./check-migrations.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Pure decision. Every input is data; the function cannot reach a CERTIFIED verdict by default. */
export function certify({ commit, dirty, gate, migrations, approvals, evidence, registry, nowIso }) {
  const blockers = [];
  const block = (id, detail) => blockers.push({ id, detail });

  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/u.test(commit)) block("commit_unknown", "The exact commit could not be determined.");
  if (dirty !== false) block("working_tree_dirty", "Uncommitted changes: the certificate would not describe a reproducible commit.");

  if (gate === null || gate === undefined) block("release_gate_not_run", "The release gate result is missing.");
  else for (const c of gate.checks.filter(c => !c.pass)) block("gate:" + c.id, c.detail);

  const applied = approvals?.migrations?.productionApplied ?? null;
  const pending = applied === null ? migrations.map(m => m.version) : migrations.filter(m => m.version > applied).map(m => m.version);
  const approvedPending = new Set((approvals?.migrations?.pendingApprovedForProduction ?? []).filter(a => a.version && a.approver && a.date).map(a => a.version));
  const unapproved = pending.filter(v => !approvedPending.has(v));
  if (applied === null) block("production_migration_state_unknown", "release/approvals.json does not record the production migration level.");
  if (unapproved.length > 0) block("migrations_unapproved", unapproved.length + " migration(s) would reach production without owner approval: " + unapproved.join(", "));

  const steps = Array.isArray(evidence?.steps) ? evidence.steps : [];
  if (evidence === null || evidence === undefined) block("test_evidence_missing", "No test evidence file was supplied (run scripts/ci-local.sh or CI and pass --evidence).");
  else {
    if (evidence.commit !== commit) block("test_evidence_wrong_commit", "Evidence is for " + String(evidence.commit) + ", not " + String(commit) + ".");
    if (steps.length === 0) block("test_evidence_empty", "The evidence lists no test steps.");
    if (evidence.complete !== true) block("test_evidence_incomplete", "The test run did not reach its end (interrupted or failed); listed steps are not the whole suite.");
    for (const s of steps.filter(s => s.pass !== true)) block("test_failed:" + s.name, "Step did not pass.");
    if (evidence.class !== "ci") {
      const accepted = approvals?.release?.localEvidenceAcceptedFor === commit && typeof approvals?.release?.localEvidenceAcceptedBy === "string";
      if (!accepted) block("ci_evidence_absent", "Evidence class is '" + String(evidence.class) + "'. A local run is not CI; the owner must accept local evidence for this commit or CI must run.");
    }
  }

  const eligible = (registry ?? []).filter(e => e.productionEligible !== false).map(e => e.id);
  if (registry === null || registry === undefined) block("strategy_registry_unreadable", "The research registry could not be loaded.");
  else if (eligible.length > 0) block("strategy_production_eligible", "Registry entries marked production-eligible: " + eligible.join(", "));

  const release = approvals?.release ?? null;
  if (release === null || release.approvedCommit !== commit || typeof release.approvedBy !== "string" || release.approvedBy.trim() === "" || typeof release.approvedAt !== "string") {
    block("release_not_approved", "No owner release approval names commit " + String(commit) + " (release/approvals.json → release.approvedCommit, approvedBy, approvedAt).");
  }

  // Three independent approval tracks. Passing CI is not an owner release approval, and neither one approves applying
  // migrations to production. Each track is reported separately so no one can be read as implying another.
  const ids = new Set(blockers.map(b => b.id));
  const testBlocked = [...ids].some(id => id.startsWith("test_") || id === "ci_evidence_absent");
  const tracks = {
    ciEvidence: evidence === null || evidence === undefined ? "missing"
      : testBlocked ? "not_satisfied"
      : evidence.class === "ci" ? "ci_passed_for_commit" : "local_passed_owner_accepted",
    ownerReleaseApproval: ids.has("release_not_approved") ? "not_approved" : "approved_for_commit",
    productionMigrationApproval: applied === null ? "unknown"
      : pending.length === 0 ? "none_pending"
      : unapproved.length === 0 ? "all_pending_approved" : "not_approved (" + unapproved.length + " of " + pending.length + " pending)",
    note: "Independent: CI success is not owner approval, and owner release approval does not authorise production migrations, cleanup or VACUUM FULL."
  };

  return {
    certificate: "SPATIUM release certificate",
    verdict: blockers.length === 0 ? "CERTIFIED" : "NOT_CERTIFIED",
    generatedAt: nowIso,
    commit, dirty,
    tracks,
    migrationState: { productionApplied: applied, latestInRepository: migrations.at(-1)?.version ?? null, pending, unapproved },
    tests: evidence === null || evidence === undefined ? null
      : { class: evidence.class ?? null, complete: evidence.complete === true, commit: evidence.commit ?? null, startedAt: evidence.startedAt ?? null, finishedAt: evidence.finishedAt ?? null,
          steps: steps.map(s => ({ name: s.name, pass: s.pass === true })) },
    gate: gate === null || gate === undefined ? null : { pass: gate.pass, checks: gate.checks },
    approvals: { capabilities: (approvals?.capabilities ?? []).map(c => ({ id: c.id, approved: c.approved === true, status: c.status ?? null })), release },
    strategies: { registryEntries: registry?.length ?? null, productionEligible: eligible },
    blockers,
    note: "Local evidence is reported as local. This certificate is not a deployment and does not change production."
  };
}

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

async function main() {
  const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i < 0 ? dflt : process.argv[i + 1]; };
  const read = p => JSON.parse(readFileSync(path.resolve(ROOT, p), "utf8"));
  let commit = null, dirty = true;
  try { commit = git(["rev-parse", "HEAD"]); dirty = git(["status", "--porcelain"]) !== ""; } catch { /* stays unknown */ }
  let approvals = null;
  try { approvals = read(arg("--approvals", "release/approvals.json")); } catch { /* blocker below */ }
  let gate = null;
  try {
    gate = approvals === null ? null : evaluateGate({ renderText: readFileSync(path.resolve(ROOT, arg("--render", "render.yaml")), "utf8"), approvals, deployMigrations: true });
  } catch { gate = null; }
  let evidence = null;
  const evidencePath = arg("--evidence", undefined);
  if (evidencePath !== undefined) { try { evidence = read(evidencePath); } catch { evidence = { class: "unreadable", commit: null, steps: [] }; } }
  let registry = null;
  try { registry = (await import(path.join(ROOT, "packages/research/dist/index.js"))).RESEARCH_REGISTRY ?? null; } catch { registry = null; }
  const { migrations } = checkMigrations(ROOT);
  const cert = certify({ commit, dirty, gate, migrations, approvals, evidence, registry, nowIso: new Date().toISOString() });
  const text = JSON.stringify(cert, null, 2) + "\n";
  const out = arg("--out", undefined);
  if (out !== undefined) writeFileSync(path.resolve(process.cwd(), out), text);
  process.stdout.write(text);
  process.exitCode = cert.verdict === "CERTIFIED" ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
