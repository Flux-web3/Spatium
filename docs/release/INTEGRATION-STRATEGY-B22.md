# Build 22: integration audit and release architecture (20 Dec 2026)

Every fact here was checked against the live repository, GitHub and Render on 20 Dec 2026, using
read-only calls only. No PR was merged, closed or retargeted.

## 1. Starting state

| Ref | Commit | Notes |
|---|---|---|
| `main` | `1675b27` | The owner squash-merged #78 (Mini App brand redesign) at 06:18 UTC on 20 Dec. Before that it was `9034dc6` (12 Dec). |
| `claude/spatium-builds-15-21` (release candidate) | `babacca` | Contains everything on main (main merged in, clean, 730/730 unit tests), plus Builds 15–23. |
| `ccr-2729ab71-ww3aks` | — | Base of #76; 175 commits ahead of the old main; fully contained in the release candidate. |
| #76 `claude/spatium-security-hardening` | `05d21cc` | Draft → `ccr-2729ab71-ww3aks`. Contained in the RC (0 commits not in RC). |
| #74 `feat/crypto-fundamental-intelligence` | `169d3cc` | Draft → #76 branch. Contained in the RC. |
| #77 `claude/spatium-db-retention` | `509b692` | Draft → #76 branch. Contained in the RC. |
| #66, #69, #70 | — | Research drafts by other sessions; not in the RC (see §4). |
| #61, #9 | — | Non-draft → main; independent; not in the RC. |

All seven commits named in the brief are ancestors of the RC and **none is on main**:
`ff66462` (046), `420901c` (047, ops:health), `fd37f37` (release gates), `d386be9` (B17),
`a62fddd` (B18), `b087164` (B19), `46869b7` (B20).

**Migrations.**
- Main and production stop at **039**.
- The RC adds 040–050.
- Production has 39 rows in `vie.schema_migrations`, so it is at 039. `release/approvals.json` said
  040; it is corrected in this build.

## 2. Deployment topology

> **Superseded (22–23 Dec 2026):** `spatium-mbym` auto-deploys `main` when checks pass, and stays that way by owner decision. A
> merge **is** a deploy. Current order: [AUTO-DEPLOY-RELEASE.md](AUTO-DEPLOY-RELEASE.md). The text below records the 20 Dec view.

The earlier assumption was "merge to main = deploy". It is wrong for the live service.

| Target | Source | Trigger | Live commit |
|---|---|---|---|
| Render `spatium-mbym` (the live API and worker) | main | **API / manual** deploys | `9034dc6` (12 Dec); #78 did **not** redeploy it |
| Render `spatium` (blueprint from `render.yaml`, `autoDeployTrigger: checksPass`) | main | blueprint sync | last deploy 8 Dec, `update_failed` |
| Vercel Mini App (`apps/miniapp/dist`) | Git integration | not checked in this build | unverified |
| Supabase migrations | `spatium-database.yml` workflow | manual; GitHub Actions unavailable (billing) | 039 |

Two consequences:
- Merging the RC to main does not by itself deploy the API.
- If the blueprint service becomes healthy, `checksPass` would deploy it automatically. Deploying is
  a separate owner action in either case.

## 3. Findings

1. **#74, #76 and #77 are fully subsumed by the RC.**
   - Merging them separately would only reproduce a subset of it.
   - They should stay open until the owner accepts the consolidated PR, then be closed as
     superseded (owner action).
   - They are not redundant in content; the RC simply contains them.
2. **The RC is one coherent candidate.** It has:
   - one contiguous migration chain 001–050 (`check-migrations`: 0 problems);
   - replay plus up/down/reapply through 050;
   - main merged in with no conflicts.
3. **No duplication or omission found.**
   - Every migration from 040 to 050 has a smoke test, a down smoke and a dependency-map entry.
   - 045 must precede 046 (046 checks this).
   - 050 requires 046.
4. **Production is over its storage quota** (650 MB / 500 MB). The storage fix (045, 046, 050)
   lives only in the RC. So the release order matters operationally, not just for tidiness. See
   `docs/runbooks/storage-growth-control.md`.

## 4. Integration strategy (proposed; owner decides)

1. **One consolidated draft PR: `claude/spatium-builds-15-21` → `main`.** Its diff is exactly what
   main lacks.
   - Keep #74, #76 and #77 open and untouched until the owner reviews it.
   - After merge, the owner closes them as superseded.
2. **Do not deploy on merge.** (Superseded, see §2: a merge deploys, so #80 merges last.)
   - Production changes follow the approval list in the final report: backup, migrations
     040 → 050 in order, storage cleanup, VACUUM FULL, then an API deploy.
   - `scripts/release-gate.mjs` blocks the migration step until each version is approved in
     `release/approvals.json`. 11 are pending (040–050).
3. **Separate tracks for the other PRs.**
   - #66, #69 and #70 are research work by other sessions. The RC already carries the timeframe
     policy and the generic replay they introduced (Phase 2 integration).
   - Before either side merges, compare #69 (SR01) against the RC's SR01 work.
   - #61 and #9 are independent.
4. **Migration-safety rule for the merge:** no PR that adds a migration numbered ≤ 050 may merge
   after the RC without renumbering.
