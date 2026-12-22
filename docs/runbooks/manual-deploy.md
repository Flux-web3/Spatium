# Manual production deploy (owner-run)

`render.yaml` sets `autoDeployTrigger: "off"`. A push or merge to `main` never deploys `spatium-mbym` by itself. The
Blueprint (`exs-dcc1r6e8bjmc73am7rd0`, auto-sync on) re-applies this file on every change to `render.yaml`, so
"off" is restored even if the dashboard setting is changed. `test/product/runtime-config.test.mjs` fails if the file
ever says `commit` or `checksPass`.

The owner deploys one reviewed commit, and only after the migrations that commit needs are applied. Only the owner
can take the dashboard actions marked **(owner, Render dashboard)**. No workflow or session holds the Render
permissions to do them.

## 1. Preconditions (all required)

| Check | How | Pass |
|---|---|---|
| The commit is on `main` and its CI is green | GitHub → commit → checks | All checks are green |
| The commit was reviewed for release | The approved release record | The SHA matches exactly |
| A verified backup exists from before any migration in this release | The one-off backup report (`docs/runbooks/one-off-full-backup.md`) | Report passed, artifact offsite |
| Production holds every migration the commit ships | Dispatch *SPATIUM database* → `status` | `schema-status` is `ok`, and the latest applied version equals the highest file in `db/migrations/` at that commit |
| No migration is pending or failed | Same output | No `missing:` or `checksum_mismatch:` entries |

The application running today (`8801c02`) does **not** check the schema version at startup. The release candidate
(PR #80) adds a product schema gate: it keeps `/api/app/v1/health` and every route at 503 until the ledger matches
its migrations exactly. The gate turns a wrong deploy into a failed health check instead of an outage, but it is not
a substitute for the order. **Never deploy a commit whose `db/migrations/` contains a version that production has
not applied.**

## 2. Deploy

1. **(owner, Render dashboard)** If the service is suspended, resume it: *spatium-mbym → Resume*. A suspension
   caused by the free monthly quota (`suspenders: billing`) lifts only when the quota resets or the plan changes.
   Do not upgrade without a separate decision.
2. **(owner, Render dashboard)** *spatium-mbym → Manual Deploy → Deploy a specific commit*, and paste the full
   approved SHA. Do not use *Deploy latest commit* unless `main`'s tip is the approved SHA.
3. Watch the deploy reach **Live**. Render switches traffic only after the health check
   (`/api/app/v1/health`) passes.

## 3. Verify

- `GET https://spatium-mbym.onrender.com/api/app/v1/health` returns 200.
- In the Render events, the deploy's commit equals the approved SHA and its trigger is `manual`. A trigger of
  `new_commit` or `checks_passed` means auto-deploy is not off: stop and report it.
- The *SPATIUM database* → `status` output is unchanged (`ok`).

## 4. Roll back

- **(owner, Render dashboard)** *Deploys → previous live deploy → Rollback*. This redeploys the earlier image
  without rebuilding it.
- Rolling back application code does **not** roll back migrations. Roll back only to a commit that works on the
  current schema. Check its migration list: the current schema must not have removed or renamed anything the older
  code reads. If unsure, keep the service suspended and decide before restoring.

## 5. After the PR that sets `autoDeployTrigger: "off"` merges

1. **(owner, Render dashboard)** Before merging, set *spatium-mbym → Settings → Auto-Deploy* to **Off**. Without
   this, Render could still evaluate the merge commit itself under the old `checksPass` trigger.
2. Merge. The Blueprint syncs (because `render.yaml` changed) and applies `autoDeployTrigger: off`.
3. Confirm that the Blueprint shows a new *last sync* and that the service shows *Auto-Deploy: Off*.
4. Confirm that the service's events show no `deploy_started` for the merge commit. If one appears, auto-deploy
   was still on: stop, and report it before any other merge. `scripts/release/preflight.mjs` (PR #82) checks steps 1–3
   from recorded evidence (`live.render_auto_deploy_off`, `live.render_blueprint_durable`).
