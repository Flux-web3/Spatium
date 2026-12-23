# Production deploys (Render auto-deploy ON)

Owner decision, 22 Dec 2026: Render auto-deploy stays ON for `spatium-mbym`, with `autoDeployTrigger: checksPass`. Nobody
switches it off for a release. `test/product/runtime-config.test.mjs` fails if `render.yaml` says anything else.

**So a merge to `main` is a deploy.** The only exception: every changed file matches `buildFilter.ignoredPaths` (`docs/**`,
`research/**`, `test/**`, `supabase/**`, `.github/**`, `**/*.md`). `scripts/**` and `db/**` are not ignored.

The order for the 040–051 release is in `docs/release/AUTO-DEPLOY-RELEASE.md` (added by the bridge release, PR #85).

## What Render does

| Event | Result |
|---|---|
| Push to `main`, all checks pass (or are skipped/neutral) | Builds that commit, starts it, polls `/api/app/v1/health` |
| Any check fails, or there are no checks | No deploy. Render does not document a later retry: push a new commit. |
| The build fails, or health is not 200 within 15 minutes | The deploy is cancelled and the running instance keeps serving |
| The service is suspended | Not documented, for pushes or for the commit used on resume. Check the live commit after a resume. |

Sources: [deploys](https://render.com/docs/deploys), [health checks](https://render.com/docs/health-checks),
[monorepo support](https://render.com/docs/monorepo-support).

## Before merging anything that deploys

1. CI is green on the exact head commit, and the PR is up to date with `main`.
2. Production already has every migration the merged application **needs**. The deploy guard job checks this (bridge
   release and later). A release may ship migration files that are not applied yet only if it runs without them.
3. Nothing in the deploy runs a migration: no `preDeployCommand`, and `dockerCommand` starts only the product.

## After the merge

- Render events: the deploy's commit is the merge commit.
- `GET https://spatium-mbym.onrender.com/api/app/v1/health` returns 200.
- Auto-deploy still shows **On, after CI checks pass**.

## Dashboard actions that switch auto-deploy OFF: do not use them

- ***Rollback*** on an earlier deploy: it disables auto-deploy even if the rollback fails
  ([rollbacks](https://render.com/docs/rollbacks)).
- ***Deploy a specific commit***, from the dashboard or a deploy hook ([deploys](https://render.com/docs/deploys)).

*Deploy latest commit* is fine: use it when the live commit is not `main`'s tip, for example after a suspension.

## Roll back

1. Open a pull request that reverts the merge commit. Its CI must pass, including the deploy guard.
2. Merge it. It auto-deploys like any other merge.

Reverting code never reverts migrations. The reverted application must run on the schema production has now. If the
deploy guard refuses the revert, fix forward.
