#!/usr/bin/env node
// Guard for the production migrate operation (.github/workflows/spatium-database.yml). Runs before any
// migration is applied and refuses unless:
//   - the target is one of the approved stages, and exactly the next one (no stage is skipped or combined);
//   - a complete, restore-verified one-off backup run on main succeeded within MAX_BACKUP_AGE_DAYS and its
//     encrypted artifact still exists.
// It does not replace the owner's approval: the job also waits for the spatium-production reviewer.
//
//   node scripts/release/migrate-guard.mjs --through <version> --backup-run <id> --plan <plan.json>
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Production stages: expand (040-044), mirror change (045-046), expand and gate view (047-051). */
export const STAGES = ["044_fundamental_forecast_research", "046_derive_baseline_5m_from_scan_bars", "051_product_schema_status"];
const STAGE_START = ["040", "045", "047"];
export const BACKUP_WORKFLOW = ".github/workflows/spatium-full-backup.yml";
export const MAX_BACKUP_AGE_DAYS = 7;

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
  if (!Array.isArray(artifacts) || !artifacts.some(a => a.expired === false && a.size_in_bytes > 0)) out.push("the encrypted backup artifact is missing or expired");
  return out;
}

async function main(args) {
  const arg = n => { const i = args.indexOf(n); return i < 0 ? "" : args[i + 1] ?? ""; };
  let pending = null;
  try { pending = JSON.parse(readFileSync(arg("--plan"), "utf8")).plan; } catch { /* reported by stageProblems */ }
  const problems = stageProblems(arg("--through"), pending);
  const id = arg("--backup-run");
  if (!/^\d{1,20}$/u.test(id)) problems.push("backup_run must be the numeric id of the one-off full backup run");
  else {
    const headers = { accept: "application/vnd.github+json", "user-agent": "migrate-guard", authorization: "Bearer " + (process.env.GITHUB_TOKEN ?? "") };
    const get = async p => { const r = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${id}${p}`, { headers, signal: AbortSignal.timeout(20_000) }); if (!r.ok) throw new Error("GitHub answered " + r.status); return r.json(); };
    try { problems.push(...backupProblems(await get(""), (await get("/artifacts")).artifacts)); } catch (e) { problems.push("backup run could not be checked: " + (e instanceof Error ? e.message : "error")); }
  }
  for (const p of problems) console.log("::error::" + p);
  if (problems.length === 0) console.log(`migrate guard: ${pending.length} migration(s) through ${arg("--through")}, backup run ${id} verified`);
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
