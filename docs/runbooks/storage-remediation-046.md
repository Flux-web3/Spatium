# Runbook: Supabase storage remediation (migrations 045 + 046)

Status: **implemented and locally verified; not applied to production. Owner approval required.**

## Measured starting point (spatium-prod, 19 Dec 2026, read-only queries)

| Item | Value |
| --- | --- |
| Database size | 601 MB (Free quota 500 MB) |
| `vie.market_candles` | 217 MB, ~854k rows |
| of which 5m scanner mirror rows (031 trigger) | 742,713 rows |
| mirror rows identical in key to a `vie.scan_bars` row | 739,184 (99.5%) |
| non-mirror rows (1d series, imports) | 111,511 |
| `vie.scan_bars` | 160 MB, ~1.06M rows, from 4 Dec (15-day retention set by hand 18 Dec) |
| `vie.volume_baseline_observations` | 144 MB, ~240k rows |
| `market_candles_baseline_5m_lookup` (series_id, open_time DESC) | 38 MB, duplicates the primary key |
| Mirror trigger `scan_bars_mirror_baseline` | enabled |
| Latest applied migration (Supabase ledger) | 20261212120619 (041-046 not applied) |

Size grew from 507 MB (18 Dec, after the manual clean-up recorded in `docs/audits/db-retention-fix.md`) to 601 MB in about a day.

## Canonical data per category

| Data | Canonical table | Writers | Readers |
| --- | --- | --- | --- |
| Live scanner 5m bars | `vie.scan_bars` | pg_cron scanner (`vie.scan_ingest_klines`) | surge rules, scanner, (after 046) candle repository |
| Daily bars, imported/archive series | `vie.market_candles` | `CandleRepository.insertCandles`, scanner 1d path, imports | research, qualification, fundamentals event studies |
| VIE-001 5m research series | was a copy in `vie.market_candles`; after 046 derived from `vie.scan_bars` | 031 trigger (removed by 046), research collector (now skipped for these series) | `CandleRepository.loadCandles` / `latestOpenTime` / `seriesStatus`, baseline engine, qualification, performance, fundamentals event studies |
| Baseline observations | `vie.volume_baseline_observations` | baseline engine | operator CLI (`vie-cli`) |

Every application reader of `vie.market_candles` was traced (`grep -rn market_candles apps packages`) and now goes through
`candleReadRelation()` (`packages/persistence/src/candle-source.ts`), which reads `vie.market_candles_resolved` when 046 is
present and the base table otherwise, so code and migration can be deployed in either order. Writers are unchanged.
`apps/worker/src/retention-service.ts` deliberately still describes stored rows only.

## What 046 does

1. `vie.market_candles_resolved` (security-invoker view): stored rows plus scanner bars for `series_5m_id` series that have
   no stored row. The derived part applies the same rights test as `vie.enforce_candle_write_rights()` (exchange series,
   collection enabled, `vie.entitlement_refusal(...)` NULL at the bar's fetch time), so nothing becomes visible that the
   031 copy could not have stored. SELECT for `vie_engine` only; no PUBLIC.
2. Drops trigger `scan_bars_mirror_baseline` (function kept for rollback).
3. Drops `market_candles_baseline_5m_lookup`; the primary key serves both scan directions.
4. Adds `scan_settings_bar_retention_covers_baseline_ck` (`bar_retention_days >= 9`) so scanner retention can never fall
   below the 8-day VIE-001 window. Pre-checks refuse to apply if the current value is below 9.
5. Adds `vie.storage_diagnostics()` (security invoker, `vie_engine` only): sizes, mirror-duplicate count, daily growth.
6. The research collector (`apps/worker/src/main.ts`) skips scanner-derived series, so the REST collector no longer writes
   a second copy either.

Preconditions in the migration: 045 present, trigger present, retention >= 9. No row is deleted by 046.

## Before / after estimate (inferred from the measurements above; recheck with `vie.storage_diagnostics()`)

| Component | Now | After 045+046 steady state |
| --- | --- | --- |
| market_candles (heap + pkey + DESC index) | 217 MB | ~28 MB (111.5k non-mirror rows; DESC index gone) after old mirror rows are pruned and the table is rewritten |
| scan_bars (15 days) | 160 MB | ~160 MB (unchanged) |
| volume_baseline_observations | 144 MB | ~215 MB at 14 days (045 cap), ~108 MB at 7 days |
| everything else | ~80 MB | ~75 MB |
| **Total** | **601 MB** | **~478 MB at 14-day observations; ~370 MB at 7 days** |

The 14-day observation window leaves ~20 MB headroom at the current 137 series; growth in the series count consumes it.
7 days is the recommended owner decision.

## Operator procedure (after owner approval)

1. Read-only check: `SELECT vie.storage_diagnostics();` (after 046) or the queries in this file's table.
2. Apply 041-046 in order through `spatium-database.yml` (GitHub Actions; blocked while billing is failing) or, if the
   owner approves a manual path, `npm run db:migrate` from an operator machine with the production URL.
3. Verify: `SELECT vie.storage_diagnostics()->>'mirrorTriggerPresent'` is `false`; a 5m research series returns bars
   through `vie.market_candles_resolved` for the last 8 days (`SELECT count(*) FROM vie.market_candles_resolved WHERE
   series_id = '<series>' AND open_time >= now() - interval '8 days'` ≈ 2,300).
4. Old mirror rows are removed by the hourly `vie.scan_prune()` once older than 10 days, **only after the owner enables
   mirror retention**: `SELECT vie.set_retention_policy('scan_mirror_5m', true, '<owner>', '<reason>', '<A0 evidence>');`
   (step RET, decision D1). Until then 045 deletes nothing, and setting `vie.scan_mirror_prune` alone does not open the
   guard. To reclaim space sooner, use migration 050's owner-run retirement (R1), which deletes only rows byte-identical
   to `scan_bars`.
5. Space is only returned after a rewrite: `VACUUM (FULL, ANALYZE) vie.market_candles;` at a quiet time (locks the table
   for seconds at ~30 MB). Cannot run inside a migration.

## Rollback

`046 down` restores the trigger, the DESC index and drops the view/diagnostics/constraint. Bars written while 046 was
applied are not back-filled into `market_candles`; if needed, rerun the 031 backfill statement for the window. Application
code falls back to the base table automatically (tested: `test/integration/storage-remediation.integration.mjs`).

## Risks

- Reads of the derived series now join `scan_bars`; measured cold 8-day load of one series on production ~2.5 s
  (EXPLAIN ANALYZE, read-only), dominated by cold heap reads. Acceptable for the hourly baseline engine; watch it.
- Derived history is bounded by `scan_settings.bar_retention_days` (constraint keeps it >= 9).
- If an entitlement is revoked, derived bars fetched after the revocation stop being visible (same as the write trigger).

## Evidence

- `test/postgres/validate-migrations.sh`: 046 up, smoke, down, rollback smoke, re-apply, final down — pass (local PG17).
- `test/integration/storage-remediation.integration.mjs`: 5/5 pass (stored once, read through repository, stored wins,
  rights not widened, pre-046 fallback, diagnostics, retention constraint).
