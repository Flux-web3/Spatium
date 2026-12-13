# Database size fix: bounded 5m baseline mirror (migration 045)

Branch `claude/spatium-db-retention`. Not applied to production.

## What it changes

- `vie.market_candles` keeps its append-only guard, with one exception: rows of a scanner 5m
  mirror series (`vie.scan_markets.series_5m_id`) older than 10 days may be deleted, and only
  inside `vie.scan_prune()`, which sets a transaction-local flag. Updates, daily candles, imported
  or archive series and recent mirror rows are still refused with the same `append-only` error.
- `vie.scan_prune()` (hourly cron `spatium-market-prune`) now also deletes those mirror rows, at
  most 100,000 per run, and reports `mirrorCandles`.
- `vie.scan_bars` (34 days) is unchanged, so the 30-day surge profiles keep their history.
- Down restores `vie.reject_mutation()` on the table and the previous `scan_prune` body. Pruned
  rows are not restored; the same bars stay in `vie.scan_bars` for 34 days.

Why 10 days: the VIE-001 v2 baseline engine loads observation time minus 8 days
(`apps/worker/src/research-service.ts`), and migration 031 itself only backfilled 8 days.
**verified (code read)**

## Verification

| Check | Result |
| --- | --- |
| `test/postgres/validate-migrations.sh` with 045 up, smoke, down, rollback smoke, re-apply, final down | pass **verified (test)** |
| Smoke: old mirror row refused outside `scan_prune`; recent mirror row, updates and daily candles refused even with the flag; `scan_prune` removes the 20-day-old row, keeps the 1-hour-old row, the scan bar and every daily candle, and turns the flag off | pass **verified (test)** |
| Full integration suite with this branch plus the fundamentals migrations renumbered 042-044 (including the version strings inside those files) | 117/117 **verified (test)** |
| Unit tests | 633/633 **verified (test)** |

On this branch alone, without 042-044, the contiguous-from-001 loader rejects 045, so the
integration suite needs the fundamentals migrations present. **verified (test)**

## Production rollout (owner decision required; nothing done)

1. Apply 045 after 041-044 are in production, through the usual migration path.
2. Let the hourly prune catch up: about 700,000 old mirror rows at 100,000 an hour, so about
   seven runs. Check with
   `SELECT count(*) FROM vie.market_candles mc JOIN vie.scan_markets sm ON sm.series_5m_id = mc.series_id WHERE mc.open_time < now() - interval '10 days';`
3. Deleting rows does not shrink the database size Supabase measures. Run once, at a quiet time:
   `VACUUM FULL vie.market_candles;` It locks the table while it rewrites it (inserts from the
   scanner wait), and needs free disk roughly the size of the new table (about 110 MB). It cannot
   run inside a migration.
4. Confirm with `SELECT pg_size_pretty(pg_database_size(current_database()));`. Expected about
   420 MB. **inferred**

If the database goes read-only before this lands, Supabase's documented route is to set the
session read-write, delete, vacuum, then turn read-only off; that is an operator action.

## Not chosen

- Moving the scanner from 5m to 15m bars would cut `scan_bars` to about a third, but changes alert
  timing and custom intervals; 10m bars are not offered by Binance or Bybit and are memory-only
  derived candles under the timeframe policy. **owner decision required**
