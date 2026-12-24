# SPATIUM — Release-readiness report (canonical)

Prepared 22 Dec 2026, 18:00–18:40 UTC; compatibility and orchestration sections updated for PR #80 `bcc51ed`; **production preflight re-established from live read-only evidence at 22:33–22:50 UTC (§0)**. **Nothing in this report was executed in production.**

- **Production facts** come from read-only queries (`BEGIN READ ONLY … ROLLBACK`) and the Render and GitHub read APIs.
- **Recovery and C1 results** come from disposable PostgreSQL 17 containers. They are evidence about the scripts, not about production.

This report supersedes the status sections of earlier reports where they disagree. Detailed per-migration figures
remain in `docs/release/PRODUCTION-REMEDIATION-APPROVAL-PACKAGE.md` on PR #80.

## Current plan (23 Dec 2026): Render auto-deploy stays ON

Owner decision: auto-deploy is never switched off for this release. A merge to `main` is a deploy, so the order changed.

1. Merge **#82**, **#84**, **#83**, then the bridge release **#85**. Each is safe to deploy at 039.
2. **A0′ → C1 → M1 (044) → M2 (046) → M3 (051)**, each separately approved, from `main`.
3. Record level 051 on **#80**, then merge it. The merge deploys the release.
4. Verify health, then **RET → R1 → V1**, each separately approved.

- **Order, guards and rollback:** `docs/release/AUTO-DEPLOY-RELEASE.md` (PR #85).
- **Rehearsal with the real old, bridge and candidate applications on PostgreSQL 17:** `docs/release/AUTO-DEPLOY-REHEARSAL.md` (PR #80).
- **Defect fixed:** A0′ would have failed on production data (append-only check after an aborted transaction). It had
  passed earlier rehearsals only because their `market_candles` was empty.
- **Still the owner's:** a reviewer on `spatium-production` or a written acceptance; the two attestations (database URL,
  backup key); every merge and production step.

Everything below §0 that spoke of switching auto-deploy off has been replaced. The dated observations are kept.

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
1. Merge #82, #84, #83, then #85 (see *Current plan*).
2. Re-record the evidence file.
3. Confirm that Render auto-deploy is still **on** with `checksPass`.
4. Protect `spatium-production` as in [PRODUCTION-ACCESS.md](PRODUCTION-ACCESS.md) (a written acceptance of no reviewer no longer suffices). Inferred today: **none**.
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
| PR #83 (Render manual deploy; since 23 Dec: keeps auto-deploy on) | head `d3935b4`, draft; CI green |
| PR #84 (daily backup sidecar encryption) | head `38e61f3`, draft; CI green |
| Production ledger | 39 rows, latest `039_volume_profile_baseline_ranges`. 019–025 checksum drift. 0 reconciliation audit events (C1 has not run). |
| Production database | **754,955,955 bytes (720 MiB)** at 18:20 UTC. WAL 128 MiB. `default_transaction_read_only` off. |
| Render `spatium-mbym` | Suspended since 21 Dec 12:32 UTC ("Monthly Quota Exceeded"). Live deploy `8801c02`. **Live setting: auto-deploy on, trigger `checksPass`.** |
| Blueprint | `autoSync: true` on `main`, in sync. A merge to `main` that touches a non-ignored path would trigger a deploy. |
| No duplicate PRs | #83 and #84 are the only PRs from their branches. |

## 2. Render protection (PR #83, PR #85)

- **Auto-deploy stays on**, with `autoDeployTrigger: checksPass`. `render.yaml` is unchanged from `main`.
- **PR #83** pins it: `test/product/runtime-config.test.mjs` rejects `off`, `commit`, a legacy `autoDeploy` key and a second
  trigger, and pins the region, branch, runtime, command, health check, instances and build filter.
- **PR #85** adds the deploy guard: a commit whose schema is not on production fails a check, so Render does not deploy it.
- **Runbook:** `docs/runbooks/manual-deploy.md`: what deploys, and how to roll back without switching auto-deploy off.

## 3. Database workflow backup (PR #84)

- **Schedule.** Removed; the workflow is `workflow_dispatch` only, and `backup` runs from `main` only. A schedule needs a new owner decision.
- **Restore test (fixed 23 Dec).** Runs in a throwaway loopback PostgreSQL 17 on the runner. Before, it created a scratch database on production over an admin connection without TLS. A non-loopback restore server is refused.
- **Encryption.** Every sidecar is encrypted: manifest, report, cron, config and the new `*.diagnostics.json`.
- **Plaintext.** Deleted after encryption. Any other plaintext file makes the seal step fail.
- **Upload.** `SHA256SUMS` is written. The upload runs only if the seal step printed `upload=true`, with `if-no-files-found: error` and 30-day retention.
- **Logs.** They print only allow-listed words, IDs and check names. Raw PostgreSQL errors and stderr are reported as "present (N chars withheld)" or "N lines withheld".
- **Tests:** `test/product/daily-backup-security.test.mjs`:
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
  - Consequence: a PR #80 deploy can only become healthy after C1 and migrations through 051. A deploy ahead of migrations fails Render's health check instead of serving. With auto-deploy on, PR #85's deploy guard stops such a merge from deploying at all.
  - Limit: this is effective in production only once PR #80 is deployed. The code running now (`8801c02`) has no gate.

**Old/new compatibility (PR #80 `bcc51ed`, `docs/release/MIGRATION-COMPATIBILITY.md`).** The production build
`8801c02` was run against the release schema (local PostgreSQL 17): its own integration suite 117/117 and Mini App
E2E 8/8, plus hazard tests OC0–OC4.
- 040–045 and 047–051 are compatible with it.
- **046 is a contract step**: the old 5m baseline reader gets no new bars, so baselines go stale until D5. Surge
  alerts are unaffected. The bridge release (PR #85) reads the resolved view and is not affected.
- **F1 (resolved by the bridge, whose tooling ships 040–051):** the production nightly backup, worker and admin schema checks refuse any 040–051 version. The nightly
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
2. **Render's behaviour for a suspended service** (pushes, and the commit used on resume) is not documented. The order does not depend on it.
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

| # | ID | Action | Deploys? | Gate to proceed |
|---|---|---|---|---|
| 1 | — | Merge **#82**, then **#84** | Yes, the same application | CI green |
| 2 | — | Merge **#83** | No (docs and tests) | CI green |
| 3 | — | Merge **#85** (bridge) | Yes, runs at 039 | CI green, deploy guard included |
| 4 | — | Reviewer, bypass and branch rule on `spatium-production` ([production access](PRODUCTION-ACCESS.md)); the two attestations | No | Recorded in the evidence file |
| 5 | — | `node scripts/release/preflight.mjs --ref origin/main --evidence <fresh file>` | No | **READY** (exit 0) |
| 6 | **A0** | Dispatch "SPATIUM one-off full production backup" with the confirmation string | No | `result: passed (26/26 checks)`; artifacts downloaded; key stored apart |
| 7 | **C1** | `c1-reconcile-019-025.sql` in the Supabase SQL editor, then the post-check | No | 7/7; `schema-status` ok |
| 8 | **M1** | *SPATIUM production database* → `migrate`, `through` 044, `backup_run` = the A0′ run, `confirm` = the text that `plan` prints | No | Checks in the PR #80 package §8 |
| 9 | **M2** | Same, `through` 046; outside :30/:37 | No | Mirror trigger gone; `mirrorRetention: false` |
| 10 | **M3** | Same, `through` 051 | No | Storage-sample cron present; nothing pending |
| 11 | — | On PR #80: record level 051 and the M3 run; set `release.approvedCommit`; mark ready | No | CI and deploy guard green |
| 12 | **D5** | Merge **#80** | **Yes, the release** | Render can run (D6); health 200 on the merge commit |
| 13 | **RET** | `vie.set_retention_policy('scan_mirror_5m', true, …, '<A0 evidence>')` | No | Step 12 verified; D1; mirror rows > 10 days → 0 |
| 14 | **R1** | `retire_redundant_mirror_candles(50000, true)`, review, then `false` in batches | No | `storage_cleanup_runs` rows; resolved reads unchanged |
| 15 | **V1** | `VACUUM (FULL, ANALYZE) vie.market_candles` in a window | No | DB under 500 MB |
| 16 | **D2 → M4, V2** | Migration 052 (observation retention), a separate build, then VACUUM FULL observations | — | DB headroom |

`release/release-plan.json` (PR #80) encodes this order; `scripts/release/compat.mjs` refuses unsafe reorderings.

**Trade-off:** storage is reclaimed (13–15) only after the release is verified, so the database stays above 500 MB until
Render can run. 046 stops the mirror's growth earlier, at step 9.

## 12. Release gates

| Gate | Status | Evidence |
|---|---|---|
| PRs #82, #83, #84, #85, #80: CI on the current heads | See each PR | The heads changed on 23 Dec 2026; the rows below are the 22 Dec record |
| PR #84 reviewable, CI green | **PASS** | `38e61f3`: all checks success |
| PR #82 reviewable, CI green | **PASS / pending** | `0b4ea71`: Vercel success; the main CI jobs were running when this was written. See the PR. |
| PR #80 CI on `bcc51ed` | **PASS** | Run [51181338320](https://github.com/flux-web3/vie-mavi/actions/runs/51181338320): main job (811 unit, check-migrations + release-gate incl. `migrations:release_compatibility`, validate-migrations, 167 integration incl. RR1–RR4 and SG1–SG16, container build) and Mini App E2E: success |
| Integrated recovery rehearsal A–K | **PASS** (local) | §5 |
| C1 SQL safety and rollback | **PASS** (local + CI tests) | §5 |
| Render auto-deploy on, behind CI, in the repository | **PASS** | `main`; pinned by PR #83 |
| Unsafe merge stopped before deploy | **IMPLEMENTED AND TESTED LOCALLY** (deploy guard, PR #85); not on `main` yet | AUTO-DEPLOY-REHEARSAL.md |
| `spatium-production` reviewer protection | **UNVERIFIED** | §9.1 |
| Production backup A0 | **NOT AUTHORIZED** | Step 6 |
| C1 in production | **NOT AUTHORIZED** | Step 7 |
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
| PR #80 merge (= deploy) | **NOT AUTHORIZED** | Step 12 |
| No S05 successor in the release | **PASS** | §6 |
