#!/usr/bin/env node
// Runs before anything in GitHub Actions can use a production credential. Refuses, and so stops the run, when:
//
//   entry     (job "gate", outside the environment, before the owner is asked to approve)
//             - the run is not the first attempt of a manual dispatch on the current head of main, from one of the
//               reviewed workflows. A re-run would repeat an old commit with an old guard;
//             - a production secret is visible to this job. It is outside the environment, so the secret exists at
//               repository level, where any workflow on any branch could read it without approval;
//             - the environment does not exist, needs no reviewer, lets administrators bypass its rules, or accepts
//               another ref than the branch main.
//   approved  (first step after checkout in the production job)
//             - all of the above about the run and the environment, again, after the wait for the approval;
//             - GitHub has no approval of this run for the environment, or has a rejection;
//             - no approval comes from an account that the environment lists as a required reviewer. An approval by a
//               member of a listed team is refused too: this token cannot read who is in a team.
//
// What the approval proves: a listed GitHub account approved this run. Not which person used the account, and not that a
// second person looked: the account that starts a run may approve it unless the environment prevents self-review.
//
// Everything that cannot be read is refused. It prints no secret and no reviewer's name: the logs are public.
//
// This protects runs of this repository's main. It cannot protect a changed copy on another branch (the environment's
// settings do) or anyone who uses the database password, the Supabase dashboard, its API or its command line tool:
// docs/release/PRODUCTION-ACCESS.md.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ENVIRONMENT, PRODUCTION_WORKFLOWS } from "./lib/workflow-policy.mjs";

const MAIN = "refs/heads/main";

/** `head`: the commit main points at now, or null when it could not be read. */
export function runProblems(env, head) {
  const out = [];
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_EVENT_NAME !== "workflow_dispatch") out.push("production runs start by manual dispatch only");
  if (env.GITHUB_REF !== MAIN || env.GITHUB_REF_TYPE !== "branch") out.push("production runs start from the branch main only, not from another branch, tag or ref");
  if (env.GITHUB_RUN_ATTEMPT !== "1") out.push("a re-run repeats an old commit: dispatch a new run from main");
  const wf = /^[^/@]+\/[^/@]+\/(\.github\/workflows\/[^/@]+)@(.+)$/u.exec(env.GITHUB_WORKFLOW_REF ?? "");
  if (wf === null || !PRODUCTION_WORKFLOWS.includes(wf[1]) || wf[2] !== MAIN) out.push("the running workflow is not one of the reviewed production workflows on main");
  if (!/^[0-9a-f]{40}$/u.test(head ?? "")) out.push("the head of main could not be read");
  else if (env.GITHUB_SHA !== head) out.push("this run is not for the current head of main: dispatch a new run");
  return out;
}

/** `names`: the production secrets a job outside the environment can see. */
export function secretScopeProblems(names) {
  if (typeof names !== "string") return ["whether production secrets exist at repository level was not checked"];
  return names.split(/\s+/u).filter(n => n !== "").map(n => `${n} exists as a repository secret: any workflow on any branch could read it without approval. Keep it in the environment ${ENVIRONMENT} only`);
}

/** Account ids of the required reviewers listed by name. An id stays with the account when its login changes. */
const reviewerIds = environment => (Array.isArray(environment?.protection_rules) ? environment.protection_rules : [])
  .filter(r => r?.type === "required_reviewers" && Array.isArray(r.reviewers)).flatMap(r => r.reviewers)
  .filter(r => r?.type === "User" && Number.isSafeInteger(r.reviewer?.id)).map(r => r.reviewer.id);

/** `environment`: GET /environments/{name}. `policies`: GET …/deployment-branch-policies. null: could not be read. */
export function environmentProblems(environment, policies) {
  if (environment === null || typeof environment !== "object" || environment.name !== ENVIRONMENT) return [`the environment ${ENVIRONMENT} does not exist or could not be read`];
  const out = [];
  const rules = Array.isArray(environment.protection_rules) ? environment.protection_rules : [];
  if (!rules.some(r => r?.type === "required_reviewers" && Array.isArray(r.reviewers) && r.reviewers.length > 0)) out.push(`${ENVIRONMENT} has no required reviewer: runs would start without approval`);
  else if (reviewerIds(environment).length === 0) out.push(`${ENVIRONMENT} lists no account as required reviewer: the members of a team cannot be read here, so an approval could not be checked`);
  if (environment.can_admins_bypass !== false) out.push(environment.can_admins_bypass === true ? `administrators can bypass the rules of ${ENVIRONMENT}` : `whether administrators can bypass the rules of ${ENVIRONMENT} could not be read`);
  const list = policies?.branch_policies;
  const onlyMain = environment.deployment_branch_policy?.custom_branch_policies === true && Array.isArray(list) && list.length === 1 && policies.total_count === 1 && list[0].name === "main" && list[0].type === "branch";
  if (!onlyMain) out.push(`${ENVIRONMENT} must accept the branch main and nothing else (Deployment branches and tags: Selected branches, main)`);
  return out;
}

/** `reviews`: GET /actions/runs/{id}/approvals, or null. `environment`: as above. */
export function approvalProblems(reviews, environment) {
  if (!Array.isArray(reviews)) return ["the approval of this run could not be read"];
  const own = reviews.filter(r => Array.isArray(r?.environments) && r.environments.some(e => e?.name === ENVIRONMENT));
  if (own.some(r => r.state !== "approved")) return [`this run was not approved for ${ENVIRONMENT}`];
  if (own.length === 0) return [`GitHub records no approval of this run for ${ENVIRONMENT}`];
  const listed = reviewerIds(environment);
  return own.some(r => r.user?.type === "User" && listed.includes(r.user.id)) ? [] : [`no approval of this run comes from an account that ${ENVIRONMENT} lists as required reviewer`];
}

async function main([phase, ...rest]) {
  if (!["entry", "approved"].includes(phase) || rest.length > 0) { console.error("usage: production-gate.mjs entry|approved"); return 2; }
  const env = process.env;
  const headers = { accept: "application/vnd.github+json", "user-agent": "production-gate", authorization: "Bearer " + (env.GITHUB_TOKEN ?? "") };
  const get = async p => {
    try {
      const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/${p}`, { headers, signal: AbortSignal.timeout(20_000) });
      if (r.ok) return await r.json();
      console.log(`GitHub answered ${r.status} for ${p}`);
    } catch { console.log(`GitHub did not answer for ${p}`); }
    return null;
  };
  // What the run is comes first: for another ref nothing else is looked at.
  const problems = runProblems(env, (await get("git/ref/heads/main"))?.object?.sha ?? null);
  if (problems.length === 0) {
    if (phase === "entry") problems.push(...secretScopeProblems(env.REPOSITORY_LEVEL_SECRETS));
    const environment = await get("environments/" + ENVIRONMENT);
    problems.push(...environmentProblems(environment, await get(`environments/${ENVIRONMENT}/deployment-branch-policies`)));
    if (phase === "approved") problems.push(...(/^\d+$/u.test(env.GITHUB_RUN_ID ?? "") ? approvalProblems(await get(`actions/runs/${env.GITHUB_RUN_ID}/approvals`), environment) : ["the run id is unknown"]));
  }
  for (const p of problems) console.log("::error::" + p);
  console.log(problems.length === 0 ? `production gate (${phase}): OK` : `production gate (${phase}): REFUSED. Nothing in production was read or changed (docs/release/PRODUCTION-ACCESS.md)`);
  return problems.length === 0 ? 0 : 1;
}

// realpath: started through a symbolic link, a plain comparison would skip main() and exit 0 without checking anything.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
