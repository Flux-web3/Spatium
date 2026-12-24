#!/usr/bin/env node
// Guard for the production migrate operation (.github/workflows/spatium-production-database.yml). Runs before any
// migration is applied and refuses unless:
//   - the target is one of the approved stages, and exactly the next one (no stage is skipped or combined);
//   - the owner typed `migrate <stage> <commit>`: this stage, and the full SHA of the commit this run was started for.
//     The plan run prints it. It cannot be reused for another stage, or once main has moved;
//   - a complete, restore-verified one-off backup run on main succeeded within MAX_BACKUP_AGE_DAYS and its
//     encrypted artifact still exists;
//   - for the 046 stage: the live service answers, and reports a commit of main that has the 046-safe reader
//     (owner rule, 23 Dec 2026). A merged pull request is not a deployed one, and a suspended service proves
//     nothing: Render does not document which image it resumes, so 046 stays blocked until this check passes.
// It does not replace the owner's approval: the job also waits for the spatium-production reviewer.
//
// C1 (the checksum reconciliation) and `roles` (login roles, scheduled jobs) change production too, so they need the same
// backup and a typed confirmation. For `roles` that is the code of the plan roles.mjs printed; roles.mjs compares it.
//
//   node scripts/release/migrate-guard.mjs --through <version> --confirm "migrate <version> <commit>" --backup-run <id> --plan <plan.json>
//   node scripts/release/migrate-guard.mjs --c1 --confirm "<phrase>" --backup-run <id>
//   node scripts/release/migrate-guard.mjs --roles --confirm "roles <code>" --backup-run <id>
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Production stages: expand (040-044), mirror change (045-046), expand and gate view (047-051),
 * alert lifecycle (052: deletes individual alert records after the retention period, docs/ALERT-LIFECYCLE.md). */
export const STAGES = ["044_fundamental_forecast_research", "046_derive_baseline_5m_from_scan_bars", "051_product_schema_status", "052_alert_lifecycle_retention"];
const STAGE_START = ["040", "045", "047", "052"];
export const BACKUP_WORKFLOW = ".github/workflows/spatium-full-backup.yml";
export const BACKUP_ARTIFACT = "spatium-full-backup-"; // + run id
export const MAX_BACKUP_AGE_DAYS = 7;
export const LIVE_READER_STAGE = "046_derive_baseline_5m_from_scan_bars";
export const HEALTH_URL = "https://spatium-mbym.onrender.com/api/app/v1/health";
export const COMMIT_HEADER = "x-spatium-commit";
export const READER_FILE = "packages/persistence/src/candle-source.ts";

export const C1_CONFIRM = "reconcile-c1 xvlahjereqrwamjhnqhc";
export const confirmProblems = phrase => (phrase === C1_CONFIRM ? [] : [`confirm must be exactly: ${C1_CONFIRM}`]);

/** `commit` is GITHUB_SHA, which production-gate.mjs has compared with the head of main. The message does not give the answer. */
export function migrateConfirmProblems(phrase, through, commit) {
  if (!/^[0-9a-f]{40}$/u.test(commit ?? "")) return ["the commit of this run is unknown, so the confirmation cannot be checked"];
  if (phrase === `migrate ${through} ${commit}`) return [];
  const [, stage, sha] = /^migrate (\S+) ([0-9a-f]{40})$/u.exec(phrase) ?? [];
  if (stage === undefined) return ["confirm must be the phrase that the plan run printed: migrate <stage> <full commit SHA>"];
  return [...(stage === through ? [] : [`confirm names the stage ${stage}, but this run is for ${through || "(empty)"}`]),
    ...(sha === commit ? [] : ["confirm names another commit than this run's: start a new plan run and use its phrase"])];
}

export const rolesConfirmProblems = phrase => (/^roles [0-9a-f]{12}$/u.test(phrase) ? [] : ["confirm must be the phrase that roles-check printed: roles <12 characters>"]);

/** `pending`: the output of `admin migrate --to <through> --plan true`. */
export function stageProblems(through, pending) {
  const i = STAGES.indexOf(through);
  if (i < 0) return [`${through || "(empty)"} is not an approved stage (${STAGES.join(", ")})`];
  if (!Array.isArray(pending)) return ["the migration plan could not be read"];
  if (pending.length === 0) return [`${through} is already applied`];
  if (pending.at(-1) !== through) return ["the plan does not end at the requested stage"];
  // Resuming inside a stage is allowed (each migration is its own transaction); starting before it is not.
  if (pending[0].slice(0, 3) < STAGE_START[i]) return [`an earlier stage is not applied yet (${pending[0]} is pending)`];
  return [];
}

export function backupProblems(run, artifacts, now = Date.now()) {
  const out = [];
  if (String(run?.path ?? "").split("@")[0] !== BACKUP_WORKFLOW) out.push("not a run of the one-off full backup workflow");
  if (run?.head_branch !== "main" || run?.event !== "workflow_dispatch") out.push("the backup was not dispatched from main");
  if (run?.status !== "completed" || run?.conclusion !== "success") out.push("the backup run did not succeed (it verifies the restore before it succeeds)");
  const at = Date.parse(run?.updated_at ?? "");
  if (Number.isNaN(at)) out.push("the backup run has no completion time");
  else if (now - at > MAX_BACKUP_AGE_DAYS * 86_400_000) out.push(`the backup is older than ${MAX_BACKUP_AGE_DAYS} days`);
  else if (at > now + 300_000) out.push("the backup run time is in the future");
  const kept = (Array.isArray(artifacts) ? artifacts : []).filter(a => a.name === BACKUP_ARTIFACT + run?.id && a.expired === false && a.size_in_bytes > 0);
  if (kept.length === 0) out.push("the encrypted backup artifact is missing or expired");
  // The run's own time can move after it finished; the artifact's creation time is when this backup was stored.
  else if (!kept.some(a => now - Date.parse(a.created_at) <= MAX_BACKUP_AGE_DAYS * 86_400_000)) out.push(`the backup artifact is older than ${MAX_BACKUP_AGE_DAYS} days`);
  return out;
}

/**
 * `live`: { status, commit } from the health endpoint, or null when it did not answer. `relation`: GitHub's compare
 * status of commit...main ("ahead" or "identical" when main contains it). `hasReader`: READER_FILE exists there.
 */
export function liveProblems(live, relation, hasReader) {
  if (live === null || live === undefined) return ["the live service did not answer: it is suspended, down or not deployed. 046 is blocked until the bridge is seen running"];
  if (live.status !== 200) return [`the live service answered ${live.status}, not 200`];
  if (!/^[0-9a-f]{40}$/u.test(live.commit ?? "")) return ["the live service does not report its commit: it is older than the bridge release (8801c02 reads the 5m mirror that 046 stops)"];
  const out = [];
  if (relation !== "ahead" && relation !== "identical") out.push(`the live commit ${live.commit.slice(0, 7)} is not part of main (${relation ?? "unknown"})`);
  if (hasReader !== true) out.push(`the live commit ${live.commit.slice(0, 7)} does not have the 046-safe reader (${READER_FILE})`);
  return out;
}

/** Ask the live service, allowing about two minutes for a sleeping free instance to start. */
export async function readLive(url = HEALTH_URL, { tries = 8, waitMs = 10_000, timeoutMs = 20_000, fetchImpl = fetch } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await new Promise(r => setTimeout(r, waitMs));
    try {
      const r = await fetchImpl(url, { redirect: "error", headers: { "user-agent": "migrate-guard" }, signal: AbortSignal.timeout(timeoutMs) });
      last = { status: r.status, commit: r.headers.get(COMMIT_HEADER) };
      if (r.status === 200) return last;
    } catch { /* not reachable yet */ }
  }
  return last;
}

async function main(args) {
  const arg = n => { const i = args.indexOf(n); return i < 0 ? "" : args[i + 1] ?? ""; };
  // Only the first argument names the operation, which the workflow writes. The others hold typed text, which could be "--c1".
  const c1 = args[0] === "--c1", roles = args[0] === "--roles", stage = args[0] === "--through";
  if (!c1 && !roles && !stage) { console.log("::error::the first argument must be --through, --c1 or --roles"); return 1; }
  let pending = null;
  if (stage) try { pending = JSON.parse(readFileSync(arg("--plan"), "utf8")).plan; } catch { /* reported by stageProblems */ }
  const problems = c1 ? confirmProblems(arg("--confirm")) : roles ? rolesConfirmProblems(arg("--confirm")) : [...migrateConfirmProblems(arg("--confirm"), arg("--through"), process.env.GITHUB_SHA), ...stageProblems(arg("--through"), pending)];
  const id = arg("--backup-run");
  if (!/^\d{1,20}$/u.test(id)) problems.push("backup_run must be the numeric id of the one-off full backup run");
  else {
    const headers = { accept: "application/vnd.github+json", "user-agent": "migrate-guard", authorization: "Bearer " + (process.env.GITHUB_TOKEN ?? "") };
    const get = async p => { const r = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${id}${p}`, { headers, signal: AbortSignal.timeout(20_000) }); if (!r.ok) throw new Error("GitHub answered " + r.status); return r.json(); };
    try { problems.push(...backupProblems(await get(""), (await get("/artifacts")).artifacts)); } catch (e) { problems.push("backup run could not be checked: " + (e instanceof Error ? e.message : "error")); }
  }
  if (stage && arg("--through") === LIVE_READER_STAGE) {
    const live = await readLive();
    let relation = null, hasReader = false;
    if (live?.status === 200 && /^[0-9a-f]{40}$/u.test(live.commit ?? "")) {
      const headers = { accept: "application/vnd.github+json", "user-agent": "migrate-guard", authorization: "Bearer " + (process.env.GITHUB_TOKEN ?? "") };
      const get = p => fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${p}`, { headers, signal: AbortSignal.timeout(20_000) });
      try {
        const c = await get(`compare/${live.commit}...${process.env.GITHUB_SHA}`);
        relation = c.ok ? (await c.json()).status : null;
        hasReader = (await get(`contents/${READER_FILE}?ref=${live.commit}`)).ok;
      } catch { /* reported by liveProblems */ }
    }
    const found = liveProblems(live, relation, hasReader);
    problems.push(...found);
    if (found.length === 0) console.log(`live service runs ${live.commit}, which has the 046-safe reader`);
  }
  for (const p of problems) console.log("::error::" + p);
  if (problems.length === 0) console.log(`migrate guard: ${c1 ? "C1" : roles ? "roles" : `${pending.length} migration(s) through ${arg("--through")}`}, backup run ${id} verified`);
  return problems.length === 0 ? 0 : 1;
}

// realpath: started through a symbolic link, a plain comparison would skip main() and exit 0 without checking anything.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
