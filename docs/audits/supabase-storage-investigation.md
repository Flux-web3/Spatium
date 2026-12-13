# Supabase storage investigation: spatium-prod over the Free quota

Read-only investigation of project `spatium-prod` (`xvlahjereqrwamjhnqhc`, PostgreSQL 17, migration 039).
It was run on 13 Dec 2026, 12:40–12:55 UTC, through `SELECT` queries only. No row, setting, retention policy or index was changed.

Evidence labels:
- **measured**: a production read on 13 Dec 2026.
- **docs**: Supabase documentation.
- **code**: this repository.
- **estimate**: arithmetic on measured values; the method is stated next to each figure.

## 1. Size against the quota

| Item | Value | Label |
|---|---|---|
| `pg_database_size('postgres')` | 665,261,747 B (634 MB) | measured |
| Sum over all databases (the figure Supabase's docs use for "database size") | 649 MB | measured |
| Free-plan quota | 500 MB per project; "Free Plan projects enter read-only mode when your database size exceeds 500 MB" | docs ("Understanding Database and Disk Size"; "About billing") |
| Free-plan disk | 1 GB (the database, WAL and system files share it) | docs |
| `default_transaction_read_only` | `off`; writes were still landing at 12:46 UTC | measured |

The project is 30% over the quota and is not read-only yet. The docs say disk metrics are refreshed daily, so read-only mode can begin at any refresh.

## 2. Where the space is

| Relation | Total | Heap | Indexes | Live rows | Retention |
|---|---|---|---|---|---|
| `vie.market_candles` | 326 MB | 182 MB | 144 MB (pkey 77 MB, `market_candles_baseline_5m_lookup` 68 MB) | 1,108,714 | **none**; append-only via `vie.reject_mutation` |
| `vie.scan_bars` | 214 MB | 164 MB | 50 MB | 1,604,749 | 34 days (`vie.scan_prune`, hourly; `bar_retention_days = 34`) |
| `vie.volume_baseline_observations` | 48 MB | 38 MB | 10 MB | 84,803 | **none** |
| `vie_app.bot_messages` | 11 MB | | | 4,375 | 30 days (`vie_app.retention_prune`) |
| Everything else | under 4 MB each | | | | |

Together the first three relations hold 588 MB of the 620 MB of user relations (**measured**).

`vie.retention_policies` has 0 rows, and no retention run has ever been recorded (**measured**).

## 3. Findings

### F-S1: the 5m rows in `market_candles` are an exact duplicate of `scan_bars`

**Measured:**
- `market_candles` holds 1,032,191 five-minute rows across 192 series, opening from 9 Nov to 13 Dec.
- All 1,032,191 have a `scan_bars` row for the same market and open time with identical OHLCV values.

**Code:** migration 031 created the copy. It added an `AFTER INSERT` trigger on `scan_bars` (`scan_mirror_baseline_candle`, `ON CONFLICT DO NOTHING`), plus a backfill. The purpose was to give the VIE-001 v2 baseline engine a rights-gated, append-only 5m research series.

### F-S2: growth is much faster than the 10 MB/day in `free-tier-audit.md`

**Measured:** 1,068,476 of the 1,108,714 `market_candles` rows were first ingested from 10 Dec onward:

| Day | Rows ingested |
|---|---|
| 10 Dec | 404,447 |
| 11 Dec | 275,711 |
| 12 Dec | 256,757 |
| 13 Dec, to 12:4x UTC | 131,561 |

**Measured:** most of that is backfill when a new 5m series is created. Each new series gets up to 34 days of mirrored bars:

| Day | New 5m series |
|---|---|
| 10 Dec | 124 |
| 11 Dec | 30 |
| 12 Dec | 25 |
| 13 Dec | 13 |

On 12 Dec, 235,253 of the 268,190 five-minute rows ingested in 24 hours had open times more than 1 day old.

**Estimates:**
- **Steady-state mirror growth:** 39,013 to 47,569 new five-minute bars a day (measured for 12 and 11 Dec) × about 294 B a row (326 MB / 1.11M rows, indexes included) ≈ **11–14 MB a day**.
- **Backfill per new series:** about 9,800 rows ≈ **2.9 MB**. On 12 Dec that was about 70 MB.
- **`volume_baseline_observations`:** 27,857 to 28,145 rows a day since 11 Dec (measured), for 137 series, at about 597 B a row (indexes included) ≈ **16–17 MB a day**. This table did not exist in the audit's growth figure.
- **Steady state with no further series:** about 28–31 MB a day. The observed rate over the last three days was 60–100 MB a day because of backfill.
- **Headroom:** 43 markets have no 5m series yet (measured), and all 43 are inactive. Backfill resumes only if they activate, at up to about 125 MB.
- **Disk:** the 1 GB Free disk would be exhausted in about 2 weeks at the steady rate (a timing estimate, not a measurement), regardless of read-only mode.

### F-S3: a redundant 68 MB index

`market_candles_baseline_5m_lookup` is `(series_id, open_time DESC)`. The primary key is `(series_id, open_time)`.

A PostgreSQL B-tree can be scanned in either direction, and both indexes have a single sort direction. So the DESC index serves no ordering the primary key cannot serve (PostgreSQL documentation, "Indexes and ORDER BY").

It reports 1,626,163 scans (measured). The planner chooses it today, but would use the primary key's backward scan without it.

Dropping it frees **68 MB** immediately (measured index size); no VACUUM is needed.

### F-S4: no product feature reads the two unbounded tables

**Code:** no file in `apps/product` or `packages/product`, and no `vie_app` or `vie_pub` view, reads `vie.market_candles` or `vie.volume_baseline_observations`. Their readers are:
- the VIE-001 baseline engine (`baseline-policy-repository`);
- the operator research and qualification CLIs;
- the retention inventory.

User-facing scanner alerts use `scan_bars` and the migration 039 profiles.

### F-S5: the baseline policy needs 7 days, not 34

**Code:** `config/vie001-baseline-policy.proposed.v2.json` sets `lookbackCalendarDays = 7` and `minimumEligibleSamples = 5`. The mirror keeps everything forever, while `scan_bars` already keeps 34 days of the identical data.

### F-S6: `DELETE` alone does not reduce the quota figure

Deleted rows become reusable space after (auto)vacuum, but the files do not shrink. The database size only falls after one of:
- `VACUUM FULL` on the table (takes an `ACCESS EXCLUSIVE` lock for the duration and needs temporary space about the size of the rewritten table);
- dropping an index or table;
- `pg_repack` (an extension; check availability first).

While `market_candles` is locked, the mirror trigger would block `scan_bars` inserts. **code + docs**

## 4. Remediation plan (nothing applied; each item needs owner approval)

Ordered by risk-adjusted value. Savings are against 649 MB.

| # | Action | Saving | Risk | Needs |
|---|---|---|---|---|
| R1 | Migration: `DROP INDEX vie.market_candles_baseline_5m_lookup` | **68 MB** immediately (measured index size) | Low. Lookups move to the primary key's backward scan. Verify the baseline engine's query plan on a restored copy first. | Migration, replay, production apply (owner) |
| R2 | Stop creating new mirror series when markets activate (or create them without the 34-day backfill) | Avoids up to about **125 MB** (estimate: 43 inactive markets × 2.9 MB) | Low. Newly activated markets get no VIE-001 research baseline until they have 7 days of bars. | Code change |
| R3 | Retention for the 5m mirror series only, keeping 10 days (7-day policy lookback plus 3 days of margin). Do it through the existing retention framework: register a policy, then dry-run, then an authorised archive-then-delete. Then `VACUUM FULL vie.market_candles` in a quiet window. | About **156 MB** (estimate: 529,100 rows older than 10 days, measured, × about 294 B) | Medium. It needs a scoped change from `vie.reject_mutation` to the retention-aware guard (`vie.reject_mutation_unless_retention`, migration 007 pattern) for the mirror series only. `retention-service.ts` marks `market_candles` `deletable: false`, so that must change for mirror series. The lock blocks scanner inserts for the duration. Rows 10–34 days old are still in `scan_bars`, so no data is lost that the scanner does not already hold. | Migration, code, registered policy, production run (owner) |
| R4 | Retention for `volume_baseline_observations` at 7 days. Rows carry `input_hash`/`observation_hash` and are recomputable from candles plus the policy hash. | Caps it near **115 MB** (estimate: 7 × 16.6 MB) instead of unbounded growth; frees nothing today (only 212 rows are older than 7 days, measured) | Low to medium. Older provisional research observations are lost unless archived first. | Migration, registered policy (owner) |
| R5 | Pause the production VIE-001 v2 baseline loop. Its policy is `proposed`/provisional research, and no product feature reads its output. | Stops about **16–17 MB a day**, and removes the reason for the mirror | Low for users; it stops a research data stream | Configuration (owner) |
| R6 | Structural fix: compute VIE-001 baselines from `scan_bars` directly and remove the mirror (stop the trigger, then drop or empty the 5m mirror series) | About **300 MB** (estimate: 1,032,191 / 1,108,714 of 326 MB) | Medium to high. It changes the provenance and rights design of 031 and needs a new rights-gated read path. | Design decision, migration, code (owner) |

**Recommended sequence:**
1. R1 and R2: low risk, about 68 MB now, and it stops backfill.
2. Either R5, or R3 + R4:
   - R1 + R3 brings the total to about **425 MB** (649 − 68 − 156; estimate), below the quota with about 75 MB of headroom.
   - Adding R4 bounds the remaining growth.
3. Plan R6 as the durable fix. Without it, the free tier carries the same 5m bars twice.

**Not recommended:**
- Raising `bar_retention_days` above 34, or lowering it below 34: migration 039's 30-day profiles need at least 34 (code).
- Ad-hoc `DELETE` statements outside the retention framework: they bypass the audit trail and the append-only guard.
- Upgrading to Pro: paid, so outside the free-only rule.

## 5. What was not checked

- WAL size (`pg_ls_waldir` reads server files and was deliberately not used).
- The dashboard's daily disk metric.
- Whether `pg_repack` is installed.
- The baseline engine's actual query plan without the DESC index. Verify it on a restored copy before R1.
