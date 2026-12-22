# SPATIUM — Production preflight and release control (operator checklist)

**Purpose.** Make the next production action deterministic, evidenced and approval-gated. This document and
`scripts/release/preflight.mjs` decide whether production may **enter** stage A0′ (the one-off full backup). They
never execute it. Nothing in this document was executed in production.

**Status labels.** Each check is one of:
- **PASS**: direct evidence;
- **FAIL**: evidence shows the control is missing;
- **BLOCKED**: no evidence or stale evidence, or only the owner can observe it.

A stage is READY only when every check it requires is PASS.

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
| `render.service` | Render API `GET /v1/services/srv-dcc1si4ipgvc738m2dm0`, or the dashboard: *Auto-Deploy*, health check path, suspension | Session or owner |
| `render.blueprint` | Render API `GET /v1/blueprints/exs-dcc1r6e8bjmc73am7rd0`: autoSync, branch, path, status, lastSync | Session or owner |
| `github.environment` | *Settings → Environments → spatium-production*: required reviewers (number), or a written owner acceptance of none | **Owner** (the API is not reachable from sessions) |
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
| Render service `spatium-mbym` | **suspended** (`billing`; "Monthly Quota Exceeded", 21 Dec 12:32 UTC); plan free; **autoDeploy `yes`, trigger `checksPass`**; health `/api/app/v1/health`; last deploy 20 Dec 11:20 (push-triggered) | Render API service + events |
| Render Blueprint `exs-dcc1r6e8bjmc73am7rd0` | autoSync **true**, branch `main`, `render.yaml`, `in_sync`, last sync 12 Dec 12:04:20Z. The last change to `render.yaml` on main was 12 Dec 12:04:16Z: sync followed within 4 s | Render API blueprint; `git log -- render.yaml` |
| Supabase `spatium-prod` | Ledger 39 rows through `039`; **32/32 checksums match the repository**; **7/7 drift rows (019–025) equal C1's expected "recorded" values**; 0 unknown; 045/051 objects absent | Read-only SQL |
| Database size | **758.8 MB** (723.6 MiB); Free threshold 500 MB | Read-only SQL |
| pg_cron jobs | `spatium-market-scan` (30 s), `spatium-liquidity-qualification` (30 s), `spatium-market-prune` (:37), `spatium-retention` (:23), `spatium-cron-history` (04:41), `spatium-wake-backstop` (every minute) | Read-only SQL |
| Nightly backup on main | Still scheduled (`17 3 * * *`); **failing every day since 12 Dec** on `checksum_mismatch` 019–025 (11 failures listed). Last successful backup was a manual run on 10 Dec, 05:51 UTC (encrypted artifact, 2.47 MB) | Actions runs API |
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
- File overlap: only **#83 ∩ #80** (`render.yaml`, `test/product/runtime-config.test.mjs`), in non-adjacent
  hunks. #83 changes the trigger; #80 changes an S05 comment.
- **Local integration merge.** `8801c02` + #83 + #84 + #82 + #80 merged without conflict. The full suite then
  ran on the merged tree (results in the readiness report).
- No PR needs a rebase or amendment for merge mechanics.
- #82's workflow uses `concurrency: spatium-database`, the same group as #84's daily job, so the two never run
  together.
- No PR references a file that only another unmerged PR creates.

**Recommended order:**

| # | Merge | Why this position | Gate before merging |
|---|---|---|---|
| 0 | — | Owner sets Render *Auto-Deploy* **Off** in the dashboard | Render shows Off (API `autoDeploy: no`) |
| 1 | **#83** | Makes "manual deploy only" durable through the Blueprint before any other merge can deploy | CI green; step 0 done |
| 2 | **#84** | Removes the failing nightly schedule. Its raw-output logging goes to a public log every day | CI green; Render still Off |
| 3 | **#82** | Puts A0′ and C1 on `main`. A0′ can only run from `main` | CI green; Render still Off |
| 4 | — | **A0′ → C1 → M1 → M2 → RET → M3 → R1 → V1** (owner, each separately approved) | §5 |
| 5 | **#80** | Last. Its product gate refuses readiness until 051 is applied | All migrations applied; D5 |

- **Why not #80 earlier.** Merging #80 does not deploy (after step 0 and #83). But it would change `main` while
  backups and migrations are in progress. Its daily-backup and admin tooling also only accept the release
  migrations once they exist.
- **#83, #84 and #82 change no application code** (`render.yaml`, workflows, scripts, docs, tests). With
  auto-deploy off, merging them deploys nothing. With auto-deploy **on**, each would trigger a rebuild and deploy
  of `main`: `render.yaml` and `scripts/**` are outside the build filter's ignored paths.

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
| Concurrency | `group: spatium-database` serialises with the daily database job |

**What only the owner can verify:**

| Item | State | Evidence |
|---|---|---|
| Secrets exist in `spatium-production` | **PASS (inferred, 22 Dec 10:24 UTC)** | The scheduled backup run 51033427618 passed its "missing secrets" step, which requires both names for `backup`, then connected and read the ledger. Re-confirm by name before dispatch |
| `SPATIUM_DATABASE_URL` is the **session pooler on 5432** | **BLOCKED** (owner) | Strong indirect evidence: the same secret reached production from a GitHub-hosted runner on 22 Dec, so it is not the IPv4-less direct host. The worker's backup, which also shares an exported snapshot with pg_dump, succeeded with it on 10 Dec. The port is not observable; A0′ fails closed on 6543 |
| Key is 32 bytes and has an **offline copy** | **BLOCKED** (owner) | A worker backup encrypted with the same secret succeeded on 10 Dec. The offline copy is the owner's fact; without it, the artifacts are undecryptable if the secret is lost |
| Required reviewer on `spatium-production` | **FAIL (inferred none)** | See §1. Either add a required reviewer (Settings → Environments → spatium-production → Required reviewers), or record a written acceptance in the evidence file (`ownerAcceptedNoReviewer`) |
| Branch protection on `main` | Not configured (observed) | Not an A0′ requirement. Recommended: require PR review and green CI before merge |

**Dispatch procedure** (only after §6 reports READY and the owner approves A0′):
1. *Actions → SPATIUM one-off full production backup → Run workflow → branch `main`*.
2. Type exactly `full-backup xvlahjereqrwamjhnqhc`.
3. If a reviewer is configured, approve the pending deployment.
4. Expect `result: passed (26/26 checks)`. Record the run id and the `sha256` lines from the log.
5. Download the artifact `spatium-full-backup-<run id>`. Run `sha256sum -c SHA256SUMS`, and compare it with the
   log.
6. Decrypt one artifact offline with `scripts/ops/decrypt-backup-artifact.mjs` to prove the key works. Delete
   the plaintext afterwards.
7. Store the artifacts **outside GitHub**: retention is 30 days. Keep the key separately.

## 4. Render release protection

| Item | Live (22 Dec 22:34 UTC) | Repository |
|---|---|---|
| Auto-deploy | **ON** (`autoDeploy: yes`, `checksPass`) | `main`: `checksPass`. PR #83: `"off"` |
| Blueprint auto-sync | ON, branch `main`, syncs within seconds of a `render.yaml` change (observed 12 Dec) | — |
| Health check | `/api/app/v1/health` | Same; pinned by PR #83's test |
| Build filter ignored paths | `docs/**`, `research/**`, `test/**`, `supabase/**`, `.github/**`, `**/*.md` | Same |
| Suspension | Suspended, `billing` (monthly quota) since 21 Dec 12:32 UTC | — |

**Safe sequence (owner):**
1. **Dashboard first.** *spatium-mbym → Settings → Auto-Deploy → Off*.
   - Why: when PR #83 merges, the merge commit is itself a push to `main` evaluated under the live trigger
     (`checksPass`). The Blueprint sync that applies `"off"` races that evaluation.
   - Turning it off first removes the race.
   - It is a setting change on a suspended service; it does not resume or deploy.
2. **Verify.** Render API or dashboard shows Auto-Deploy Off (`autoDeploy: no`). Record it as `render.service`
   evidence.
3. **Merge PR #83.**
4. **Verify durability.**
   - The Blueprint's `lastSync` is later than the merge commit time, with status `in_sync`.
   - The service still shows Off, with trigger `off`.
   - The service's events show **no** `deploy_started` for the merge commit.
   - The preflight's `live.render_blueprint_durable` compares `lastSync` with the ref's last `render.yaml` change.
5. From then on, a dashboard flip back to On is reverted at the next `render.yaml` sync, but not instantly. Re-read
   the setting before every merge.

**Unknown, not assumed.** Whether Render evaluates auto-deploy for a suspended service. Step 1 makes the answer
irrelevant.

**Not done (forbidden):** no resume, deploy, setting change or plan change.

## 5. Migration-stage approval matrix

- **Order.** Enforced by `scripts/release/compat.mjs` over `release/release-plan.json` (PR #80). Every single-step
  reordering of the plan is tested. Unsafe orders are refused; only six reviewed safe variants are accepted (see
  PR #80's `MIGRATION-POLICY.md` rule 8).
- **Approvals.** Each stage needs its own explicit owner approval. CI or a bot is never an approval
  (`scripts/release/state.mjs`).

| Stage | Preconditions | Evidence required to proceed | Production change | Data-loss / availability risk | Rollback / recovery | Owner approval |
|---|---|---|---|---|---|---|
| **A0′** | §6 READY: #83 / #84 / #82 merged; Render Off and durable; reviewer configured or accepted; secrets, URL and key attested; ledger as C1 expects | Run id; `result: passed (26/26)`; `sha256` lines; offline `sha256sum -c` and one test decryption; artifacts stored outside GitHub | None. Read-only snapshot (one session on the pooler for about 10–30 min, estimate) | None to data; read load on a Free instance | Re-run; nothing to undo | **A0′** |
| **C1** | A0′ verified; ledger still equals C1's expected values (the script re-checks and aborts otherwise) | `c1-postcheck-019-025.sql` 7/7; `schema-status` ok (nothing pending at 039) | Rewrites **7 checksum cells** in `vie.schema_migrations` (019–025) to the repository's SHA-256. Original values go to `vie.audit_events` (7 rows). No DDL | None to data. Locks the ledger table up to 5 s | `c1-rollback-019-025.sql` restores the 7 original values from the audit rows | **C1** |
| **M1** (040–044) | C1 post-check ok | Package §8 checks; `schema-status` at 044 | New columns, CHECKs, tables; `search_path` pins on 50 functions | 040's columns become lossy to drop once written. Old app compatible | Down migrations (lossless until written) | **M1** |
| **M2** (045+046) | M1 ok; outside :30/:37 | Guards present; mirror trigger and 54 MB index gone; `scan_prune()` reports `mirrorRetention: false` | 045: retention functions and owner switch; **deletes nothing**. 046: drops the mirror trigger and lookup index | **046 degrades the old app** (5m baselines stop updating until D5; surge alerts unaffected; Render is suspended now). ACCESS EXCLUSIVE briefly; `--lock-timeout-ms 5000` | 046 down recreates trigger and index, then `scripts/ops/sql/backfill-baseline-mirror-after-046-rollback.sql` (RR3) | **M2** |
| **RET** | M2 applied (the validator refuses earlier); **D1** decided; A0′ evidence id | Policy log row; mirror rows older than 10 days reach 0 after the next :37 prune | `vie.set_retention_policy('scan_mirror_5m', true, …, '<A0′ evidence>')` | **Irreversible deletion** of mirror 5m rows older than 10 days, including **26,549 unique rows from 3–7 Dec** that exist only in A0′ | Disable the policy (stops further deletes); deleted rows return only from A0′ (RR4) | **RET + D1** |
| **M3** (047–051) | M2 ok | Storage-sample cron present; `schema-status` ok, nothing pending at 051 | Health function; view replacement; product views; storage sampling; retirement function; schema-status view and compatibility table | Old app compatible (F1: old tooling refuses the new ledger; A0′ covers the gap) | Down migrations (lossless) | **M3** |
| **R1** | M3 applied (050 creates the function; the validator refuses earlier) | Dry-run counts reviewed; `storage_cleanup_runs` rows; resolved reads unchanged | `retire_redundant_mirror_candles(n, dry_run => false)` in batches: deletes only byte-identical mirror rows | None to information (rows are duplicates of `scan_bars`). Row deletes in batches | `rematerialize_mirror_candles` while `scan_bars` holds them; A0′ | **R1** |
| **V1** | R1 complete (the validator refuses V1 before R1); maintenance window; disk headroom at least 2× the new table size (about 100 MB, estimate) | DB under 500 MB | `VACUUM (FULL, ANALYZE) vie.market_candles` with `lock_timeout '10s'` | **ACCESS EXCLUSIVE on `market_candles` for the rewrite**: scanner writes block; minutes (estimate). Needs temporary disk | Aborts cleanly on lock timeout or error (old table kept); retry in another window | **V1** |
| **D5** | 051 applied; D6 (Render quota) resolved; PR #80 merged; `release.approvedCommit` set; Render Off | Manual deploy of the exact SHA; `/api/app/v1/health` 200; trigger `manual`; release record complete | Deploys PR #80's product. Its schema gate opens only at 051 | Old app degraded until this point (046). If the gate refuses readiness, the health check fails. Render does not switch traffic to an unhealthy deploy: this is documented Render behaviour, not verified on this service | Render rollback to `8801c02` (degraded by 046; documented) | **D5** |

**Stage dependencies the validator enforces:**
- the backup before C1;
- C1 before any migration;
- 045 before RET;
- 050 before R1;
- R1 before V1;
- every migration before D5;
- D5 before H1.

**Owner decisions:**
- D1 before RET;
- D2 / migration 052 (observation retention) is **proposed, not written**;
- D6 before D5.

## 6. Current preflight result (stage A0′)

`node scripts/release/preflight.mjs --ref origin/main --evidence docs/release/evidence/preflight-evidence-20261222.json`
at 22 Dec 22:50 UTC: **NOT READY (FAIL)**.

| Check | Result | Clears when |
|---|---|---|
| `repo.render_manual_deploy` | FAIL | PR #83 merged |
| `repo.daily_backup_unscheduled` | FAIL | PR #84 merged |
| `repo.daily_backup_sidecars_encrypted` | FAIL | PR #84 merged |
| `repo.a0_workflow` | FAIL | PR #82 merged |
| `repo.a0_script` | FAIL | PR #82 merged |
| `repo.c1_sql` | FAIL | PR #82 merged |
| `live.render_auto_deploy_off` | FAIL | Owner sets Auto-Deploy Off |
| `live.render_health_path` | PASS | — |
| `live.render_blueprint_durable` | PASS for today's `main`; turns FAIL when #83 merges until Render re-syncs | Blueprint syncs after #83 |
| `live.github_environment_reviewer` | FAIL (inferred none) | Owner adds a reviewer or records acceptance |
| `live.github_secrets_present` | PASS (inferred from the 22 Dec run; expires after 24 h) | Re-observe before dispatch |
| `live.github_database_url_shape` | BLOCKED | Owner attests session pooler, port 5432 |
| `live.github_backup_key_format` | BLOCKED | Owner attests 32 bytes and an offline copy |
| `live.db_ledger_precondition` | PASS | Re-observe before dispatch |

**Simulated post-merge state.** On a local merge of #83 + #84 + #82 onto `8801c02`, all six repository checks
**PASS**. The remaining items are the owner's live actions above.

**Verdict: production is not yet safe to enter A0′.** The blockers are owner-only and reversible: one dashboard
setting, three merges, one environment setting or acceptance, and two attestations. No code change is
outstanding for A0′.
