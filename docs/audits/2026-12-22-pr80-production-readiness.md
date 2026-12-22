# PR #80 production readiness: storage fix, backup and migrations 040–050

Prepared 22 Dec 2026. Production is `spatium-prod` (Supabase, PostgreSQL 17) and `spatium-mbym` (Render Free).
Nothing in this document has been applied to production. Every production query used here was read-only.

## 0. Status

| Step | Status |
| --- | --- |
| Diff review of #80 at `d4023417` | Done. S05 is research-only (`assertS05ResearchEnvironment`; `SPATIUM_STRATEGY_ENGINE_ENABLED=false` in `render.yaml`). The baseline-engine fix (`d402341`, test `[BP01]`) is included. `render.yaml` changes a comment only, so the Free plan is kept. |
| CI on the exact candidate `d4023417` | All 3 checks green. Mergeable: clean. |
| Squash-merge #80 | **Not done.** Blocked by the session's permission check. It also must not happen before Render auto-deploy is paused (see §1). |
| CI on the resulting `main` | Not started (needs the merge). |
| Full backup + checksum + isolated restore test | **Blocked** (see §2). |
| Migration assessment 040–050 | Done (§4). |
| 046 read-path check | Done (§5). |
| 045/050 deletion effects | Done (§6). |
| Deployment sequence | Prepared (§7). |

## 1. Merging #80 deploys to production by itself

`spatium-mbym` has `autoDeploy: yes`, `autoDeployTrigger: checksPass`, branch `main`. #80 changes
application code outside the build filter's ignored paths. Merging it therefore deploys new code as soon as
`main`'s CI passes, before migrations 040–050 exist in production.

Before merging, auto-deploy on `spatium-mbym` must be switched off. Turn it back on after the migrations.

## 2. Blockers found

### 2a. Production migration checksums for 019–025 do not match the repository

The daily `spatium-database` backup workflow has failed every day since at least 17 Dec. The latest failure
was run 51033427618 on 22 Dec. It stops at "Schema integrity status" with:

```
checksum_mismatch: 019_crypto_only_market_universe … 025_volume_surge_thread_history (7 files)
```

`migrate` uses the same check, so **the migration workflow will also refuse to apply 040–050.**

Findings:
- The checksums recorded in production (applied 10 Dec 2026 07:11–07:12 UTC) match no committed version of
  these files on any branch. They were applied from a working copy before the final commit `7b0aa0b`. LF and
  CRLF variants were also checked.
- **The schema is the same.** A local PostgreSQL 17 database built from `main` migrations 001–039 was compared
  object by object with production:
  - functions in `vie`, `vie_app` and `vie_pub` (body hash): 86/86 identical
  - columns, constraints, indexes, views (aggregate hash): identical
  - triggers: 84/84 identical, compared one by one
- So the difference is in the files' text only (comments or formatting), not in the database objects.

Proposed remedy (a production metadata write, needs approval): set `vie.schema_migrations.checksum` for these
7 versions to the SHA-256 of the committed files. Record the old and new values and this evidence in the
audit table and in this document.

### 2b. The repository backup does not include scanner history

`apps/worker/src/backup/engine.ts` deliberately backs up the structure of `vie.scan_bars` and
`vie.scan_requests` but not their rows (`BACKUP_DATA_EXCLUDED`). Your requirement includes scanner history.
After 046, `scan_bars` is also the only copy of the 5-minute bars, so it must be in the backup.

Option (recommended): a one-off GitHub Actions `workflow_dispatch` job.
- Runs `pg_dump -Fc` with the PostgreSQL 17 client against `SPATIUM_DATABASE_URL`, covering all application
  schemas including `scan_bars` rows.
- Records the SHA-256 and the table list with exact row counts.
- Restores into a throwaway PostgreSQL 17 container on the runner (not into the Supabase project, which is
  already over quota) and compares row counts and the schema hashes above.
- Uploads the encrypted dump as a 30-day artifact.

No paid service is needed. The workflow file needs a reviewed PR before it can run.

### 2c. Steady-state size is close to the quota

| Table (now) | Total | Rows | After 045 + 046 + 050 cleanup + compaction |
| --- | --- | --- | --- |
| `vie.market_candles` | 288 MB | 1,088,176 (969,390 are 5-minute mirror rows) | about 25–30 MB (about 122k rows of daily and non-mirror candles kept) |
| `vie.scan_bars` | 170 MB | 1,063,572 | unchanged (now the only copy of the 5-minute bars) |
| `vie.volume_baseline_observations` | 165 MB | 291,823 | grows to a 14-day steady state, roughly 185–205 MB |
| Database | **717 MB** | | about **455 MB** right after compaction, rising to about **480–500 MB** |

This is an estimate. Removing the duplicate brings the database under 500 MB, but with very little margin once
observations reach their 14-day cap. Shortening baseline-observation retention from 14 to 7 days (a small
follow-up migration, the owner's call) would keep about 90 MB of headroom.

## 3. Reclaim and compaction plan (VACUUM FULL)

- `vie.market_candles` is the **only** table that needs `VACUUM FULL`. About 89% of its rows go. Expected
  reclaim is about 230–260 MB of the 288 MB. 046 drops the 48 MB `market_candles_baseline_5m_lookup` index,
  which frees its space at once, with no VACUUM needed.
- `vie.volume_baseline_observations`: 045 deletes only 439 rows now (older than 14 days). Plain autovacuum is
  enough. No VACUUM FULL.
- `vie.scan_bars`: not touched by these migrations. No VACUUM FULL.
- Before scheduling it, measure the dead space after the cleanup (`pgstattuple_approx` or `n_dead_tup` and
  table size). `VACUUM FULL` takes an exclusive lock, so the scanner and baseline engine pause for its duration
  (estimated a few minutes at this size). It needs temporary free space about the size of the remaining table
  (about 30 MB). It cannot run inside a migration.

## 4. Migration-by-migration impact and rollback (040–050)

| # | Change | Data written or deleted at apply time | Lock and availability | Rollback |
| --- | --- | --- | --- | --- |
| 040 | Adds strategy-neutral columns to `vie.strategy_evaluations` (257 rows). Existing S05 columns and rows untouched. | none | brief `ALTER TABLE` | down file |
| 041 | `ALTER FUNCTION … SET search_path` on 50 functions. Bodies unchanged. | none | catalog only | down file |
| 042 | New CFIE tables, views and guards. Every source starts disabled with no rights. | seed rows in `fi_content_sources` (disabled) | new objects only | down file drops CFIE objects |
| 043 | CFIE crosswalk, surge-investigation and event-study tables | none | new objects only | down file |
| 044 | CFIE forecast-research tables (research only, `NOT_RELEASED` enforced by CHECK) | none | new objects only | down file |
| 045 | Replaces the append-only triggers on `market_candles` and `volume_baseline_observations` so that only mirror rows older than 10 days and observations older than 14 days can be deleted, and only inside `vie.scan_prune()`. `scan_prune` deletes up to 100,000 of each per hourly run. | none at apply time; the hourly prune deletes afterwards (§6) | trigger swap, brief | down restores the triggers and the old `scan_prune`; **pruned rows are not restored** (recoverable only from the backup) |
| 046 | Adds the `vie.market_candles_resolved` view; drops the 031 mirror trigger on `scan_bars` and the `market_candles_baseline_5m_lookup` index; adds CHECK `bar_retention_days >= 9` (production value 15). Preconditions refuse to run if 045 is missing. | none | brief | down re-creates the trigger and index (index rebuild takes seconds to minutes) |
| 047 | `vie.operational_health()` read-only function | none | none | down file |
| 048 | `CREATE OR REPLACE VIEW vie_app.v_fi_surge_explanations` (adds columns) | none | none | down file |
| 049 | `vie_app.v_public_volume_surges` view (public markets only) | none | none | down file |
| 050 | Storage samples, forecast and `vie.retire_redundant_mirror_candles()` (owner-run, dry-run by default, deletes only mirror rows byte-identical to a `scan_bars` row, audited in `vie.storage_cleanup_runs`, reversible via `vie.rematerialize_mirror_candles()` while the matching `scan_bars` rows exist) | none at apply time | new objects | down file |

The migration runner wraps each file in its own transaction. 045 and 046 must run in that order; 046 refuses
otherwise.

## 5. Migration 046 keeps every 5-minute read path

- Application code reads candles through `vie.market_candles_resolved`
  (`packages/persistence/src/candle-source.ts`, `RESOLVED_CANDLES`). The only direct read of
  `vie.market_candles` is the writer's identical-or-conflict check in `candle-repository.ts`. That check is
  correct to read stored rows only.
- Production database functions that read `vie.market_candles` are `scan_ingest_klines`,
  `scan_daily_fingerprint` and `scan_detect`. All three read **daily** series only (`series_1d_id`,
  `timeframe = '1d'`). The fourth, `scan_mirror_baseline_candle`, is the trigger function 046 detaches.
- Surge rules read `vie.scan_bars` directly, not the mirror.
- The view returns stored rows first and adds scan-bar rows only where no stored row exists, under the same
  rights check as the candle write trigger. During the transition no `open_time` is returned twice.
- 046's CHECK keeps `scan_bars` at 9 days or more, so the baseline engine's 8-day window stays readable.
- 308 scanner markets have a `series_5m_id` (production, 22 Dec).

## 6. Exact deletion and retention effects (production, 22 Dec 2026)

| Mechanism | Rows affected now | Ongoing |
| --- | --- | --- |
| 045 mirror retention (5-minute mirror rows older than 10 days) | 389,084 of 969,390 mirror rows (oldest 3 Dec 13:05) | about 32k rows a day age out until 046 stops new copies; then the remaining mirror rows age out within 10 days |
| 045 observation retention (older than 14 days) | 439 of 291,823 | observations stay capped at 14 days |
| 050 `retire_redundant_mirror_candles` (owner-run) | the remaining mirror rows that are byte-identical to `scan_bars` (046's author measured 739,184 of 742,713 on 19 Dec); rows without an identical scan bar are never touched | none automatic |
| 050 `record_storage_sample` | its own samples older than 400 days | — |
| Not affected | daily candles (`1d`, about 118k rows), imported or archive series, `scan_bars`, surge events, alerts, signals, portfolio and audit records | — |

All deleted 5-minute rows are copies whose source (`scan_bars`) is kept for 15 days. Data older than the
scanner window exists only in the mirror and in the backup taken before the migration.

## 7. Production sequence (each step needs its approval)

1. **Pause** auto-deploy on `spatium-mbym` (Render setting; reversible).
2. Squash-merge #80 at `d4023417`; confirm all CI on the new `main` commit.
3. Merge the backup workflow PR (§2b). Run it: full `pg_dump`, SHA-256, isolated restore test, row-count and
   schema comparison. Keep the artifact.
4. Correct the 019–025 checksum metadata (§2a), recorded in the audit table.
5. Run `spatium-database` → `status`, then `migrate`: 040–050 in order. Then `status` again.
6. Deploy the new `main` commit to `spatium-mbym` manually. Check health, logs and baseline-engine exit
   code 0; then turn auto-deploy back on.
7. Let the hourly prune run. Run `retire_redundant_mirror_candles` as a dry run, then for real in batches.
   Then measure dead space.
8. Approved maintenance window: `VACUUM (FULL, ANALYZE) vie.market_candles` only. Measure the database size
   before and after.

Rollback, before step 7: run the down migrations in reverse order (050 → 040) and redeploy `8801c02`
(the current live deploy `dep-dcjrk13ncjis73avb7g0`). After step 7, deleted mirror rows can be rebuilt from
`scan_bars` while those rows exist (`rematerialize_mirror_candles`), or restored from the step 3 backup.
