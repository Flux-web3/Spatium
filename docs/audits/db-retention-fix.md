# Database size fix: bounded 5m baseline mirror and baseline observations (migration 045)

Branch `claude/spatium-db-retention`. Migration 045 is not applied to production.

## What it changes

- `vie.market_candles` keeps its append-only guard, with one exception: rows of a scanner 5m
  mirror series (`vie.scan_markets.series_5m_id`) older than 10 days may be deleted, and only
  inside `vie.scan_prune()`, which sets a transaction-local flag. Updates, daily candles, imported
  or archive series and recent mirror rows are still refused with the same `append-only` error.
- `vie.volume_baseline_observations` gets the same pattern with its own flag: rows whose
  `observation_open_time` is older than 14 days may be deleted inside `vie.scan_prune()` only.
  Inserts are still checked by `vie.guard_baseline_observation()`; updates and recent rows are
  refused. The 14 days is the owner's choice (18 Dec 2026). Every row carries `input_hash` and
  `observation_hash` and can be recomputed from candles plus the registered policy. The only code
  reader of old rows is the operator command in `apps/worker/src/vie-cli.ts`. **verified (code read)**
- `vie.scan_prune()` (hourly cron `spatium-market-prune`) now also deletes those rows, at most
  100,000 of each per run, and reports `mirrorCandles` and `baselineObservations`.
- `vie.scan_bars` is not touched by 045. Surge rules read `vie.scan_bars`, not the mirror.
- Down restores `vie.reject_mutation()` on both tables and the previous `scan_prune` body. Pruned
  rows are not restored.

Why 10 days for the mirror: the VIE-001 v2 baseline engine loads observation time minus 8 days
(`apps/worker/src/research-service.ts`), and migration 031 itself only backfilled 8 days.
**verified (code read)**

The repository's retention framework (migration 007, `vie.reject_mutation_unless_retention`,
registered policies and operator runs) was not used because it needs a registered policy and an
operator-started archive-then-delete run each time; production has no registered policy and no
recorded run, and the owner needs the size held down without manual steps. **inferred**

## Verification

| Check | Result |
| --- | --- |
| `test/postgres/validate-migrations.sh` with 045 up, smoke, down, rollback smoke, re-apply, final down | pass **verified (test, 18 Dec)** |
| Smoke: old mirror row and old observation refused outside `scan_prune`; the mirror flag does not open observations and the observation flag does not open candles; recent rows, updates and daily candles refused even with the flags; `scan_prune` removes the 20-day-old rows, keeps the 1-hour-old rows, the scan bar and every daily candle, and turns both flags off | pass **verified (test, 18 Dec)** |
| Full integration suite with this branch rebased on 05d21cc plus the fundamentals migrations 042-044 from PR #74 | 117/117 **verified (test, 18 Dec)** |
| Unit tests | 641/641 **verified (test, 18 Dec)** |

On this branch alone, without 042-044, the contiguous-from-001 loader rejects 045, so the
integration suite needs the fundamentals migrations present. **verified (test)**

## Production state (18 Dec 2026, 11:08 UTC, measured)

Done by hand on the owner's word, outside migrations:

- 17 Dec: 990,364 mirror rows older than 10 days deleted, `VACUUM FULL vie.market_candles`.
- 18 Dec ("Option 1"): `scan_settings.bar_retention_days` 34 → 15, `baseline_days` 30 → 14,
  `surge_4h_2w` lookback 30 → 14 days (min samples 14); 1,275,020 `scan_bars` rows older than
  15 days and about 153,600 mirror rows older than 10 days deleted; `VACUUM FULL` on both tables.
  15 days rather than 14 because the 1-hour rule needs 14 complete daily windows behind the
  current one.
- Result: database 507 MB (`scan_bars` 141 MB, `market_candles` 170 MB,
  `volume_baseline_observations` 122 MB, 215,500 rows since 13 Nov).

These settings live in production data only. A fresh database built from migrations still gets
34/30-day retention and the 30-day 4-hour profile from migrations 024 and 039; a later migration
can make 15/14/14 the default. No code reads `bar_retention_days`. **verified (code read)**

Without 045 the database grows about 30 MB a day (mirror about 13 MB, observations about 16 MB).

## Production rollout (owner decision required)

1. Apply 045 after 041-044 are in production, through the usual migration path. Deploys need
   GitHub Actions, which do not start until the account's billing is fixed.
2. Let the hourly prune run. Observations only started in volume on 10 Dec (12 to 30 rows a day
   before that, 25,000 to 29,000 a day since), so on 18 Dec almost nothing is older than 14 days
   and the cap starts deleting from about 24 Dec. Check with
   `SELECT count(*) FROM vie.volume_baseline_observations WHERE observation_open_time < now() - interval '14 days';`
3. Deleting rows does not shrink the size Supabase measures. If the mirror had to catch up on
   more than a day or two of growth, run once, at a quiet time,
   `VACUUM (FULL, ANALYZE) vie.market_candles;`. It locks the table while it rewrites it. It
   cannot run inside a migration.
4. Expected steady state at the current 137 series: observations about 14 × 27,000 rows × about
   570 B ≈ 215 MB, mirror about 170 MB, `scan_bars` about 141 MB, the rest about 75 MB, so the
   database settles near **600 MB, still over the 500 MB Free quota**. Seven days of observations
   (about 108 MB) would put it near 495 MB, with no margin. **inferred**

If the database goes read-only before this lands, Supabase's documented route is to set the
session read-write, delete, vacuum, then turn read-only off; that is an operator action.

## Not chosen

- Moving the scanner from 5m to 15m bars would cut `scan_bars` to about a third, but changes alert
  timing and custom intervals; 10m bars are not offered by Binance or Bybit and are memory-only
  derived candles under the timeframe policy. **owner decision required**
