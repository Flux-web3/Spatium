#!/usr/bin/env node
// Release state machine and auditable release record (docs/release/RELEASE-STATE-MACHINE.md).
//
// A release moves through nine states in order. Each transition needs its own evidence; nothing can be
// skipped; green CI is evidence, never an approval; owner approvals are named people, never automation.
// The record is append-only and hash-chained, so editing or dropping an earlier entry is detected.
//
// This tool only reads and writes the record file. It never connects to a database, never applies a
// migration, never deploys, and refuses to run with production credentials in its environment.
//
//   node scripts/release/state.mjs init   <record.json> --candidate <sha> --production <sha>
//   node scripts/release/state.mjs advance <record.json> <state> --evidence <evidence.json> --actor <name>
//   node scripts/release/state.mjs verify <record.json>
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const STATES = [
  "candidate_reviewed",
  "deployment_protection_verified",
  "backup_verified",
  "migration_history_reconciled",
  "migrations_validated",
  "migration_compatibility_confirmed",
  "application_deployment_authorized",
  "deployment_health_verified",
  "release_certified"
];

const SHA = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const RUN_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+(\/job\/\d+)?$/u;
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/u;
const AUTOMATION = /^(ci|github-actions(\[bot\])?|dependabot(\[bot\])?|renovate(\[bot\])?|bot|automation|claude|.*\[bot\])$/iu;

const isText = (v, min = 10) => typeof v === "string" && v.trim().length >= min;
const isIso = v => typeof v === "string" && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d{2}-\d{2}T/u.test(v);

/** An owner approval: a named person, a time, an explicit statement of what is approved. */
function approvalProblems(a, what) {
  if (a === null || typeof a !== "object") return [`${what}: owner approval required`];
  const p = [];
  if (!isText(a.approver, 2)) p.push(`${what}: approver required`);
  else if (AUTOMATION.test(a.approver.trim())) p.push(`${what}: "${a.approver}" is automation; an approval must come from the owner`);
  if (!isIso(a.approvedAt)) p.push(`${what}: approvedAt (ISO time) required`);
  if (!isText(a.statement, 20)) p.push(`${what}: statement of what is approved required`);
  if (a.ci !== undefined || a.ciRun !== undefined) p.push(`${what}: a CI result is evidence, not an approval; record it separately`);
  return p;
}

/** Evidence each state requires, checked against the record so far. Returns a list of problems. */
export const REQUIREMENTS = {
  candidate_reviewed: (e, r) => [
    ...(SHA.test(e.candidateCommit ?? "") ? [] : ["candidateCommit (40 hex) required"]),
    ...(e.candidateCommit === r.candidate ? [] : ["candidateCommit differs from the record's candidate"]),
    ...(PR_URL.test(e.pullRequest ?? "") ? [] : ["pullRequest URL required"]),
    ...(RUN_URL.test(e.ciRun ?? "") ? [] : ["ciRun (GitHub Actions run URL for the candidate commit) required"]),
    ...(e.ciConclusion === "success" ? [] : ["ciConclusion must be success"]),
    ...approvalProblems(e.review, "review")
  ],
  deployment_protection_verified: e => [
    ...(e.renderAutoDeploy === "checksPass" ? [] : ["renderAutoDeploy must be verified as checksPass (it stays on; CI blocks unsafe commits)"]),
    ...(e.deployGuardOnMain === true ? [] : ["deployGuardOnMain must be verified (the deploy guard job runs on main)"]),
    ...(e.productionEnvironmentProtected === true ? [] : ["productionEnvironmentProtected must be verified (required reviewer on the production environment)"]),
    ...(isText(e.verifiedBy, 2) ? [] : ["verifiedBy required"]),
    ...(isText(e.method, 10) ? [] : ["method: how it was verified"])
  ],
  backup_verified: e => [
    ...(e.coverage === "complete" ? [] : ["coverage must be complete"]),
    ...(e.encrypted === true ? [] : ["encrypted must be true"]),
    ...(SHA256.test(e.manifestSha256 ?? "") ? [] : ["manifestSha256 required"]),
    ...(RUN_URL.test(e.backupRun ?? "") ? [] : ["backupRun URL required"]),
    ...(e.restoreVerified === true && isText(e.restoreEvidence, 10) ? [] : ["restoreVerified with restoreEvidence required"]),
    ...(isIso(e.takenAt) ? [] : ["takenAt required"]),
    ...approvalProblems(e.approval, "A0 approval")
  ],
  migration_history_reconciled: (e, r) => [
    ...(e.ledgerVerdict === "ok" ? [] : ["ledgerVerdict must be ok (no drift, no unknown versions)"]),
    ...(isText(e.ledgerLatest, 3) ? [] : ["ledgerLatest required"]),
    ...(e.reconciliation === "not_needed" || (e.reconciliation === "applied" && isText(e.reconciliationEvidence)) ? [] : ["reconciliation: not_needed, or applied with reconciliationEvidence"]),
    ...(e.reconciliation === "applied" ? approvalProblems(e.approval, "C1 approval") : []),
    ...(e.reconciliation === "applied" && !(r.evidence.backup_verified) ? ["C1 needs a verified backup first"] : [])
  ],
  migrations_validated: (e, r) => [
    ...(RUN_URL.test(e.validationRun ?? "") ? [] : ["validationRun URL (validate-migrations on PostgreSQL 17) required"]),
    ...(e.commit === r.candidate ? [] : ["validation must be for the candidate commit"]),
    ...(e.result === "success" ? [] : ["result must be success"])
  ],
  migration_compatibility_confirmed: (e, r) => [
    ...(e.validatorOk === true ? [] : ["validatorOk must be true (scripts/release/compat.mjs)"]),
    ...(SHA256.test(e.validatorInputsSha256 ?? "") ? [] : ["validatorInputsSha256 required"]),
    ...(e.commit === r.candidate ? [] : ["compatibility must be confirmed for the candidate commit"]),
    ...(Array.isArray(e.acknowledged) ? [] : ["acknowledged: the acknowledged warnings, listed"]),
    ...approvalProblems(e.approval, "compatibility acceptance")
  ],
  application_deployment_authorized: (e, r) => [
    ...(e.commit === r.candidate ? [] : ["authorization must name the candidate commit"]),
    ...(Array.isArray(e.migrationsApproved) ? [] : ["migrationsApproved: the migration steps approved, listed"]),
    ...(SHA.test(e.rollbackTo ?? "") ? [] : ["rollbackTo (40 hex) required"]),
    ...approvalProblems(e.approval, "deployment authorization")
  ],
  deployment_health_verified: (e, r) => [
    ...(e.deployedCommit === r.candidate ? [] : ["deployedCommit must equal the authorized candidate"]),
    ...(e.productGate === "ready" ? [] : ["productGate must be ready (/api/app/v1/health gate.status)"]),
    ...(e.workerSchema === "ok" ? [] : ["workerSchema must be ok"]),
    ...(isIso(e.checkedAt) ? [] : ["checkedAt required"]),
    ...(isText(e.checkedBy, 2) ? [] : ["checkedBy required"])
  ],
  release_certified: e => [
    ...(SHA256.test(e.certificateSha256 ?? "") ? [] : ["certificateSha256 required"]),
    ...approvalProblems(e.approval, "certification")
  ]
};

const canonical = v => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x));
const entryHash = (prev, body) => createHash("sha256").update(prev + "\n" + canonical(body)).digest("hex");

export function initRecord({ candidate, production, createdAt = new Date().toISOString() }) {
  if (!SHA.test(candidate ?? "") || !SHA.test(production ?? "")) throw new Error("candidate and production must be 40-hex commits");
  return { schema: "spatium-release-record/v1", candidate, production, createdAt, entries: [] };
}

function replay(record) {
  const problems = [];
  const state = { candidate: record.candidate, evidence: {} };
  let prev = "genesis";
  record.entries.forEach((entry, i) => {
    const { hash, ...body } = entry;
    if (entryHash(prev, body) !== hash) problems.push(`entry ${i + 1} (${entry.state}): hash chain broken`);
    if (body.state !== STATES[i]) problems.push(`entry ${i + 1}: expected ${STATES[i]}, found ${body.state}`);
    const req = REQUIREMENTS[body.state];
    if (req) for (const p of req(body.evidence ?? {}, state)) problems.push(`${body.state}: ${p}`);
    state.evidence[body.state] = body.evidence;
    prev = hash;
  });
  return { problems, state, head: prev };
}

/** Append a transition. Throws with every problem if it is not allowed; the record is not modified. */
export function advance(record, to, evidence, { actor, at = new Date().toISOString() } = {}) {
  const { problems: history, state, head } = replay(record);
  if (history.length > 0) throw new Error("record does not verify: " + history.join("; "));
  const next = STATES[record.entries.length];
  const problems = [];
  if (next === undefined) problems.push("release is already certified");
  else if (to !== next) problems.push(STATES.includes(to) ? `cannot move to ${to}: the next state is ${next} (prerequisites cannot be skipped)` : `unknown state ${to}`);
  if (!isText(actor, 2)) problems.push("actor required");
  if (problems.length === 0) problems.push(...REQUIREMENTS[to](evidence ?? {}, state));
  if (problems.length > 0) { const err = new Error(problems.join("; ")); err.problems = problems; throw err; }
  const body = { state: to, actor, at, evidence };
  return { ...record, entries: [...record.entries, { ...body, hash: entryHash(head, body) }] };
}

export function verifyRecord(record) {
  const { problems } = replay(record);
  return { ok: problems.length === 0, problems, state: record.entries.at(-1)?.state ?? "none", certified: problems.length === 0 && record.entries.length === STATES.length };
}

const CREDENTIAL_ENV = /^(.*DATABASE_URL.*|PG(PASSWORD|SERVICEFILE)|RENDER_API_KEY|SUPABASE_.*(KEY|TOKEN|PASSWORD).*|.*BACKUP_ENCRYPTION.*|TELEGRAM_BOT_TOKEN)$/u;
export function credentialEnv(env = process.env) { return Object.keys(env).filter(k => CREDENTIAL_ENV.test(k) && env[k] !== ""); }

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, file, maybeState] = process.argv.slice(2);
  const arg = n => { const i = process.argv.indexOf(n); return i < 0 ? undefined : process.argv[i + 1]; };
  const leaked = credentialEnv();
  if (leaked.length > 0) { console.error(`refusing to run with credentials in the environment (${leaked.join(", ")}); this tool needs none`); process.exit(2); }
  try {
    if (cmd === "init") {
      if (existsSync(file)) throw new Error(file + " exists");
      writeFileSync(file, JSON.stringify(initRecord({ candidate: arg("--candidate"), production: arg("--production") }), null, 2) + "\n");
    } else if (cmd === "advance") {
      const rec = JSON.parse(readFileSync(file, "utf8"));
      const next = advance(rec, maybeState, JSON.parse(readFileSync(arg("--evidence"), "utf8")), { actor: arg("--actor") });
      writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
      console.log(`${maybeState}: recorded`);
    } else if (cmd === "verify") {
      const v = verifyRecord(JSON.parse(readFileSync(file, "utf8")));
      for (const p of v.problems) console.log("problem: " + p);
      console.log(`state ${v.state}; ${v.ok ? "verifies" : "DOES NOT VERIFY"}${v.certified ? "; certified" : ""}`);
      process.exit(v.ok ? 0 : 1);
    } else throw new Error("usage: state.mjs init|advance|verify <record.json> ...");
  } catch (e) { console.error(e.message); process.exit(1); }
}
