# SPATIUM — Production backup, storage remediation and release approval package

Status: **proposed — nothing in this document has been executed in production.**
Prepared 22 Dec 2026 from read-only production queries, run in `BEGIN READ ONLY` transactions through the Supabase management connector, between 14:14 and 14:39 UTC. The repository facts come from candidate branch `claude/spatium-builds-15-21`; PR #80 carries the exact SHA.
No production migration, write, deletion, cleanup, VACUUM, configuration change or deployment was made while preparing it.

Note (22 Dec, release safety build): mirror-row retirement was called C1 here and is now **R1**. **C1** means only the 019–025 checksum reconciliation (`docs/release/sql/c1-*.sql`, PR #82).

Every operation below that writes, deletes or locks production has an approval ID (A0, M1…M5, R1, V1, V2, D1…D6). Each ID needs its own owner approval: approving one approves nothing else.

---

## 0. Situation summary (read first)

| Fact | Value | Evidence |
|---|---|---|
| Product (Render `spatium-mbym`) | **Suspended** since 21 Dec 2026 12:32:35 UTC (`Monthly Quota Exceeded`) | Render events `suspender_added`, `service_suspended`. Last deploy `8801c02` (20 Dec). |
| Database size (`pg_database_size`) | **752.6 MB** at 14:38 UTC (747.3 MB at 14:14) | read-only query |
| WAL | 134.2 MB (9 segments); `max_wal_size` 1 GB, `wal_keep_size` 0, `archive_mode` on, no replication slots | `pg_ls_waldir()`, `pg_settings` |
| Estimated disk use | ~890 MB of the Free plan's **1 GB** disk: cluster ~765 MB + WAL 134 MB, before system files | derived |
| Current growth | **~4.5 MB/hour.** 14,985 5-minute mirror rows/hour, because the scanner is backfilling bars back to 7 Dec for 116 series and the mirror trigger copies each one into `market_candles`. Plus 1,200 1d rows/hour. | `market_candles.ingested_at`, last hour |
| Read-only mode | **Not enforced yet.** `default_transaction_read_only` is off. | `pg_settings`, `pg_db_role_setting` |
| Migration ledger | 39 rows; latest `039_volume_profile_baseline_ranges` | `vie.schema_migrations` |

**Quota assumptions corrected** (source: Supabase docs, *Database size*, retrieved 22 Dec 2026):
- The Free plan includes a **1 GB disk**, not 2 GB.
- The project enters read-only mode when **database size exceeds 500 MB**. At 752.6 MB it is already 252 MB over that threshold, and enforcement can happen at any moment.
- Read-write is restored automatically once usage drops below 95% of disk size.
- An owner can temporarily override read-only mode for a session (`SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE`) to delete data and vacuum.
- **Implication:** at the measured backfill rate, the ~110 MB of remaining disk headroom lasts about a day. WAL from any large DELETE or VACUUM FULL also needs disk. **Storage remediation is time-critical; the order below is designed around this.**

The Render suspension is a separate cause of downtime. No database step fixes it. The quota resets at the start of the month, or the owner can change plans, which is paid and needs a separate decision (D6).

---

## 1. Backup — ID, location, checksum and restore result

### 1.1 Production backup: **BLOCKED (not attempted)**

Exact blockers:

1. This session has no production database credentials, no backup destination and no encryption key. Their presence was checked by variable name only; no value was printed.
2. The Supabase connector runs SQL only. It cannot run `pg_dump`.
3. No owner machine was attachable to this session.

The owner therefore runs the backup (approval **A0**).

> Per the brief's stop rule, no production migration may run until A0 has produced a backup whose restore report says `result: passed`.

### 1.2 Coverage gap closed in code (commit `f3ee60b`)

- **Problem.** The Build 24 operational backup leaves out the rows of `vie.scan_bars` and `vie.scan_requests`. Its manifest says so; it is not a complete backup.
- **Fix.** `backup:run --coverage complete` keeps every row of every table in `vie`, `vie_app` and `vie_pub`. `scripts/ops/backup-and-restore-test.sh` now uses this mode **by default**.
- **Cron definitions.** Five of the six production pg_cron jobs were created outside the migrations, so a schema dump would not reproduce them. The `cron.job` definitions are therefore captured from the same snapshot as a second encrypted artifact (`<id>.cron.spatium-backup`). The manifest records only the jobs' names and schedules, plus a SHA-256 hash of each command. The restore test verifies that artifact (checksum, authenticated decryption, readable archive) but does not load it, because the isolated restore has no pg_cron.
- **Not dumped, by design:** the Supabase platform schemas (`auth` with 59 rows, `storage`, `realtime`, `net`, `vault`, `supabase_migrations`). They are managed by the platform, and `vault` holds secrets, which are never exported.
  - `auth` has 59 rows. If the owner wants those exported, that needs a separate decision and a separate artifact; it is not part of this package.
  - The application's data and roles live in `vie`, `vie_app` and `vie_pub`.

### 1.3 Restore proof — local rehearsal (NOT production evidence)

Same script, same code path, run against a disposable PostgreSQL 17 seeded with all 50 migrations and synthetic scanner data. These are local results, not CI or production verification.

| Item | Result |
|---|---|
| Backup ID | `bk-20261222t143305-63d757b6` (rehearsal; deleted with the container) |
| Coverage | `complete`; `dataExcluded: []` |
| Artifact | 869,840 bytes; SHA-256 `42167df538d83aac09bda0436dc189d1a308fd067c30e17cf67a3dc663aa017f`. Cron artifact SHA-256 `267ab4a2…a69a2`. |
| Migration version in manifest | `050_storage_growth_control` (50 rows) |
| Scanner rows | `vie.scan_bars` 5,000 and `vie.scan_requests` 1, row count and md5 recorded and matched after restore |
| Objects compared | 136 tables, 21 views, 119 functions, 120 triggers, 1,253 constraints |
| Restore checks | 26/26 passed: isolation, artifact checksum, decryption, plaintext hash, archive readable, coverage, cron definitions, restore, schemas, migrations match manifest, migration checksums against files, table integrity, views, triggers, constraints, functions, publication reader isolation, append-only enforced, signal lifecycle replay, portfolio reconciliation, report snapshot hashes, coverage report hashes, notification outbox, rights evidence |
| Key hygiene | The key value does not appear in any artifact, manifest or report |

Automated test `[P1]` in `test/integration/backup.integration.mjs` proves the same, plus that the restored copy is independent of the source: deleting rows in the restore leaves the source unchanged. Locally the backup suite passes 7/7. The staged-migration test (`[MIG-STAGE]`) and the baseline-pass test pass 2/2.

### 1.4 Owner procedure — approval **A0**

Run on an owner-controlled machine with local PostgreSQL 17 client tools:

```sh
export SPATIUM_ENVIRONMENT=production
export SPATIUM_SOURCE_DATABASE_URL='<owner-held Supabase session-pooler or direct URL, sslmode=require>'
export VIE_DATABASE_SSL_MODE=require
export SPATIUM_BACKUP_DESTINATION_DIR=/durable/path/spatium-backups      # not /tmp
export SPATIUM_BACKUP_KEY_REFERENCE=production
export SPATIUM_BACKUP_KEY_PRODUCTION="$(cat /secure/key.b64)"            # 32 random bytes, base64; store apart from the artifacts
export SPATIUM_BACKUP_PG_BIN_DIR=/usr/lib/postgresql/17/bin
export SPATIUM_BACKUP_PRODUCTION_DESTINATION_APPROVED=true
bash scripts/ops/backup-and-restore-test.sh                              # coverage=complete by default
```

What the run does:
- Writes one row each to `vie.backup_jobs` and `vie.backup_manifests` in production. **A0 approves these two small writes.**
- If read-only mode is enforced first, `backup:run` fails while recording the job. In that case, use the override in §0 for that session only, as an explicit part of A0.

Record from the output:
- backup ID;
- both artifacts' SHA-256 (manifest `artifact.sha256` and `cronJobs.artifact.sha256`) and byte sizes;
- `migrations.at(-1)` (expect `039_volume_profile_baseline_ranges`);
- the restore report's `result: passed` with no `failedChecks`.

Copy the artifacts to a second durable location. Keep the key separately; without it the backup cannot be restored.

Expected size: the custom-format dump of ~750 MB is very roughly 150–300 MB compressed. This is an estimate, not a measurement.

---

## 2. Live size and breakdown (14:14–14:38 UTC)

| Relation | Total | Detail | Rows |
|---|---|---|---|
| `vie.market_candles` | **303.0 MB** | heap ~186, indexes ~113: `pkey` 53.8, `baseline_5m_lookup` 53.8 | 1,078,076 live. 5m mirror: 957,557 rows (3 Dec → now). 1d: 120,522 rows (oldest 4 Nov 2025). |
| `vie.scan_bars` | 179.3 MB | `pkey` 39.6 | 1,034,553 live, 191,318 dead (reused by autovacuum, not returned) |
| `vie.volume_baseline_observations` | 173.4 MB | `pkey` 37.3 | 291,823 (13 Nov → 21 Dec 12:25; none since Render suspended) |
| `vie.bot_messages` | 38.5 MB | TOAST 27.9 | 550–1,330/day before suspension |
| `vie.liquidity_assessments` | 14.5 MB | | |
| `vie.market_alerts` | 8.9 MB | | |
| `cron.job_run_details` | 4.9 MB | trimmed daily by `spatium-cron-history` | |
| `vie.volume_surge_events` | 4.5 MB | | |
| schema `vie` | 647 MB | 84 tables | |
| schema `vie_app` | 47 MB | 26 tables | |

**Mirror duplication:**
- 931,500 of the 957,557 5m mirror rows are byte-identical to a `scan_bars` row.
- 26,549 mirror rows (3–7 Dec) are older than any `scan_bars` row (`scan_bars` begins 7 Dec 14:40). They are the **only copy** of those bars.

**Growth (9–21 Dec, per day):**

| Table | Rows/day | Bytes/row |
|---|---|---|
| `market_candles` | 65–119k | ~277 |
| `scan_bars` | 61–104k | ~173 |
| observations | 24–29k | ~593 |

Today the backfill makes it about 4.5 MB/hour (§0).

**Retention:**
- `scan_bars`: `bar_retention_days` = 15, pruned hourly.
- `market_candles`: **no retention** (append-only).
- Observations: no retention before 045.

**Correction to the record.** The loss of history on 18 Dec was not routine retention. It was a one-off manual cleanup: `scan_settings.updated_by = 'claude_option1_dec18'`, which deleted 1,294,259 `market_candles` rows. Commit `d4023417`'s message calls it "retention"; the baseline-pass test comment and this document now say what it was. Git history was not rewritten.

**Reconciliation with `docs/runbooks/storage-growth-control.md`** (written 20 Dec at 650 MB):
- The runbook's index and observation figures are stale: lookup index 42.2 MB then, 53.8 MB now; observations 154.8 MB then, 173.4 MB now.
- Its ordering stands, with three corrections:
  - VACUUM FULL must come after the index drop and the retirement, because of disk headroom (§7).
  - The 14-day observation retention in 045 does not reduce storage (§5).
  - 045 deletes 26,549 unique rows (§4).

---

## 3. Migration 040–051 impact matrix

None of 040–051 is applied: no object any of them creates exists in production. All 50 functions that 041 targets exist and are unpinned. 046's preconditions hold: trigger `scan_bars_mirror_baseline` is present and `bar_retention_days` = 15 (at least 9).

Each migration runs in its own transaction (`applyMigrations` uses BEGIN … COMMIT per file) and rolls back completely on error. The ledger row is written in the same transaction.

| # | Purpose | Objects | Data rewritten / deleted | Locks; expected duration | Down: restores data? | Preconditions / checks |
|---|---|---|---|---|---|---|
| 040 | Strategy-neutral evaluation payload | `strategy_evaluations` + 2 columns (constant defaults; metadata-only in PG 11+) + 2 CHECKs | None. 283 rows validated. | ACCESS EXCLUSIVE on `strategy_evaluations` (544 kB); ms | Drops columns. Lossless today (empty generic payloads); lossy once generic payloads are written. | `\d vie.strategy_evaluations` |
| 041 | Pin `search_path` on 50 functions | `ALTER FUNCTION … SET search_path` | None. Function bodies unchanged (prosrc md5-matched 13 Dec). | Brief catalog locks; ms | Resets the setting; lossless | `proconfig` shows `search_path=pg_catalog, pg_temp` on all 50 |
| 042 | CFIE foundation | New tables, views and functions; sources disabled with no rights | None | New objects only; ms | Drops them (empty) | Objects exist; no source enabled |
| 043 | Surge context | New tables, views and functions | None | ms | Drops them | |
| 044 | Forecast research | New tables; forecasts fixed `NOT_RELEASED` | None | ms | Drops them | |
| **045** | Bound mirror and observation retention | `scan_mirror_retention_days()`=10, `baseline_observation_retention_days()`=14; replaces the append-only triggers on `market_candles` and observations with guards that allow DELETE only inside `scan_prune` **and only while the owner has enabled that policy**; replaces `scan_prune`; adds append-only `vie.retention_policy_changes`, `vie.retention_policy_enabled()`, `vie.set_retention_policy()` | **Deletes nothing when applied.** Both policies start disabled. Deletion begins only after the owner runs `vie.set_retention_policy('scan_mirror_5m', true, actor, reason, backup_evidence)` (step **RET**, decision D1). Enabling without backup evidence is refused by a CHECK. Once enabled, the hourly `spatium-market-prune` (:37) deletes up to 100k mirror rows older than 10 days per run. Pending today: **386,178 mirror rows, including the 26,549 unique 3–7 Dec rows**, about 4 runs. Observation retention stays off until D2. | DROP/CREATE TRIGGER take ACCESS EXCLUSIVE on `market_candles` and on observations. The DDL itself takes ms, but it **queues behind the scanner** (30 s cron; up to 15 min stalls seen this week). Use `--lock-timeout-ms`. | **No.** Down restores `reject_mutation` and drops the policy log; rows deleted after RET come back only from the A0 backup (rehearsed: RR4). | 039 applied. After apply: guard triggers present; `SELECT vie.scan_mirror_retention_days()` = 10; `vie.scan_prune()` reports `mirrorRetention: false` |
| **046** | Derive baseline 5m from `scan_bars`; stop mirroring | CHECK `bar_retention_days >= 9`; view `vie.market_candles_resolved` (security_invoker; granted to `vie_engine`); **DROP TRIGGER `scan_bars_mirror_baseline`**; **DROP INDEX `market_candles_baseline_5m_lookup`**; `vie.storage_diagnostics()` | Deletes nothing. Stops new mirror copies. Frees the 53.8 MB index. | ACCESS EXCLUSIVE on `scan_bars` (trigger drop) and on `market_candles` (index drop, not CONCURRENTLY: it is inside the transaction); ms once acquired. Same queueing risk, so use the lock timeout. | Recreates the trigger and index. **Does not backfill** bars written in between. The release reads them through `scan_bars`; the production application (`8801c02`) does not, so after a rollback run `scripts/ops/sql/backfill-baseline-mirror-after-046-rollback.sql` (insert-only, idempotent; rehearsed: RR3). | 045 recorded; trigger present; retention ≥ 9 |
| 047 | Operational health report | `vie.operational_health(...)`, SECURITY INVOKER, read-only | None | ms | Drop; lossless | Function exists |
| 048 | Surge market scope | `CREATE OR REPLACE VIEW vie_app.v_fi_surge_explanations` (+2 columns) | None | Brief ACCESS EXCLUSIVE on the view | Drop and recreate the previous view; lossless | |
| 049 | Public surge feed | View `vie_app.v_public_volume_surges`, SELECT for `vie_product_app` | None | ms | Drop; lossless | Product role can select; other roles cannot |
| **050** | Storage growth control | `storage_cleanup_runs` (append-only), `mirror_candle_is_redundant`, `retire_redundant_mirror_candles(limit 50000, dry_run true)` (owner-run; byte-identical rows only), `rematerialize_mirror_candles`, `storage_samples`, `record_storage_sample`, `storage_relation_sizes`, `storage_forecast`; extends the guard; **schedules cron `spatium-storage-sample` '17 3 * * *'** | Apply deletes nothing. The cron job writes one small sample row per day. Retirement deletes only when the owner runs it with `dry_run => false` (R1). | ms | Down removes the functions, tables and cron job. **Retired rows are not restored** by down: `rematerialize_mirror_candles` restores them only while `scan_bars` still holds them, otherwise only A0 can. | 046 recorded; mirror trigger absent |
| 051 | Product schema status | View `vie_app.v_schema_migrations` (version, checksum, `previous_release_compatible`), SELECT for `vie_product_app`; append-only `vie.schema_migration_compatibility` (declarations from 052 on; none through 051); PUBLIC revoked; no SECURITY DEFINER, no `vie` USAGE | None | ms | Drop; lossless | Product role can select; `admin.js schema-status` ok |

**Code dependencies** (deploy order):
- The PR #80 application code writes `evaluation_payload` (040), reads `vie_app.v_public_volume_surges` (049), and its startup gate reads `vie_app.v_schema_migrations` (051).
- Candle reads detect `vie.market_candles_resolved` (046) and fall back when it is absent.
- Both the worker and, since migration 051, the product web service refuse to serve with pending, unknown or drifted migrations (docs/release/PRODUCT-SCHEMA-GATE.md). A product deploy against an incompatible schema never passes Render's health check.
- **Migrations through 051, and C1, must therefore be applied before that code is deployed.** The code deploy is a separate approval (D5).

---

## 4. Data-loss and rollback assessment

| Operation | Irreversible data effect | Recoverable from |
|---|---|---|
| 045 apply | None: both retention policies start disabled. | — |
| RET: enable `scan_mirror_5m` (after 045; decision D1) | From the next hourly prune, deletes 5m mirror rows older than 10 days, every hour. **26,549 of them (3–7 Dec) exist nowhere else.** The rest are byte-identical to `scan_bars`, which itself keeps only 15 days. Net effect: **5m candle history becomes a rolling ~15 days** (the `scan_bars` window). Today it is unbounded. Observation retention (14 days) is a separate policy, left off until D2. | A0 backup only (rehearsed: RR4) |
| 046 apply | None (stops copying; drops an index that can be rebuilt) | Down recreates both |
| 050 retirement (R1) | Removes stored copies that are byte-identical to `scan_bars`. Equivalent rows stay readable through `market_candles_resolved` while `scan_bars` holds them. | `rematerialize_mirror_candles` within the `scan_bars` window; otherwise A0 |
| VACUUM FULL (V1, V2) | None (rewrites the table) | — |
| Any down migration | Removes schema objects. Restores no deleted rows. | A0 |

**Integrity.**
- Retirement requires exact equality on open, high, low, close, base volume, quote volume and trade count with the scanner row, so candle reconciliation is not weakened within the retained window.
- What changes is retention: keeping only ~15 days of 5m history is a product decision (**D1**), not a technical side effect. It takes effect only at step RET, with A0 evidence recorded in `vie.retention_policy_changes`. Applying 045 alone deletes nothing.
- If longer 5m history is required, do not apply 045 as written. Instead, write a new migration with a longer `scan_mirror_retention_days()` (046 depends on 045, so 045 or a replacement must come first). The table would then keep growing, which conflicts with the 500 MB limit.

---

## 5. Savings by operation (database size; estimates are marked)

`DELETE` does not shrink `pg_database_size`: freed space is reused by later inserts into the same table. Only DROP INDEX, VACUUM FULL or TRUNCATE return space to the disk, and TRUNCATE is not proposed.

| Operation | Immediate drop in DB size | Growth avoided | Notes |
|---|---|---|---|
| 046: DROP INDEX `market_candles_baseline_5m_lookup` | **−53.8 MB** (measured index size) | the index's own growth | |
| 046: DROP TRIGGER `scan_bars_mirror_baseline` | 0 | **~4.2 MB/h now** (backfill); ~0.36 MB/h steady state (1,284 rows/h at 277 B) | Stops the main source of growth |
| 045: mirror prune (>10 days) | 0 | frees ~107 MB inside `market_candles` for reuse (386,178 × ~277 B) | Deletes the 26,549 unique rows |
| 045: observations prune (>14 days) | 0 (439 rows) | caps observations at 14 days: **~220 MB** at 27k/day and ~350 MB at 42k/day (all 299 series healthy after `d4023417`) | **14 days is not viable on Free** (D2) |
| 050 + R1: retire 931,500 redundant rows | 0 | ~258 MB reusable | Dry run first |
| V1: VACUUM FULL `market_candles` (after 046 and R1) | **−200 to −215 MB** (estimate: ~160k rows remain, about 40 ± 10 MB after rewrite) | | ACCESS EXCLUSIVE |
| D2 + V2: observation retention of 3 days (new migration 052, not written) + VACUUM FULL observations | **~−120 MB** (estimate: 173 → ~50 MB) | | Owner decides the retention |
| D3: `bar_retention_days` 15 → 10 (setting change; 046 enforces ≥ 9) | 0 immediately; ~1/3 of `scan_bars` (~55 MB) reused | | Production config write |

**Projection** (estimates):

| After | DB size |
|---|---|
| M3 + R1 + V1 | ~752 − 54 − ~210 ≈ **~490 MB** (just under 500) |
| + D2 / V2 | **~370 MB** |
| + D3 | stable headroom |

---

## 6. Ordered procedure (each step needs its own approval; stop on any failed check)

Use the new staged CLI (commit after `f3ee60b`):
- `migrate --to <version> --plan true` lists the pending set and applies nothing.
- `migrate --to <version> --lock-timeout-ms 5000` applies up to and including that version.

If a lock is not acquired in time, the migration rolls back and records nothing (proven by test `[MIG-STAGE]`). The owner simply retries.

**Order (revised 23 Dec 2026, Render auto-deploy stays ON):** first merge #82, #84, #83 and the bridge release #85; then
A0 → C1 → M1 → **bridge seen running** → M2 → M3 → D5 (merge #80 = deploy) → health verified → RET → R1 → V1. RET, R1 and V1 moved after D5: rows are
deleted only once the live release is verified. The table keeps its original step numbers; `release/release-plan.json` and
[AUTO-DEPLOY-RELEASE.md](AUTO-DEPLOY-RELEASE.md) are authoritative for the order. Migrations run through the *SPATIUM database*
workflow, one stage per run.

| Step | Approval | Action | Check before continuing |
|---|---|---|---|
| 0 | **A0** | Complete backup and isolated restore (§1.4) | `result: passed`; checksums recorded; artifacts copied off-machine |
| 0a | **C1** | Checksum reconciliation of 019–025 (PR #82, `docs/release/MIGRATION-CHECKSUM-RECONCILIATION-019-025.md`). Ledger rows only. **Required:** `migrate` refuses a drifted ledger (`Checksum mismatch for applied migration 019…`; rehearsed: RR1). | `admin.js schema-status` reports no `checksum_mismatch` |
| 1 | **M1** | `migrate --to 044_fundamental_forecast_research --lock-timeout-ms 5000` (040–044, additive) | §8 checks 1–3 |
| 2 | **M2** | `migrate --to 046_derive_baseline_5m_from_scan_bars --lock-timeout-ms 5000`. 045 and 046 run back to back in one CLI call; each is its own transaction. Deletes nothing. | §8 checks 4–6. DB size about 54 MB lower. Mirror rows/hour = 0. `scan_prune()` reports `mirrorRetention: false`. |
| 3 | **RET** (needs D1) | `SELECT vie.set_retention_policy('scan_mirror_5m', true, '<owner>', '<reason>', '<A0 backup id and manifest sha256>');` Then the hourly `scan_prune` deletes old mirror rows (about 4 runs). Containment: the same call with `false` stops further deletion. | Count of mirror rows > 10 days → 0; `vie.retention_policy_changes` holds the entry |
| 4 | **M3** | `migrate --to 051_product_schema_status --lock-timeout-ms 5000` (047–051). Creates the daily `spatium-storage-sample` cron job, and the read-only ledger view the product's schema gate reads. | §8 checks 7–8 |
| 5 | **R1** | `SELECT * FROM vie.retire_redundant_mirror_candles(50000, true);` (dry run, owner), review the result, then repeat with `false` in 50k batches | `storage_cleanup_runs` rows; `market_candles_resolved` counts unchanged |
| 6 | **V1** | Maintenance window: `SET statement_timeout = 0; SET lock_timeout = '10s'; VACUUM (FULL, ANALYZE) vie.market_candles;` | Disk headroom ≥ 2 × expected new size (~100 MB) before starting |
| 7 | **D2 → M4, V2** | After the owner decides observation retention: write, review and test migration 052. Apply it, let it prune, then `VACUUM (FULL, ANALYZE) vie.volume_baseline_observations` in a window. | DB size < 450 MB |
| 8 | **D5** | Record level 051 on PR #80, then merge it. The merge auto-deploys. | §8 check 9 |

**Not proposed:** manual `DELETE`, `TRUNCATE`, cleanup `--apply`, or VACUUM FULL outside steps 6–7.

**Machine check of this order:** `release/release-plan.json` encodes these steps. `node scripts/release/compat.mjs` (also run in CI by `scripts/release-gate.mjs`) refuses any order whose merge would deploy before 051, migrates before C1 or a verified A0, enables retention without D1 or A0, or plans a VACUUM FULL without a window. It lists every degraded window and owner-acknowledged warning (§11).

---

## 7. Maintenance windows

- **Avoid these cron minutes:**
  - :23 (`spatium-retention`)
  - :37 (`spatium-market-prune`)
  - 03:17 (050 sample)
  - 04:41 (`spatium-cron-history`)

  The scanner (`spatium-market-scan`, every 30 s) and `spatium-liquidity-qualification` (every 30 s) cannot be avoided. Over the last 7 days they had 58 and 53 failures, with stalls up to 15 min, which is why the lock timeout is used.
- **M1–M3:** any time outside the minutes above (for example :05–:20). Each takes seconds once its locks are acquired. On a lock timeout, retry at the next quarter hour.
- **V1:** a dedicated window, at least 30 minutes, with nobody relying on candle reads.
  - It holds ACCESS EXCLUSIVE on `market_candles` for the whole rewrite: estimated under a few minutes for ~40 MB, but not measured on this compute size.
  - After 046 the scanner no longer writes `market_candles`, so ingestion continues. Only readers and the 1d writer (the suspended Render service) block.
  - Global `statement_timeout` is 120 s: the session must set `statement_timeout = 0`.
- **V2:** same rules for `volume_baseline_observations`. Its writer is the Render baseline engine, currently suspended.
- **Disk:** VACUUM FULL writes a full copy plus WAL. Start only with free disk of at least twice the expected new table size. Never start V1 before steps 2–5; at today's ~110 MB of headroom, a VACUUM FULL of the current 303 MB table cannot complete.

---

## 8. Post-migration checks (read-only SQL)

```sql
BEGIN READ ONLY;
-- 1 ledger
SELECT count(*), max(version) FROM vie.schema_migrations;
-- 2 041 pins
SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname IN ('vie','vie_app') AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'];   -- 118 after 050 in a local rehearsal; the 50 targeted by 041 must be among them
-- 3 CFIE stays disabled
SELECT count(*) FILTER (WHERE enabled) AS enabled_sources FROM vie.fi_content_sources;           -- expect 0
-- 4 mirror stopped, index gone, view present
SELECT to_regclass('vie.market_candles_baseline_5m_lookup') IS NULL AS index_dropped,
       to_regclass('vie.market_candles_resolved') IS NOT NULL AS resolved_view,
       NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scan_bars_mirror_baseline') AS mirror_trigger_gone;
-- 5 no new mirror rows
SELECT count(*) FROM vie.market_candles c JOIN vie.scan_markets sm ON sm.series_5m_id = c.series_id
 WHERE c.ingested_at > now() - interval '15 minutes';                                             -- expect 0
-- 6 size
SELECT pg_size_pretty(pg_database_size(current_database())), (SELECT sum(size) FROM pg_ls_waldir()) AS wal;
-- 7 050 objects and cron
SELECT jobname, schedule, active FROM cron.job ORDER BY jobname;
SELECT * FROM vie.storage_diagnostics();
-- 8 scanner and cron health
SELECT j.jobname, count(*) FILTER (WHERE d.status <> 'succeeded') AS failures_1h
  FROM cron.job_run_details d JOIN cron.job j USING (jobid) WHERE d.start_time > now() - interval '1 hour' GROUP BY 1;
-- 9 product read path (after D5)
SELECT count(*) FROM vie_app.v_public_volume_surges;
ROLLBACK;
```

After step 2, the 5m candles that the baseline engine reads must equal the mirror for the same window:

```sql
SELECT count(*) FROM vie.market_candles_resolved WHERE series_id = '<series>' AND open_time > now() - interval '1 day';
```

Checks 1–7 were rehearsed against a local PostgreSQL 17 migrated with `migrate --to 039`, `--to 046 --plan true` (listed 040–046, applied nothing) and `migrate --lock-timeout-ms 5000`. Checks 7 (cron part), 8 and 9 need production's pg_cron and data. The worker's `ops:health` and `ops:storage` reports cover the same checks.

---

## 9. Risks and unresolved decisions

| ID | Decision for the owner | Recommendation |
|---|---|---|
| **D1** | Accept rolling ~15-day 5m history and the deletion of 26,549 unique 3–7 Dec mirror rows (kept only in the A0 backup)? | Accept, with A0 kept as the archive. The alternative keeps growth that Free cannot hold. |
| **D2** | Observation retention: 045 sets 14 days, which is not viable (~220–350 MB). | Choose 2–3 days, or whatever the baseline methodology actually needs. A new migration 052 implements it. |
| **D3** | Lower `bar_retention_days` from 15 to 10? | Optional; only if headroom is still short after V1 and V2 |
| **D4** | `spatium-wake-backstop` pings every minute (45 failures/7 days). Is that consistent with the no-keep-alive rule? It was created outside the repository. | Owner review |
| **D5** | Set `release.approvedCommit`, merge PR #80 (auto-deploys) | Only after C1 and M1–M3 and the Render decision. Record it in the release state machine (`docs/release/RELEASE-STATE-MACHINE.md`). |
| **D6** | Render is suspended (quota). Wait for the reset or change plan (paid)? | Owner. Uptime this month (~492 h, under 750) does not explain the suspension; the owner's billing page will show the cause. |

**Risks:**

| Risk | Detail | Mitigation |
|---|---|---|
| Read-only enforcement or disk-full before step 2 | The most likely failure | Do A0, C1 and M1 promptly, and M2 as soon as the bridge is seen running (it is blocked while Render is suspended) |
| Lock queueing | DDL waits behind a stalled scanner query | `--lock-timeout-ms`; retry |
| VACUUM FULL disk exhaustion | | §7 ordering |
| Backup key loss | The backup cannot be restored | Owner key custody |
| `auth` schema not backed up | 59 rows, platform-managed | Separate decision |
| Baseline engine conflicts | The fix (`d4023417`) is not live until D5 | — |
| Production backup and schema checks refuse 040–051 | The database workflow's backup on `main` already fails on the 019–025 drift until C1 (F1, `docs/release/MIGRATION-COMPATIBILITY.md`) | Resolved for 040–051 by the bridge release; A0 is the release's backup |
| Production baselines go stale after 046 | Only if Render resumes the old `8801c02` image (F2) | Deploy the latest commit on `main` (the bridge) |

---

## 10. Recommended minimal safe release

0. **Merge #82, #84, #83, then the bridge #85.** Each is safe to auto-deploy at 039.
1. **A0**: the blocker for everything after it.
2. **C1, then M1 (040–044), as soon as A0 passes. M2 (045–046) once the bridge is seen running** (`AUTO-DEPLOY-RELEASE.md`; blocked while Render is suspended). M2 stops the 4.5 MB/h growth and frees 54 MB. It deploys no application code and deletes nothing. The bridge reads the same bars from `scan_bars`, so no product behaviour changes.
3. **M3 (047–051).**
4. **D5**: record level 051, merge PR #80, verify health.
5. **RET with D1 accepted**, covered by A0, then **R1 → V1** in a window. This brings the database back under the 500 MB threshold (about 490 MB, estimated).
6. **D2 → 052 → V2** for durable headroom.

**Approval tracks** (the release certificate now reports them separately, as `tracks`):
- **CI evidence**: GitHub Actions passing for the exact candidate commit.
- **Owner release approval**: `release.approvedCommit`.
- **Production-migration approval**: one entry per migration in `release/approvals.json → migrations.pendingApprovedForProduction`.

CI success is not owner approval. Owner release approval does not authorise migrations, cleanup or VACUUM FULL. Each of A0, C1, M1–M4, RET, R1, V1–V2 and D1–D6 is approved individually.

---

## 11. Compatibility and orchestration

- **Old app vs this release, per migration:** `docs/release/MIGRATION-COMPATIBILITY.md`. 046 is a contract step (degraded baselines under `8801c02`); the rest are compatible. F1: the production backup and schema checks refuse 040–051. F3: 045's retention is owner-gated.
- **Policy:** `docs/release/MIGRATION-POLICY.md` (expand / migrate / contract / operational; declarations from 052).
- **Validator:** `scripts/release/compat.mjs` with `release/migration-compatibility.json`, `release/release-plan.json` and `release/production-app-requirements.json`. It analyses files only; it never applies or deploys.
- **Release record:** `scripts/release/state.mjs` (nine states; evidence per transition; CI is never an approval).
- **Rehearsals:** `docs/release/ROLLBACK-RECOVERY-REHEARSAL.md` (RR1–RR4, SG1–SG16, OC0–OC4, PR #82 A–K).
- **Migration 052** (observation retention, D2) is **proposed, not written or applied**.
- **Storage figures** in §2 and §5 are measurements where marked; projections and savings are estimates.
