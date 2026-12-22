# SPATIUM — Release-readiness report (canonical)

Prepared 22 Dec 2026, 18:00–18:40 UTC; compatibility and orchestration sections updated for PR #80 `bcc51ed`; **production preflight re-established from live read-only evidence at 22:33–22:50 UTC (§0)**. **Nothing in this report was executed in production.**

- **Production facts** come from read-only queries (`BEGIN READ ONLY … ROLLBACK`) and the Render and GitHub read APIs.
- **Recovery and C1 results** come from disposable PostgreSQL 17 containers. They are evidence about the scripts, not about production.

This report supersedes the status sections of earlier reports where they disagree. Detailed per-migration figures
remain in `docs/release/PRODUCTION-REMEDIATION-APPROVAL-PACKAGE.md` on PR #80.

## 0. Production preflight (22 Dec 2026, 22:50 UTC)

The operator checklist is `docs/release/PRODUCTION-PREFLIGHT.md`. It holds:
- the live state;
- the merge order;
- the A0′ controls;
- the Render sequence;
- the A0′–D5 approval matrix.

Run the checklist with `node scripts/release/preflight.mjs --ref origin/main --evidence <file>`. It is evaluated
against `docs/release/evidence/preflight-evidence-20261222.json`.

**Verdict for A0′: NOT READY (FAIL).** Every blocker is an owner-only, reversible action:
1. Set Render *Auto-Deploy* to **Off** in the dashboard. It is live **on** (`checksPass`) today.
2. Merge #83, then #84, then #82. On a local merge onto `8801c02`, all six repository checks pass.
3. Confirm that the Blueprint synced after #83 (`lastSync` later than the merge).
4. Add a required reviewer to `spatium-production`, or record a written acceptance of none. Inferred today: **none**.
   Scheduled environment jobs start about 7 s after creation, with no `waiting` state.
5. Attest that `SPATIUM_DATABASE_URL` is the session pooler on port 5432. The direct host has no IPv4 address, and
   A0′ now refuses it before connecting.
6. Attest that the backup key is 32 bytes and has an offline copy.

**Verified live, read-only:**
- The ledger still equals what C1 expects: 32/32 checksums match the repository, the 7 drifted values equal C1's
  "recorded" values, and there are 0 unknown versions.
- Database **758.8 MB** (it was 755.0 MB at 18:20 UTC).
- Render suspended (`billing`); health path `/api/app/v1/health`.
- The nightly backup on `main` has failed every day since 12 Dec.

**Fixed this round:**
- **PR #82:** the A0′ script printed up to 2,000 characters of raw `pg_restore`/`pg_dump` stderr to the public
  Actions log. A failed `COPY` quotes row data there. The log now gets only error lines, with values removed.
  - It also refuses an IPv4-less source host.
  - The preflight script and its tests were added.
- **PR #80:** the validator accepted:
  - RET before 045;
  - R1 before 050;
  - VACUUM FULL before R1;
  - verification before the deploy.

  These orders are now refused. Every single-step move of the plan is tested.
- **PR #83:** the runbook now describes the release candidate's schema gate, and adds a post-merge "no deploy
  started" check.

**Local evidence (not CI, not production).**
- The integration merge of `8801c02` + #83 + #84 + #82 + #80 has no conflicts.
- On that tree:
  - unit 858/858;
  - `check-migrations` + `release-gate`, including `migrations:release_compatibility`;
  - `validate-migrations` exit 0;
  - PostgreSQL 17 integration: 167 pass, 0 fail (5 old-build tests skip);
  - Mini App E2E 16/16.
- Recovery rehearsal A–K against the modified backup script and that release tree: **REHEARSAL PASSED** (26/26
  restore checks; C1 apply, rollback and re-apply).

## 1. Starting state (18:20 UTC; superseded by §0 where they differ)

| Item | Value |
|---|---|
| `main` | `8801c02`. All branches below are 0 commits behind it. |
| PR #80 (release candidate, `claude/spatium-builds-15-21`) | head `58cdb3f`, draft |
| PR #82 (one-off full backup, C1 SQL, rehearsal) | head `0b4ea71`, draft |
| PR #83 (Render manual deploy) | head `d3935b4`, draft; CI green |
| PR #84 (daily backup sidecar encryption) | head `38e61f3`, draft; CI green |
| Production ledger | 39 rows, latest `039_volume_profile_baseline_ranges`. 019–025 checksum drift. 0 reconciliation audit events (C1 has not run). |
| Production database | **754,955,955 bytes (720 MiB)** at 18:20 UTC. WAL 128 MiB. `default_transaction_read_only` off. |
| Render `spatium-mbym` | Suspended since 21 Dec 12:32 UTC ("Monthly Quota Exceeded"). Live deploy `8801c02`. **Live setting: auto-deploy on, trigger `checksPass`.** |
| Blueprint | `autoSync: true` on `main`, in sync. A merge to `main` that touches a non-ignored path would trigger a deploy. |
| No duplicate PRs | #83 and #84 are the only PRs from their branches. |

## 2. Render protection (PR #83)

- **Change.** `render.yaml` sets `autoDeployTrigger: "off"`. Blueprint auto-sync stays on, so after merge the sync *applies* "off" instead of restoring `checksPass`.
- **Tests.** `test/product/runtime-config.test.mjs` (7/7):
  - It rejects `commit`, `checksPass`, legacy `autoDeploy: true|yes` and a second trigger key.
  - It pins the region, branch, runtime, Dockerfile, command, health check, instances and the exact build-filter list.
  - Negative controls: trigger `commit`, trigger `checksPass`, an added filter path, another region and another health path each fail the test.
- **Runbook.** `docs/runbooks/manual-deploy.md` covers the owner's manual deploy after migrations.
- **CI:** green.
- **Owner dashboard actions (not done here):**
  - after merge, confirm the service shows auto-deploy **Off**;
  - deploy manually only per that runbook.

## 3. Daily backup (PR #84)

- **Schedule.** Removed; the workflow is `workflow_dispatch` only. It stays manual until its restore check no longer uses production storage.
- **Encryption.** Every sidecar is encrypted: manifest, report, cron, config and the new `*.diagnostics.json`.
- **Plaintext.** Deleted after encryption. Any other plaintext file makes the seal step fail.
- **Upload.** `SHA256SUMS` is written. The upload runs only if the seal step printed `upload=true`, with `if-no-files-found: error` and 30-day retention.
- **Logs.** They print only allow-listed words, IDs and check names. Raw PostgreSQL errors and stderr are reported as "present (N chars withheld)" or "N lines withheld".
- **Tests:** `test/product/daily-backup-security.test.mjs`, 9/9:
  - encryption round trip;
  - plaintext deletion and unexpected-plaintext rejection;
  - checksum verification and upload gating after a failed seal;
  - sanitisation of a connection string, password, a Supabase token shape and PostgreSQL error text.
- **Other checks:** actionlint clean; CI green.

## 4. One-off full backup (PR #82)

| Requirement | Evidence |
|---|---|
| Manual only, `main` only, confirmation string | `if:` on the job; pinned by `full-backup-workflow.test.mjs` |
| Environment `spatium-production` | Declared in the job and pinned by the test. **Required reviewers: UNRESOLVED** (the environments API returns 403 to this session). Runs start the same second they are created, which suggests no reviewer. **Do not assume one is configured.** |
| Read-only source | `default_transaction_read_only = on`; one `REPEATABLE READ, READ ONLY` exported snapshot shared by every dump; `source_not_written` check compares the write-evidence tables before and after |
| Port 5432 only | `full-backup-target.test.mjs` (9): ports 6543 (shared and dedicated poolers), other projects and other hosts are refused |
| Coverage | `vie`, `vie_app`, `vie_pub` with every row (incl. `scan_bars`, `scan_requests`, the ledger) + `cron.job` + configuration snapshot |
| Encryption | AES-256-GCM per artifact; only `SPATIUM-BACKUP-1` files plus `SHA256SUMS` are uploaded |
| Integrity | SHA-256 before decryption (`sha256sum -c`) and of the plaintext after decryption (recorded in the encrypted report) |
| Retention | 30 days |
| Restore | Local PostgreSQL 17 service container only; restore host must be loopback |
| Fails safely | Missing or malformed key (not 32 bytes base64), wrong confirmation, non-`main` ref, wrong project, wrong port → job skipped or aborted before any dump |
| CI on `0b4ea71` | See §12 |

## 5. Integrated recovery rehearsal (A–K)

`scripts/ops/rehearse-recovery.sh`; full log in `docs/release/RECOVERY-REHEARSAL.md`.

**Result: all 11 steps PASS** on repository `b8bd195` with release tree `ecc34eb`:

- **A.** Ledger 001–039 with the exact 019–025 drift, real pg_cron, data in 24/114 tables.
- **B–D.** Complete backup: 114 tables, 1 cron job, 39 ledger rows, 7 drift entries. AES-256-GCM, `sha256sum -c`, decrypted dump hash equal to the recorded one. Restore checks 26/26. Restored ledger byte-identical to the original.
- **E–G.** C1: exactly 7 checksum cells changed and 32 rows untouched; post-check 7/7; status ok.
- **H.** Rollback: byte-identical to the original and to the backup copy; second rollback refused.
- **I.** Re-apply: identical result; third apply refused; migrate applies 0.
- **J.** Release-tree plan 040→050 with `appliesNothing`.
- **K.** Nothing deployed, cleaned, pruned or vacuumed.

**Negative control.** A corrupted expected checksum aborts C1 at E with nothing written.

**Regression tests in CI.** `c1-sql-safety.test.mjs` (7) and `full-backup-workflow.test.mjs` (7) were each checked against deliberate weakenings, which fail them.

## 6. Migrations 040–051

All 11 are pending in production; none of their objects exist. Each runs in its own transaction, and its ledger
row is written in the same transaction.

| # | Effect | Destructive / irreversible | Locks | Rollback limit | Verify after |
|---|---|---|---|---|---|
| 040 | +2 columns, 2 CHECKs on `strategy_evaluations` | No | ms, ACCESS EXCLUSIVE on a 544 kB table | Lossy once generic payloads are written | `\d vie.strategy_evaluations` |
| 041 | Pins `search_path` on 50 functions | No | catalog, ms | Lossless | `proconfig` on all 50 |
| 042–044 | New fundamentals/forecast tables (sources disabled, forecasts `NOT_RELEASED`) | No | new objects | Drop (empty) | objects exist; no source enabled |
| **045** | Retention functions (mirror 10 d, observations 14 d). Delete guards on `market_candles` and observations replace the append-only triggers. New `scan_prune`. Owner switch `vie.set_retention_policy` with append-only log `vie.retention_policy_changes`. | **Applying it deletes nothing** (PR #80 `bcc51ed`). Deletion starts only after the owner enables a policy with backup evidence (step **RET**, decision D1). The hourly `spatium-market-prune` (:37) then deletes mirror 5m rows older than 10 days, **including 26,549 rows from 3–7 Dec that exist nowhere else.** | DROP/CREATE TRIGGER take ACCESS EXCLUSIVE and queue behind the scanner. Use `--lock-timeout-ms 5000`. | **Rows deleted after RET return only from the A0 backup** (rehearsed: RR4) | guards present; `scan_mirror_retention_days()` = 10; `scan_prune()` reports `mirrorRetention: false` |
| **046** | `market_candles_resolved` view (security_invoker); drops the mirror trigger and the 54 MB lookup index; CHECK `bar_retention_days >= 9` | No rows deleted; stops mirroring | ACCESS EXCLUSIVE on `scan_bars` and `market_candles` (not CONCURRENTLY: inside the transaction) | Down recreates the trigger and index, with no backfill. After a rollback to `8801c02`, run `scripts/ops/sql/backfill-baseline-mirror-after-046-rollback.sql` (RR3). | trigger absent; view readable by `vie_engine` |
| 047 | `operational_health()` (invoker, read-only) | No | ms | Lossless | function exists |
| 048 | Replaces view `v_fi_surge_explanations` (+2 columns) | No | brief | Lossless | |
| **049** | `vie_app.v_public_volume_surges`: last 48 h of surges plus the latest investigation status; `REVOKE ALL FROM PUBLIC`; SELECT for `vie_product_app` only if that role exists | No. Exposure is limited to the product role. | ms | Lossless | role grants (product yes, `anon`/`authenticated` no) |
| **050** | Storage samples, forecast, cleanup audit table (append-only); `retire_redundant_mirror_candles(limit, dry_run = true)`; daily cron `spatium-storage-sample` | Apply deletes nothing. Retirement (**R1**) deletes only byte-identical mirror rows, and only when the owner runs it with `dry_run => false`. | ms | Down does not restore retired rows; `rematerialize_mirror_candles` does, while `scan_bars` still has them | `cron.job` has the new job; dry run returns candidates |
| 051 | Product schema status (PR #80): read-only view `vie_app.v_schema_migrations` (version, checksum, `previous_release_compatible`) for `vie_product_app`; append-only `vie.schema_migration_compatibility` (declarations from 052 on); no SECURITY DEFINER, no `vie` USAGE | No | ms | Lossless | product role can select; `schema-status` ok |

**Code dependencies and deploy order.**
- Reads in the PR #80 code go through `candleReadRelation()`. It uses `vie.market_candles_resolved` when present and falls back to `vie.market_candles` otherwise.
- The direct `market_candles` references are:
  - the REST collector's insert and its identical-row check (a writer);
  - the retention policy registry (`deletable: false`).

  No reader bypasses the view.
- The PR #80 code writes `evaluation_payload` (040) and reads `v_public_volume_surges` (049).
- **Finding (resolved in PR #80 `4891ac2`): migrate-before-deploy is now enforced by the product itself.**
  - Before: Render runs `apps/product/dist/main.js` (`render.yaml` `dockerCommand`), which performed no schema-version check. Only the worker refused pending or drifted schemas, and Render does not run the worker.
  - Now: the product's startup schema gate (`apps/product/src/schema-gate.ts`, migration 051 `vie_app.v_schema_migrations`) applies the worker's exact rule: every shipped migration applied, no unknown version, no checksum drift. Until it passes, the Render health path and every route return 503 and no background loop starts. It fails closed on an unreachable database, query errors, permission errors and timeouts, and it never runs migrations.
  - Evidence: 16 PostgreSQL 17 integration tests with the real product role (including connection loss after readiness, a migration applied while running, and pool safety under a locked ledger), 7 unit tests, 051 smoke up/down/re-apply, and PR #80 CI (see docs/release/PRODUCT-SCHEMA-GATE.md).
  - Hardened in `bcc51ed`: database-side statement and lock timeouts; single-flight validation; two consecutive availability failures tolerated while ready (fail-closed at start and on any schema fault); newer versions tolerated only when declared previous-release compatible.
  - Consequence: a PR #80 deploy can only become healthy after C1 and migrations through 051. A deploy ahead of migrations fails Render's health check instead of serving. PR #83 (auto-deploy off) remains required so that a merge does not trigger a deploy.
  - Limit: this is effective in production only once PR #80 is deployed. The code running now (`8801c02`) has no gate.

**Old/new compatibility (PR #80 `bcc51ed`, `docs/release/MIGRATION-COMPATIBILITY.md`).** The production build
`8801c02` was run against the release schema (local PostgreSQL 17): its own integration suite 117/117 and Mini App
E2E 8/8, plus hazard tests OC0–OC4.
- 040–045 and 047–051 are compatible with it.
- **046 is a contract step**: the old 5m baseline reader gets no new bars, so baselines go stale until D5. Surge
  alerts are unaffected.
- **F1:** the production nightly backup, worker and admin schema checks refuse any 040–051 version. The nightly
  backup already fails today on the 019–025 drift (scheduled runs since 13 Dec, read-only from run logs). A0 is
  the release's backup until PR #80 is on `main`.
- `scripts/release/compat.mjs` checks every classification against the SQL and walks the planned sequence
  (`release/release-plan.json`). It runs in CI inside `release-gate`. `scripts/release/state.mjs` keeps the
  nine-state release record. Rollback rehearsals RR1–RR4: `docs/release/ROLLBACK-RECOVERY-REHEARSAL.md`.

**S05.** No successor exists in the release. S05-v2/v3/v4 were removed from PR #80; S05-v1 remains only as immutable
research evidence; the strategy engine is disabled in production (`SPATIUM_STRATEGY_ENGINE_ENABLED` false).

## 7. Storage

| Measure (18:20 UTC) | Value |
|---|---|
| Database | 720 MiB. The Free plan goes read-only above 500 MB (Supabase docs, retrieved 22 Dec) and has a 1 GB disk. Not yet enforced. |
| Largest relations | `market_candles` 290.7 MiB; `scan_bars` 171.1; `volume_baseline_observations` 165.4; `bot_messages` 36.7; `liquidity_assessments` 14.2 |
| Writes, last 24 h | 82,276 `market_candles` rows (≈ 22 MB gross at ~277 B/row). Since Render was suspended, observations get no writes. |
| Measured growth | 718.8 → 720.0 MiB over 15:23–18:20 (~0.4 MiB/h). New candle rows are filling free space left by the 18 Dec manual cleanup. **When that space runs out, growth returns to ~20 MB/day.** The amount of free space left is UNVERIFIED (pgstattuple was not run). |
| 5m duplication (14:14) | 931,500 of 957,557 mirror rows are byte-identical to `scan_bars`. 26,549 rows (3–7 Dec) are the only copy. |
| `scan_bars` | 15-day retention, pruned hourly; 1.04 M live, 208 k dead (space is reused, not returned) |

**Projected size after each step.** These are estimates. A DELETE returns no space; only DROP INDEX and VACUUM FULL do.

| Step | Database |
|---|---|
| Today | 720 MiB |
| 045 | No change; stops unbounded mirror growth |
| 046 | About −54 MB (index dropped) |
| 050 + R1 | No change; about 258 MB becomes reusable |
| V1: VACUUM FULL `market_candles` | About −200 to −215 MB, to **roughly 455–470 MiB, under 500** |

**VACUUM FULL is required for quota relief**, not for correctness.
- Run it only after 046 and R1.
- It needs a maintenance window: it takes ACCESS EXCLUSIVE and needs about twice the new table size in free disk.

**Recommended retention policy** (owner decides):
- `scan_bars` 15 days (unchanged).
- Mirror: stopped by 046; redundant rows retired by R1.
- **D1: accept a rolling ~15-day 5m history.** The 26,549 unique Dec rows are then archived only in the A0 backup.
- 1d candles kept in full (small).
- Observations: **D2.** 045's 14 days is not viable on Free (~220–350 MB). Choose 2–3 days via a new migration 052, then V2.
- Next candidate after that: `bot_messages` (36.7 MiB, no retention policy).

No cleanup and no paid upgrade were performed.

## 8. Security evidence

- No production write was made. The only production session was read-only. C1 audit events remain 0.
- No secret, key, connection string or token appears in any log, artifact or test fixture. The fake tokens in tests are built at runtime.
- Both backup workflows upload only encrypted files and fail closed.
- No workflow has a schedule or push trigger. Actions are pinned to full SHAs. Tokens are `contents: read`.

## 9. Unresolved or unverifiable

1. **`spatium-production` required reviewers: inferred NONE** (API 403; scheduled environment jobs show no `waiting` state). The owner must add one or record acceptance before A0′ (preflight `live.github_environment_reviewer`).
2. **The live Render setting is still `checksPass`.** It changes only when PR #83 merges and the Blueprint syncs; the owner confirms in the dashboard.
3. **Port of the `SPATIUM_DATABASE_URL` secret: unknown.** It is not the direct host: the secret reached production from a GitHub-hosted runner on 22 Dec, and the direct host has no IPv4 address. The script refuses any port other than 5432, and any host without IPv4, before connecting.
4. **Free space inside `market_candles`: unknown**, so the date when fast growth resumes is unknown.
5. **The Render quota cause** shows on the owner's billing page (D6).
6. **Rehearsal limits:** production data volume, Supabase-managed roles and runner duration are only measured by the real run.

## 10. Rejected shortcuts

These were not done, and should not be:
- weakening a test or guard;
- running C1 or the backup against production;
- applying migrations;
- resuming or deploying Render;
- changing Render or GitHub settings;
- cleanup, retention or VACUUM.

## 11. Production approval sequence

Each step needs its own owner approval. A later step never authorises an earlier one, and vice versa.

| # | ID | Action | Who and where | Gate to proceed |
|---|---|---|---|---|
| 0 | — | Set auto-deploy **Off** on `spatium-mbym` *before* any merge (removes the race between the merge commit's `checksPass` evaluation and the Blueprint sync) | Owner, Render dashboard | API `autoDeploy: no` |
| 1 | — | Merge **PR #83** | Owner, GitHub | CI green; step 0 done |
| 2 | — | Confirm the Blueprint synced after the merge and auto-deploy is still **Off**; no `deploy_started` for the merge commit | Owner, Render dashboard | `lastSync` > merge time |
| 3 | — | Configure a required reviewer on `spatium-production`, or accept none explicitly | Owner, GitHub settings | Decision recorded |
| 4 | — | Merge **PR #84**, then **PR #82** (no deploy, because of step 2) | Owner | CI green |
| 4a | — | `node scripts/release/preflight.mjs --ref origin/main --evidence <fresh file>` | Owner | **READY** (exit 0) |
| 5 | **A0** | Dispatch "SPATIUM one-off full production backup" with the confirmation string | Owner | Log `result: passed (26/26 checks)`; artifacts downloaded; key stored apart from them |
| 6 | **C1** | `c1-reconcile-019-025.sql` in the Supabase SQL editor, then the post-check | Owner | Post-check 7/7; `schema-status` ok |
| 7 | **D1, D2** | Product decisions: 5m history window; observation retention | Owner | Recorded |
| 7a | — | `node scripts/release/compat.mjs` on the approved PR #80 commit; record it in the release state machine (`scripts/release/state.mjs`) | Owner | `release compatibility: OK`; acknowledged warnings accepted |
| 8 | **M1** | `migrate --to 044 --lock-timeout-ms 5000` | Owner | Checks in the PR #80 package §8 |
| 9 | **M2** | `migrate --to 046 --lock-timeout-ms 5000` (deletes nothing) | Owner, outside :30/:37 | Guards present; mirror trigger gone; DB about −54 MB; `mirrorRetention: false` |
| 9a | **RET** | `vie.set_retention_policy('scan_mirror_5m', true, …, '<A0 evidence>')`; the hourly prune then deletes mirror rows older than 10 days | Owner, needs D1 | Mirror rows > 10 days → 0; policy log entry present |
| 10 | **M3** | `migrate --to 051_product_schema_status --lock-timeout-ms 5000` (047–051) | Owner | Storage-sample cron present; `schema-status` ok, nothing pending |
| 11 | **R1** | `retire_redundant_mirror_candles(50000, true)`, review, then `false` in batches | Owner | `storage_cleanup_runs` rows; resolved reads unchanged |
| 12 | **V1** | `VACUUM (FULL, ANALYZE) vie.market_candles` in a window | Owner | DB under 500 MB |
| 13 | **M4, V2** | Write, test and apply migration 052 (observation retention), then VACUUM FULL observations | Separate build, then owner | DB headroom |
| 14 | **D6** | Render availability: wait for the quota reset (no paid upgrade without a decision) | Owner | Service can run |
| 15 | **D5** | Merge **PR #80**, set `release.approvedCommit`, manual deploy per `manual-deploy.md` | Owner | All of 8–10 applied; health check passes |

The order 5→6→8→9→9a→10→11→12→15 is what `release/release-plan.json` encodes. The validator refuses any reordering that deploys before 051, migrates before C1 or a verified A0, or enables retention without D1.

## 12. Release gates

| Gate | Status | Evidence |
|---|---|---|
| PR #83 reviewable, CI green | **PASS** | `d3935b4`: Typecheck/tests/PG integration, Mini App E2E, Vercel all success |
| PR #84 reviewable, CI green | **PASS** | `38e61f3`: all checks success |
| PR #82 reviewable, CI green | **PASS / pending** | `0b4ea71`: Vercel success; the main CI jobs were running when this was written. See the PR. |
| PR #80 CI on `bcc51ed` | **PASS** | Run [51181338320](https://github.com/flux-web3/vie-mavi/actions/runs/51181338320): main job (811 unit, check-migrations + release-gate incl. `migrations:release_compatibility`, validate-migrations, 167 integration incl. RR1–RR4 and SG1–SG16, container build) and Mini App E2E: success |
| Integrated recovery rehearsal A–K | **PASS** (local) | §5 |
| C1 SQL safety and rollback | **PASS** (local + CI tests) | §5 |
| Render auto-deploy off in the repository | **PASS** | PR #83 |
| Render auto-deploy off in the live service | **BLOCKED** | Needs steps 1–2 |
| `spatium-production` reviewer protection | **UNVERIFIED** | §9.1 |
| Production backup A0 | **NOT AUTHORIZED** | Step 5 |
| C1 in production | **NOT AUTHORIZED** | Step 6 |
| Migrations 040–051 | **NOT AUTHORIZED** | Steps 8–10 |
| Storage under 500 MB | **BLOCKED** | Needs 045/046/050 + R1 + V1 |
| Migrate-before-deploy enforcement | **IMPLEMENTED AND TESTED** in PR #80 (product schema gate, migration 051); effective in production only once deployed | §6 finding; PRODUCT-SCHEMA-GATE.md |
| Old/new compatibility of 040–051 | **TESTED LOCALLY**: 046 degraded, others compatible; F1 recorded | PR #80 MIGRATION-COMPATIBILITY.md; rehearsal script |
| Release compatibility validator | **IMPLEMENTED AND TESTED**; in CI via `release-gate` | PR #80 `scripts/release/compat.mjs` |
| Release state machine | **IMPLEMENTED AND TESTED**; no record started (nothing approved) | PR #80 RELEASE-STATE-MACHINE.md |
| 045 deletion gated by the owner | **IMPLEMENTED AND TESTED** (smoke_045, OC3, RR4) | PR #80 |
| Rollback rehearsals RR1–RR4 | **PASS** (local + CI) | PR #80 ROLLBACK-RECOVERY-REHEARSAL.md |
| Migration 052 (observation retention) | **PROPOSED**: not written, not applied | D2 |
| Render service running | **BLOCKED** | Quota suspension (D6) |
| PR #80 deploy | **NOT AUTHORIZED** | Step 15 |
| No S05 successor in the release | **PASS** | §6 |
