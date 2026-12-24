# Releasing with Render auto-deploy ON

Owner decision, 22 Dec 2026: Render auto-deploy stays ON for good (`autoDeployTrigger: checksPass`). Nobody switches it
off for a release. Every merge to `main` must therefore be safe to deploy at the moment it is merged.

## Why a bridge release is needed

- The database workflow builds from `main`, so migrations 040–051 can only be applied once their files are on `main`.
- PR #80 carries those files **and** an application whose schema gate refuses traffic until all of them are applied.
  Merging it first deploys an application that cannot serve. Merging it last leaves the migrations with nowhere to run from.
- The deployed application (`8801c02`) reads 5m bars from `vie.market_candles`. Migration 046 stops filling that
  copy, so its baselines go stale.

The bridge release breaks the cycle. It is the deployed application plus:

| Part | Effect |
| --- | --- |
| `db/migrations/040`–`051`, their tests | The database workflow on `main` can apply them. Nothing in a deploy applies them. |
| `packages/persistence/src/candle-source.ts` and its use in `candle-repository.ts` | 5m readers use `vie.market_candles_resolved` when it exists, `vie.market_candles` before 046. |
| `packages/persistence/src/migrations.ts`, `admin migrate --to/--plan/--lock-timeout-ms` | Staged, bounded migration runs. |
| `.github/workflows/spatium-production-database.yml` | `migrate` applies one approved stage, from `main`, only with a recent restore-verified backup run. Role keys and platform jobs moved to their own `roles` operation, with its own plan, code and backup check. |
| `x-spatium-commit` header on the health endpoint | Names the running commit, so the migrate guard can see that the bridge is live before 046. |
| `scripts/release/deploy-guard.mjs` and its CI job | A check on `main` that fails while production lacks the schema the tree needs. |

It has no product schema gate and needs no migration, so it runs on every level from 039 to 051 (and 052).

## How an unsafe deploy is stopped

1. **Deploy guard (CI).** Render deploys only when every check on the commit passes. The guard compares the tree with
   `release/production-ledger.json` and fails the commit when the schema is not there. It also fails if auto-deploy is
   switched off, set to skip CI, or a deploy could run a migration. On a draft pull request it only reports,
   because a draft cannot be merged; from *Ready for review* on it is enforced.
2. **Evidence for the recorded level.** A level after 039 must cite the successful `migrate` run on `main` that applied
   it. CI checks that run on GitHub (workflow, branch, conclusion, stage in its title).
3. **Product schema gate (PR #80).** It reads the live ledger. If the record were wrong, the new instance answers 503
   on the health path, and Render cancels the deploy after 15 minutes and keeps the running instance.

**Recommended owner setting (free, not required by the order):** protect `main` and require the *Deploy guard* check. A pull request
whose tree lacks the guard could then not be merged.

Limits: the guard trusts a record, not a live query. Someone who reverts migrations by hand must lower the record in
the same change. If the service is suspended there is no running instance to keep, so layer 3 alone would then
mean an outage; layers 1 and 2 are what prevent the merge.

If GitHub Actions does not run at all, Render finds zero checks and does not deploy ([deploys](https://render.com/docs/deploys)).
On `main` today every check run comes from GitHub Actions. An app that adds its own check runs to `main` commits could make a
commit look checked before CI starts, so do not add one without reviewing this.

A commit whose guard failed is not deployed later by itself. Fix the cause and push a new commit.

## Release order

| # | Step | Who | Deploys? |
| --- | --- | --- | --- |
| 1 | Merge PR #82 (one-off backup workflow) | owner | Yes: rebuilds the same application |
| 2 | Merge PR #84 (daily backup hardening, schedule removed) | owner | Yes: rebuilds the same application |
| 3 | Merge PR #83 (auto-deploy runbook and tests) | owner | No: docs and tests only |
| 4 | Merge the bridge release | owner | Yes: runs at 039 exactly as before |
| 5 | A0′: dispatch *SPATIUM one-off full production backup*; keep the artifact offsite | owner | No |
| 6 | C1: *SPATIUM production database* → `c1-apply` with the A0′ run id ([runbook](C1-M1-RUNBOOK.md)) | owner | No |
| 7 | *SPATIUM production database* → `migrate`, stage `044_…`, with the A0′ run id and the `confirm` text that `plan` prints ([runbook](C1-M1-RUNBOOK.md)) | owner | No |
| 8 | **Bridge seen running** (below), a new full backup if A0′ is over 7 days old, then `migrate`, stage `046_…` ([audit](M2-M3-DEPENDENCY-AUDIT.md)) | owner | No |
| 9 | `migrate`, stage `051_…` | owner | No |
| 9a | Only if `main` ships 052 ([alert lifecycle](../ALERT-LIFECYCLE.md#7-compatibility-and-release)): `migrate`, stage `052_…`, then `roles-check` and `roles` (both need a reference schema for 052 first). **Its first purge deletes alert records over 24 hours old.** Steps 10 and 11 then use 052 instead of 051 | owner | No |
| 10 | On PR #80: record level 051 and the step 9 run in `release/production-ledger.json`, and the same level in `release/approvals.json` (`productionApplied`); mark ready; CI green | session + owner | No |
| 11 | Merge PR #80 | owner | Yes: the release; its gate finds 051 |
| 12 | Verify health and the deployed commit | owner | No |
| 13 | Only then, each with its own approval: retention, mirror retirement, `VACUUM FULL` | owner | No |

**One merge at a time.** Wait until the previous merge commit has finished CI and, if it deploys, is live. CI cancels a
running run when a new commit reaches `main`; a commit whose checks were cancelled may never be deployed. A documentation
merge right after step 4 or step 11 could therefore leave that release undeployed.

**Workflow runs count as checks.** A run started on `main` adds its check to the same commit, and Render deploys only when
every check passed, so a failed run can keep that commit undeployed. While the service is running, let a merge deploy
before dispatching anything. While it is suspended, do not hold back A0′, C1 or M1: if one fails and the bridge is then
not deployed after the resume, use the steps below.

### 046 waits until the bridge is seen running

Owner rule, 23 Dec 2026. A merged pull request is not a deployed one, and 046 stops the 5m copy that `8801c02` reads.
**While the service is suspended, step 8 is BLOCKED, and with it steps 9 to 13.** Steps 5 to 7 do not depend on it.

Render does not document whether it deploys commits merged during a suspension, or which image it resumes. The guard
therefore asks the service itself. Before 046, `scripts/release/migrate-guard.mjs` requires that:

1. `/api/app/v1/health` answers 200 (it waits about two minutes for a sleeping instance);
2. the answer carries `x-spatium-commit`, which `8801c02` never sends;
3. that commit is part of `main` and contains `packages/persistence/src/candle-source.ts`, the 046-safe reader.

If the service is running but not the bridge:

1. Check that CI on `main`'s last commit is green and wait for the automatic deploy.
2. If none starts, trigger a deploy of `main`'s last commit **through the Render API** (needs the owner's approval). The API
   does not switch auto-deploy off ([deploys](https://render.com/docs/deploys)); the 20 Dec deploy was one, and it
   stayed on. The dashboard's *Deploy a specific commit* does switch it off.
3. Check the header, then that auto-deploy is still `checksPass`.

As of 23 Dec no automatic `checksPass` deploy has been observed on this service: the five most recent deploys were all
started through the API. Treat the first merge as the test of it, and never assume a merge was deployed.

**Quota.** Free services stop for the rest of the month at 5 GB of outbound traffic or 750 instance hours
([free](https://render.com/docs/free), [bandwidth](https://render.com/docs/outbound-bandwidth)). The service sent about
5.8 GB between 8 and 21 Dec, so bandwidth is the likely cause (the owner's billing page confirms it). At the same rate,
about 0.5 GB a day, a new month's allowance lasts nine to ten days. Do steps 8 to 12 early in the month.

## Rolling back

**Never use the dashboard's *Rollback*, or *Deploy a specific commit*.** Render switches auto-deploy off when either is
used ([rollbacks](https://render.com/docs/rollbacks), [deploys](https://render.com/docs/deploys)). Roll back with Git:

| Situation | Action |
| --- | --- |
| The new release misbehaves after step 11 | Revert the PR #80 merge commit on `main` through a pull request. The result is the bridge, which runs on 051. Its merge auto-deploys. No migration is reverted. **Keep `release/production-ledger.json` at 051 in the revert:** a plain revert also restores the old record, although the database is still at 051. |
| A migration fails | Its transaction is rolled back and the ledger stays at the previous version, complete with its checksum. The bridge keeps serving. Fix, then run the same stage again: it resumes. |
| A deploy fails its build or health check | Render keeps the running instance. Fix forward or revert. |
| 046 must be undone | Bridge serving: run the 051 → 046 down files in reverse, then `scripts/ops/sql/backfill-baseline-mirror-after-046-rollback.sql`. Lower `release/production-ledger.json` in the same change. Not possible after the mirror was retired without re-materialising it first. |
| The bridge itself must be reverted | Before 040 is applied: revert it. After: do not; fix forward. **CI cannot stop this one:** the revert also removes the guard job. The old application would serve, with stale 5m baselines from 046 on. |
| Rows were deleted by an approved cleanup | Restore them from A0′. There is no other copy. |

## Backup rules

- 046 also needs the live service to report a commit with the 046-safe reader.
- Neither C1 nor any migration runs without a successful A0′ run from `main`, at most 7 days old, whose encrypted artifact still exists.
  `scripts/release/migrate-guard.mjs` checks this on GitHub. The backup run succeeds only after a verified restore.
- Applying 040–051 deletes no rows. Deletion starts only with a separate owner action (retention, retirement), after
  step 12, with the backup cited.
