# SPATIUM — Production preflight and release control (operator checklist)

**Purpose.** Make the next production action deterministic, evidenced and approval-gated. This document and
`scripts/release/preflight.mjs` decide whether production may **enter** stage A0′ (the one-off full backup). They
never execute it. Nothing in this document was executed in production.

**Status labels.** Each check is one of:
- **PASS**: direct evidence;
- **FAIL**: evidence shows the control is missing;
- **BLOCKED**: no evidence or stale evidence, or only the owner can observe it.

A stage is READY only when every check it requires is PASS.

**Owner decision, 22 Dec 2026: Render auto-deploy stays ON.** Do not switch it off. The release is ordered so that every
merge is safe to deploy: `docs/release/AUTO-DEPLOY-RELEASE.md` (PR #85). Sections 2, 4, 5 and 6 below follow it.

C1 and M1 have their own runbook: [C1-M1-RUNBOOK.md](C1-M1-RUNBOOK.md). M2 and M3: [M2-M3-DEPENDENCY-AUDIT.md](M2-M3-DEPENDENCY-AUDIT.md).

## 0. How to run the checklist

```bash
git fetch origin main
node scripts/release/preflight.mjs --ref origin/main --evidence docs/release/evidence/<file>.json
# exit 0 = READY, 1 = NOT READY, 2 = usage error; add --json for a machine-readable report
```

**Inputs.**
- **The repository at the ref:** what production will run and dispatch.
- **An evidence file:** read-only observations. Each has a `value`, `observedAt` and `source`, plus `attestedBy`
  when the owner reports it.
  - Evidence older than 24 h, undated, future-dated or unsourced is BLOCKED.
  - Record a new file before each stage. Do not edit an old one.

| Evidence key | How to observe it (read-only) | Who |
|---|---|---|
| `render.service` | Render API `GET /v1/services/srv-dcc1si4ipgvc738m2dm0`, or the dashboard: *Auto-Deploy* and its trigger, health check path, suspension | Session or owner |
| `render.blueprint` | Render API `GET /v1/blueprints/exs-dcc1r6e8bjmc73am7rd0`: autoSync, branch, path, status, lastSync | Session or owner |
| `github.environment` | *Settings → Environments → spatium-production*: `requiredReviewers` (number), `adminsCanBypass` (must be `false`), `deploymentBranches` (must be `["main"]`). See [PRODUCTION-ACCESS.md](PRODUCTION-ACCESS.md) | **Owner** (the API is not reachable from sessions) |
| `github.secrets` | Same page: secret **names** `SPATIUM_DATABASE_URL`, `SPATIUM_BACKUP_KEY_PRODUCTION` | **Owner** (or inferred from a run, see §3) |
| `github.databaseUrl` | The owner inspects the URL **locally** and records only: host kind (`session_pooler` / `direct`), port, project ref in the user name, sslmode present or not | **Owner only** |
| `github.backupKey` | Locally: `printf %s "$KEY" \| base64 -d \| wc -c` = 32; an offline copy exists apart from GitHub | **Owner only** |
| `supabase.ledger` | `BEGIN READ ONLY;` compare all 39 checksums with `db/migrations` and with C1's expected values; `ROLLBACK;` | Session or owner |
| `supabase.size` | `SELECT pg_database_size(current_database())` (read-only) | Session or owner |

**Never** paste a secret value into chat, an issue, a PR, a log or the evidence file.

---

## 1. Actual state (observed 22 Dec 2026, 22:33–22:50 UTC)

Evidence file: `docs/release/evidence/preflight-evidence-20261222.json`.

| Item | Observed | Source |
|---|---|---|
| `main` | `8801c02` (unchanged); **no branch protection, no rulesets** | GitHub API `branches/main/protection` → 404 "Branch not protected"; `rulesets` → `[]` |
| PR #80 | `bcc51ed`; draft, open, mergeable (clean); base `8801c02` | GitHub API |
| PR #82 | `51ffc0a`; draft, open, mergeable; base `8801c02` | GitHub API |
| PR #83 | `d3935b4`; draft, open, mergeable; base `8801c02` | GitHub API |
| PR #84 | `38e61f3`; draft, open, mergeable; base `8801c02` | GitHub API |
| CI | All four heads green (#80 run 51181338320; #82 run 51184151747; #83 run 51132049469; #84 run 51131693979) | check-runs API |
| Render service `spatium-mbym` | **suspended** (`billing`; "Monthly Quota Exceeded", 21 Dec 12:32 UTC); plan free; **autoDeploy `yes`, trigger `checksPass`**; health `/api/app/v1/health`; last deploy 20 Dec 11:20, **started through the API**, as were the four before it: no automatic `checksPass` deploy has been observed yet | Render API service + events |
| Render Blueprint `exs-dcc1r6e8bjmc73am7rd0` | autoSync **true**, branch `main`, `render.yaml`, `in_sync`, last sync 12 Dec 12:04:20Z. The last change to `render.yaml` on main was 12 Dec 12:04:16Z: sync followed within 4 s | Render API blueprint; `git log -- render.yaml` |
| Supabase `spatium-prod` | Ledger 39 rows through `039`; **32/32 checksums match the repository**; **7/7 drift rows (019–025) equal C1's expected "recorded" values**; 0 unknown; 045/051 objects absent | Read-only SQL |
| Database size | **758.8 MB** (723.6 MiB); Free threshold 500 MB | Read-only SQL |
| pg_cron jobs | `spatium-market-scan` (30 s), `spatium-liquidity-qualification` (30 s), `spatium-market-prune` (:37), `spatium-retention` (:23), `spatium-cron-history` (04:41), `spatium-wake-backstop` (every minute) | Read-only SQL |
| Nightly backup on main (22 Dec; the schedule ends when #84 merges) | Still scheduled (`17 3 * * *`); **failing every day since 12 Dec** on `checksum_mismatch` 019–025 (11 failures listed). Last successful backup was a manual run on 10 Dec, 05:51 UTC (encrypted artifact, 2.47 MB) | Actions runs API |
| `spatium-production` reviewer | **Not readable** (environment API refused). **Inferred: none.** Scheduled jobs on 20, 21 and 22 Dec went from created to `in_progress` in about 7 s, with no `waiting` deployment status | Deployments API |
| A0′ workflow | Registered only from PR #82's branch. Two `push` runs failed on 22 Dec 15:16 and 15:23, before the workflow file was corrected; none since. It **cannot be dispatched until PR #82 is on `main`**: its job requires `refs/heads/main` | Actions runs API; workflow file |

**Stale or changed evidence since the last report.**
- Database size: earlier reports quoted 752.6 MB. It is now 758.8 MB (+6 MB).
- PR #83's runbook says "The application does not check the schema version at startup". That is true of
  `8801c02` only. PR #80 adds the product schema gate; the runbook is amended on PR #83.
- PR #82's runbook says a direct `db.<ref>.supabase.co` URL is accepted. That host has **no IPv4 address**, and
  GitHub-hosted runners are IPv4-only. The script now refuses it with an actionable message; the runbook is
  updated.
- `docs/release/MIGRATION-POLICY.md` (PR #80) still listed the removed `retention_before_deploy` rule. Fixed.

## 2. PR dependency and merge order

**Graph (verified).**
- All four PRs branch from `8801c02`.
- PR #85 (bridge) also branches from `8801c02` and is contained in #80. #83 no longer changes `render.yaml`.
- **Local integration merge.** `8801c02` + #83 + #84 + #82 + #80 merged without conflict. The full suite then
  ran on the merged tree (results in the readiness report).
- No PR needs a rebase or amendment for merge mechanics.
- #82's workflow uses `concurrency: spatium-database`, the same group as the database workflow, so the two never run
  together.
- No PR references a file that only another unmerged PR creates.

**Order (auto-deploy ON):**

| # | Step | Deploys? | Why it is safe | Gate |
|---|---|---|---|---|
| 1 | Merge **#82** | Yes: same application | Workflow, scripts, docs and tests only; `scripts/**` is outside the ignored paths | CI green |
| 2 | Merge **#84** | Yes: same application | Workflow, scripts, tests, docs and two worker CLI files the product does not load. Removes the backup schedule and its raw logs; the restore test runs on an isolated local PostgreSQL 17 | CI green |
| 3 | Merge **#83** | No | `docs/**` and `test/**` only | CI green |
| 4 | Merge **#85**, the bridge | Yes | The same application plus the migration files, the resolved reader and the deploy guard. Runs on 039 and on every later level | CI green, deploy guard included |
| 5 | **A0′ → C1 → M1 → M2 → M3** (each separately approved) | No | No code changes; the bridge runs on every level | §5 |
| 6 | Record level 051 on **#80**, mark it ready | No | From here the deploy guard is enforced on the PR | CI green on the final head |
| 7 | Merge **#80** | Yes: the release | Its schema gate finds 051 | Owner approval |
| 8 | Verify health, then **RET → R1 → V1** (each separately approved) | No | Rows are deleted only after the live release is verified | §5 |

- **Why #80 is last.** Its schema gate refuses traffic until 051 is applied. Merged earlier it would auto-deploy an
  application that cannot serve.
- **Why #85 is needed.** The database workflow runs from `main`, and the 040–051 files exist only in #80 and #85.
- **The service is suspended now.** Render does not document whether a push is deployed, or which commit runs after a
  suspension. Merges, A0′, C1 and M1 are safe either way. **M2 (046) is not: it is BLOCKED until the live service is seen
  running the bridge** (owner rule, 23 Dec). A merge is not proof of a deploy. PR #85's migrate guard checks it.

## 3. A0′ backup preflight

**What the repository proves** (`repo.*` checks; tests in `test/product/full-backup-*.test.mjs`,
`release-preflight.test.mjs`, `public-error.test.mjs`):

| Control | Evidence in the repository |
|---|---|
| Manual only | `on: workflow_dispatch` only; no push, schedule or pull_request trigger |
| Exact confirmation | Job runs only if `inputs.confirm == 'full-backup xvlahjereqrwamjhnqhc'`; any other text skips the job |
| Main only | `github.ref == 'refs/heads/main'` |
| Environment | `environment: spatium-production` (environment secrets; reviewer if configured) |
| Least privilege | `permissions: contents: read`; checkout `persist-credentials: false`; only `SPATIUM_DATABASE_URL` and `SPATIUM_BACKUP_KEY_PRODUCTION` are referenced |
| Secrets present | Checked by name; values never printed |
| Key format | Base64 decoding to exactly 32 bytes (AES-256-GCM), checked before any work |
| Target | URL must name project `xvlahjereqrwamjhnqhc`; port **5432 only** (6543 transaction poolers cannot share pg_dump's snapshot); no `sslmode` override; TLS `verify-full` against the committed Supabase root CA |
| IPv4 | Source host must resolve to an IPv4 address (GitHub-hosted runners have no IPv6). Checked before connecting |
| Read-only source | `default_transaction_read_only`; one `REPEATABLE READ READ ONLY` exported snapshot; fails if backup/ledger tables change during the run |
| Restore isolation | Restore only into the job's local PostgreSQL 17 service container |
| Artifacts | Encrypted dump, cron definitions, config snapshot and report (`*.spatium-backup`, magic `SPATIUM-BACKUP-1`), plus `SHA256SUMS`. The upload step refuses any file without the magic header and fails if empty |
| Independent hash check | The script logs `sha256 <hash>  <file>` for every artifact. Compare the downloaded artifact (`sha256sum -c SHA256SUMS`) with the hashes **in the run log**: two independent channels |
| Restore evidence | 26 checks, including per-table row count and fingerprint, ledger preserved, cron definitions restored, views execute, append-only guards enforced. Report uploaded encrypted; log shows pass/fail names only |
| No plaintext | Plaintext only in a runner temp directory, removed in `finally`. Only ciphertext is in the upload directory |
| No data in logs | Client-tool and PostgreSQL errors are reduced to error lines with quoted and keyed values removed; the password is masked. **Found and fixed this round:** previously up to 2,000 characters of raw `pg_restore` stderr were printed, and a failed `COPY` echoes row data |
| Concurrency | `group: spatium-database` serialises with the database workflow |

**What only the owner can verify:**

| Item | State | Evidence |
|---|---|---|
| Secrets exist in `spatium-production` | **PASS (inferred, 22 Dec 10:24 UTC)** | The scheduled backup run 51033427618 passed its "missing secrets" step, which requires both names for `backup`, then connected and read the ledger. Re-confirm by name before dispatch |
| `SPATIUM_DATABASE_URL` is the **session pooler on 5432** | **BLOCKED** (owner) | Strong indirect evidence: the same secret reached production from a GitHub-hosted runner on 22 Dec, so it is not the IPv4-less direct host. The worker's backup, which also shares an exported snapshot with pg_dump, succeeded with it on 10 Dec. The port is not observable; A0′ fails closed on 6543 |
| Key is 32 bytes and has an **offline copy** | **BLOCKED** (owner) | A worker backup encrypted with the same secret succeeded on 10 Dec. The offline copy is the owner's fact; without it, the artifacts are undecryptable if the secret is lost |
| Required reviewer on `spatium-production` | **FAIL (inferred none)** | Set the reviewer, administrator bypass and branch rule as in [PRODUCTION-ACCESS.md](PRODUCTION-ACCESS.md). A written acceptance of no reviewer no longer passes: the workflows refuse to run without one |
| Branch protection on `main` | Not configured (observed) | Not an A0′ requirement. Recommended after #85: require the *Deploy guard* check, so that a pull request that removes the guard cannot be merged |

**Dispatch procedure** (only after §6 reports READY and the owner approves A0′):
1. *Actions → SPATIUM one-off full production backup → Run workflow → branch `main`*.
2. Type exactly `full-backup xvlahjereqrwamjhnqhc`.
3. Approve the pending deployment.
4. Expect `result: passed (26/26 checks)`. Record the run id and the `sha256` lines from the log.
5. Download the artifact `spatium-full-backup-<run id>`. Run `sha256sum -c SHA256SUMS`, and compare it with the
   log.
6. Decrypt one artifact offline with `scripts/ops/decrypt-backup-artifact.mjs` to prove the key works. Delete
   the plaintext afterwards.
7. Store the artifacts **outside GitHub**: retention is 30 days. Keep the key separately.

## 4. Render release protection

| Item | Live (22 Dec 23:39 UTC) | Repository |
|---|---|---|
| Auto-deploy | **ON** (`autoDeploy: yes`, `checksPass`) | `checksPass` on `main` and in every PR; pinned by PR #83's test |
| Blueprint auto-sync | ON, branch `main` | — |
| Health check | `/api/app/v1/health` | Same; pinned by PR #83's test |
| Build filter ignored paths | `docs/**`, `research/**`, `test/**`, `supabase/**`, `.github/**`, `**/*.md` | Same |
| Suspension | Suspended, `billing` (monthly quota) since 21 Dec 12:32 UTC | — |

**What stops an unsafe deploy:**
1. The deploy guard job (PR #85) fails a commit whose schema is not on production. Render deploys only when all checks pass.
2. PR #80's schema gate keeps the health path at 503 on a wrong schema. Render then cancels the deploy.
3. The migrate operation runs one approved stage, from `main`, with a verified backup at most 7 days old.

**Keep auto-deploy on.** The dashboard's *Rollback* and *Deploy a specific commit* switch it off
([rollbacks](https://render.com/docs/rollbacks), [deploys](https://render.com/docs/deploys)). Do not use them: roll back by
reverting the merge on `main` (`docs/runbooks/manual-deploy.md`, PR #83). `live.render_auto_deploy_on` fails if it is off.

## 5. Migration-stage approval matrix

- **Order.** Enforced by `scripts/release/compat.mjs` over `release/release-plan.json` (PR #80). Every single-step
  reordering of the plan is tested. A merge counts as a deploy. Unsafe orders are refused (see
  PR #80's `MIGRATION-POLICY.md` rules 8 and 9).
- **Approvals.** Each stage needs its own explicit owner approval. CI or a bot is never an approval
  (`scripts/release/state.mjs`).

| Stage | Preconditions | Evidence required to proceed | Production change | Data-loss / availability risk | Rollback / recovery | Owner approval |
|---|---|---|---|---|---|---|
| **A0′** | §6 READY: #82 / #84 / #83 / #85 merged; Render auto-deploy on with `checksPass`; reviewer configured; secrets, URL and key attested; ledger as C1 expects | Run id; `result: passed (26/26)`; `sha256` lines; offline `sha256sum -c` and one test decryption; artifacts stored outside GitHub | None. Read-only snapshot (one session on the pooler for about 10–30 min, estimate) | None to data; read load on a Free instance | Re-run; nothing to undo | **A0′** |
| **C1** | A0′ verified; ledger still equals C1's expected values (the script re-checks and aborts otherwise) | `c1-postcheck-019-025.sql` 7/7; `schema-status` ok (nothing pending at 039) | Rewrites **7 checksum cells** in `vie.schema_migrations` (019–025) to the repository's SHA-256. Original values go to `vie.audit_events` (7 rows). No DDL | None to data. Locks the ledger table up to 5 s | `c1-rollback-019-025.sql` restores the 7 original values from the audit rows | **C1** |
| **M1** (040–044) | C1 post-check ok; A0′ run id for `backup_run` (at most 7 days old); the `confirm` text that `plan` prints | Package §8 checks; `schema-status` at 044 | New columns, CHECKs, tables; `search_path` pins on 50 functions | 040's columns become lossy to drop once written. Old app compatible | Down migrations (lossless until written) | **M1** |
| **M2** (045+046) | M1 ok; **live service seen running the bridge** (blocked while suspended); outside :30/:37 | Guards present; mirror trigger and 54 MB index gone; `scan_prune()` reports `mirrorRetention: false` | 045: retention functions and owner switch; **deletes nothing**. 046: drops the mirror trigger and lookup index | The bridge is unaffected. **Only an old `8801c02` image is degraded** (5m baselines stop updating; surge alerts unaffected). ACCESS EXCLUSIVE briefly; `--lock-timeout-ms 5000` | 046 down recreates trigger and index, then `scripts/ops/sql/backfill-baseline-mirror-after-046-rollback.sql` (RR3) | **M2** |
| **RET** | D5 verified healthy (the validator refuses earlier); **D1** decided; A0′ evidence id | Policy log row; mirror rows older than 10 days reach 0 after the next :37 prune | `vie.set_retention_policy('scan_mirror_5m', true, …, '<A0′ evidence>')` | **Irreversible deletion** of mirror 5m rows older than 10 days, including **26,549 unique rows from 3–7 Dec** that exist only in A0′ | Disable the policy (stops further deletes); deleted rows return only from A0′ (RR4) | **RET + D1** |
| **M3** (047–051) | M2 ok | Storage-sample cron present; `schema-status` ok, nothing pending at 051 | Health function; view replacement; product views; storage sampling; retirement function; schema-status view and compatibility table | Old app and bridge compatible; the bridge's tooling accepts the new ledger | Down migrations (lossless) | **M3** |
| **R1** | D5 verified healthy; 050 applied (the validator refuses earlier) | Dry-run counts reviewed; `storage_cleanup_runs` rows; resolved reads unchanged | `retire_redundant_mirror_candles(n, dry_run => false)` in batches: deletes only byte-identical mirror rows | None to information (rows are duplicates of `scan_bars`). Row deletes in batches | `rematerialize_mirror_candles` while `scan_bars` holds them; A0′ | **R1** |
| **V1** | R1 complete (the validator refuses V1 before R1); maintenance window; disk headroom at least 2× the new table size (about 100 MB, estimate) | DB under 500 MB | `VACUUM (FULL, ANALYZE) vie.market_candles` with `lock_timeout '10s'` | **ACCESS EXCLUSIVE on `market_candles` for the rewrite**: scanner writes block; minutes (estimate). Needs temporary disk | Aborts cleanly on lock timeout or error (old table kept); retry in another window | **V1** |
| **D5** | 051 applied and recorded in `release/production-ledger.json` with its run; #80 ready for review with CI and the deploy guard green; D6 (Render able to run) | Render deployed the merge commit; `/api/app/v1/health` 200; release record complete | **Merging PR #80 deploys it.** Its schema gate opens only at 051 | If the gate refuses, the health check fails and Render keeps the running instance (documented behaviour, not verified on this service). With no running instance that would be an outage | Revert the merge on `main`: the result is the bridge, which runs on 051 and auto-deploys. Never the dashboard rollback | **D5** |

**Stage dependencies the validator enforces:**
- the backup before C1;
- C1 before any migration;
- the bridge on `main` before any migration;
- every migration, and its record, before D5;
- D5 before H1, and H1 before RET, R1 and V1;
- R1 before V1.

**Owner decisions:**
- D1 before RET;
- D2 / migration 052 (observation retention) is **proposed, not written**;
- D6 before D5.

## 6. Current preflight result (stage A0′)

`node scripts/release/preflight.mjs --ref origin/main --evidence docs/release/evidence/preflight-evidence-20261222.json`:
**NOT READY (FAIL)**. Evidence older than 24 h turns BLOCKED; record a new file before A0′.

| Check | Result | Clears when |
|---|---|---|
| `repo.render_auto_deploy_after_checks` | PASS | — |
| `repo.bridge_release` | FAIL | PR #85 merged |
| `repo.daily_backup_unscheduled`, `repo.daily_backup_sidecars_encrypted` | FAIL | PR #84 merged |
| `repo.a0_workflow`, `repo.a0_script`, `repo.c1_sql` | FAIL | PR #82 merged |
| `live.render_auto_deploy_on`, `live.render_health_path`, `live.render_blueprint_durable` | PASS | — |
| `live.github_environment_reviewer` | FAIL (inferred none) | Owner sets the reviewer, bypass and branch rule |
| `live.github_secrets_present` | PASS (inferred from the 22 Dec run) | Re-observe before dispatch |
| `live.github_database_url_shape` | BLOCKED | Owner attests session pooler, port 5432 |
| `live.github_backup_key_format` | BLOCKED | Owner attests 32 bytes and an offline copy |
| `live.db_ledger_precondition` | PASS | Re-observe before dispatch |

**Fixed 23 Dec 2026:** the A0′ script failed on any restored database with rows in `market_candles`. Its append-only check
queried again after the refused `DELETE` had aborted the transaction. Production has such rows, so A0′ would have failed
(safely). The rehearsal seed now covers this case.

**Verdict: production is not yet safe to enter A0′.** What remains is the owner's: four merges, one environment setting
or acceptance, and two attestations.
