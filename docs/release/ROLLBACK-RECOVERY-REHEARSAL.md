# Rollback and recovery rehearsal: release 040–051

**Where it ran:** every scenario ran on disposable PostgreSQL 17 databases and local application builds,
created and destroyed by the tests. Nothing touched production, Render or Supabase.

**What it does not show:** a rehearsal shows that the procedure and the code behave as described. It does not
show production timings, production lock contention, or that the production backup restores. That last point
is A0's own restore verification.

**Last local run:** 22 Dec 2026, on the PR #80 working tree. The CI runs are listed in the PR.

| Evidence | What runs | Where |
|---|---|---|
| RR1–RR4 | `test/integration/release-rollback.integration.mjs` | CI (integration job) |
| SG1–SG16 | `test/integration/product-schema-gate.integration.mjs` | CI |
| OC0–OC4 | `test/integration/old-app-compatibility.integration.mjs`, the `8801c02` build against the release schema | `scripts/ops/rehearse-release-compatibility.sh` (needs the old build; skipped in CI) |
| AD1–AD10 | The whole release with auto-deploy ON: old, bridge and candidate applications, every merge, stage, failed deploy and revert | `scripts/ops/rehearse-auto-deploy.mjs`; report: [AUTO-DEPLOY-REHEARSAL.md](AUTO-DEPLOY-REHEARSAL.md) |
| Old suites | `8801c02`'s own integration (117/117) and Mini App E2E (8/8) suites against the 044, 046 and 051 schemas | same script |
| A–K | Encrypted backup, restore verification, C1 apply/rollback/re-apply | PR #82 `docs/release/RECOVERY-REHEARSAL.md` (`scripts/ops/rehearse-recovery.sh`) |

**Availability:**
- Render takes traffic to a new instance only once its health check (`/api/app/v1/health`) answers 200.
- The release's health path answers 503 until the schema gate is ready.
- So a candidate that cannot validate its schema never replaces the serving instance.

This is Render's documented deploy behaviour. It was not exercised against Render here.

## Scenarios

### 1. Failure before migrations: ledger drift, or no verified backup
- **Detection:**
  - `applyMigrations` aborts with `Checksum mismatch for applied migration 019…` before applying anything.
  - `validateSchema` reports `checksum_mismatch:<version>` (RR1).
  - The validator reports `migrate_with_ledger_drift` / `reconcile_before_backup`.
  - The state machine refuses state 4 without state 3.
- **Containment:** none needed. Nothing was applied: the ledger is identical and no 040–051 object exists
  (RR1).
- **Recovery:**
  - Take and verify A0.
  - Run C1 (PR #82, rehearsed A–I).
  - Restart the plan.
- **Data-loss exposure:** none.
- **Availability:** unchanged. The old app keeps serving, or stays suspended as today.

### 2. Failure during a migration
- **Detection:** `Migration <version> failed and was rolled back: …`. Rehearsed with a lock held on
  `market_candles` and `lockTimeoutMs` 500 while applying 045 (RR2).
- **Containment:**
  - Each migration runs in its own transaction, so the failed one leaves no partial objects.
  - Earlier migrations in the batch stay applied. They are expand or operational with nothing enabled, and
    the old app runs on them (old suites; OC).
  - The old append-only trigger stays intact.
- **Recovery:**
  - Remove the cause (the lock holder; check `pg_stat_activity`).
  - Re-run the same step. It resumes at the failed migration (RR2).
  - Alternatively, leave the earlier ones applied: they are harmless.
- **Data-loss exposure:** none.
- **Availability:** old app unaffected, except while the ACCESS EXCLUSIVE lock waits. That wait is bounded by
  `lock_timeout` (5 s in the runbook). Schedule the step outside the :30 scan and the :37 prune.

### 3. Migrations succeed, then the deploy fails
**With the bridge on `main`** (the planned order) the serving instance is the bridge: it reads through the resolved view,
so nothing is degraded, and F2 below applies only to an old `8801c02` image.

- **Detection:**
  - Render deploy failure, or the health check stays 503.
  - The product logs `schema_gate_refused`.
  - The old app is still serving.
- **Containment:**
  - The old app keeps serving on the 051 schema. Its suites pass there.
  - The only reduced function is F2: baseline observations go stale because the 5m mirror is gone.
  - Surge alerts continue.
- **Recovery:**
  - (a) Fix and redeploy the candidate (preferred).
  - (b) To end the degradation without the candidate:
    1. Run 051→046 down.
    2. Run `scripts/ops/sql/backfill-baseline-mirror-after-046-rollback.sql`.

    RR3 rehearses this:
    - 6 down migrations; the ledger equals the 045 release exactly;
    - new bars are mirrored again;
    - the gap bar is missing until the backfill restores it;
    - the backfill is idempotent;
    - rolling forward afterwards is clean.
- **Data-loss exposure:** none.
  - `scan_bars` held every bar.
  - Baseline observations missed during the window are recomputed by the engine from candles.
- **Availability:** no outage. Degraded baselines last until (a) or (b).

### 4. The candidate fails its schema gate
- **Detection:**
  - `/livez` 200 while the health path `/api/app/v1/health` returns 503 `not_ready` with a reason code (`pending_migration`,
    `checksum_mismatch`, `unknown_applied_migration`, `database_unreachable`, `validation_timeout`, …).
  - The cause is in the log: `schema_gate_refused`.
- **Containment:**
  - No traffic is served and no loops or singleton start (SG8).
  - The gate never migrates (SG9).
  - Render keeps the previous instance.
- **Recovery:**
  - Fix the database state: apply the missing step, or reconcile.
  - The same process becomes ready on its next recheck, without a restart (SG8).
- **Data-loss exposure:** none.
- **Availability:** the previous instance keeps serving. A first-ever deploy would serve nothing until ready
  (fail-closed by design).

### 5. Old-app compatibility after each migration
- **Detection:** the validator (static, every CI run), plus OC0–OC4 and the old suites (rehearsal script).
- **Result:**
  - 040–045 and 047–051 are compatible.
  - 046 is degraded (F2).
  - The production backup, worker and admin schema checks refuse any 040–051 version (F1, OC1). They already
    fail on the 019–025 drift today.
  - No migration breaks an old query.
- **Containment/recovery:** as in scenario 3. F1 is covered by A0 until `main` carries the release.

### 6. Recovery from the encrypted backup
- **Rehearsed in PR #82** (scenarios B–D):
  - a complete backup: 114 tables, cron jobs and ledger;
  - AES-256-GCM artifacts, with `sha256sum -c` before decryption;
  - a restore that passes 26/26 checks (schema, data, policies, grants, functions, triggers, indexes,
    sequences, cron);
  - the decrypted dump hash equals the recorded plaintext hash;
  - the restored ledger is byte-identical, drift preserved.
- **Detection:** the A0 restore verification is a prerequisite of state 3; without it the release cannot
  proceed.
- **Data-loss exposure:** writes after the backup time are not in it. Take A0 immediately before C1/M1.
- **Availability:** a full restore replaces the database, so the app is down for the restore's duration. It
  is the last resort, not a release step.

### 7. C1 rollback
- **Rehearsed in PR #82** (scenarios E–I):
  - C1 changes exactly 7 checksum cells;
  - the rollback makes the ledger byte-identical to the original, `applied_at` included;
  - a second rollback is refused;
  - re-apply and roll back again both work;
  - the audit trail is append-only.
  A negative control shows a wrong checksum aborts C1.
- **Data-loss exposure:** none; ledger metadata only.
- **Availability:** unaffected.

### 8. Application rollback after compatible migrations
- **Evidence:** the `8801c02` build runs against the 051 schema (old suites 117/117 and 8/8; OC1–OC3).
- **Detection:** the owner decides to roll back. The validator lists what a rollback runs against
  (`app_rollback_degraded`: 046).
- **Recovery:**
  1. Revert the PR #80 merge on `main` through a pull request. `main` is then the bridge, which runs on 051 (7c).
     Its merge auto-deploys. Never use the dashboard rollback: it switches auto-deploy off.
  2. No migration is reverted. Do not go back to `8801c02` itself. The guard's rules refuse it (7a), but reverting the
     bridge also removes the guard job, so CI would not stop it unless `main` is protected and requires that check.
- **Data-loss exposure:**
  - None in the database.
  - Data written by the release into 040–051 objects stays; the old app ignores it. Examples:
    `evaluation_payload`, fundamentals tables, storage samples.
- **Availability:** no outage and no degradation.

### 9. Irreversible step: recovery from backup
- **Scope:** the only irreversible data path in this release is 045 retention, and only after the owner
  enables it.
- **Detection:** `scan_prune()` reports `mirrorRetention: true` and a non-zero `mirrorCandles`.
  `vie.retention_policy_changes` shows who enabled it, when, and with what backup evidence.
- **Containment:**
  ```sql
  vie.set_retention_policy('<policy>', false, actor, reason)
  ```
  This stops further deletion at the next prune. Every switch is recorded append-only (RR4).
- **Recovery:**
  - Restore the deleted rows from the backup into `market_candles`. The guard allows inserts.
  - RR4 rehearses the whole path:
    1. Enabling without evidence is refused.
    2. Once enabled, a 20-day-old mirror row is deleted, and `scan_bars` no longer has it.
    3. Retention is disabled.
    4. The row is restored from the backup copy and survives the next prune.
  - In production the rows come from A0, restored into a scratch database.
- **Data-loss exposure:**
  - Without a backup: mirror rows older than `scan_bars`' `bar_retention_days` (15 on production) and
    baseline observations older than 14 days.
  - Observations are recomputable from candles.
- **Availability:** unaffected. Deletion and restore are row-level.

## Not rehearsed here (owner or production-only)

- The production A0 run and its restore verification.
- C1 on production.
- M1–M3 timings under production load.
- Render itself: an auto-deploy, a cancelled deploy, and resuming the suspended service (Render does not document which
  commit it runs after a suspension).
- A backup on `main` after the merge.

**C1 on a restored copy:** C1 compares with Supabase's own apply log (`supabase_migrations`), which A0′ does not contain.
On a database restored elsewhere from A0′, C1 refuses until that log exists. In the original project it is there.

All are gated in `release/release-plan.json` and the release state machine.
