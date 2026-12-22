# Storage growth control (Build 23, migration 050)

> **Superseded figures (22 Dec 2026).** Re-measured live: database 752.6 MB, lookup index 53.8 MB, observations 173.4 MB, growth about 4.5 MB/h during scanner backfill. The Free plan has a 1 GB disk; read-only mode triggers above 500 MB of database size.
> Before acting, follow [the approval package](../release/PRODUCTION-REMEDIATION-APPROVAL-PACKAGE.md), especially:
> - VACUUM FULL only after the index drop and retirement;
> - 045's 14-day observation retention does not save space;
> - 045 deletes nothing when applied. Its retention starts only when the owner enables it (`vie.set_retention_policy`, step RET, decision D1, with A0 evidence). It then deletes 26,549 mirror rows from 3–7 Dec that exist nowhere else.
> - C1 (checksum reconciliation) must precede any migration: `migrate` refuses the 019–025 drift.


Status: **implemented and locally verified; nothing applied or run in production.** Every write
step below needs explicit owner approval.

## 1. Production measurement (read-only, 20 Dec 2026 06:10 UTC)

Measured with read-only catalogue queries against `spatium-prod` (PG 17.12). The figures are not
estimates.

| Item | Value |
|---|---|
| Database size | **649,991,859 bytes (650 MB)**. It was 601 MB on 19 Dec and 507 MB on 18 Dec. |
| Supabase Free quota | 500 MB; the project goes read-only above it. **It is over the quota now.** |
| Read-only mode | Not yet active (`default_transaction_read_only = off`). |
| Applied migrations | **039** (`039_volume_profile_baseline_ranges`; 39 rows). This corrects the earlier record that said 040. |
| 045 / 046 in production | **Neither is applied**; the 031 mirror trigger `scan_bars_mirror_baseline` is still active. |

**Relation sizes**

| Relation | Total | Breakdown | Rows | Notes |
|---|---|---|---|---|
| `vie.market_candles` | 236.7 MB | heap 152.2, idx 84.5 (pkey 42.2 + lookup 42.2) | 884,621 | 771,529 are 5m mirror rows (742,713 on 19 Dec); 113,399 are `1d` candles. |
| `vie.scan_bars` | 171.4 MB | — | 1,075,236 live / 160,957 dead | `bar_retention_days = 15`; 105 active markets; ~39k rows/day now (93.9k on 9 Dec). |
| `vie.volume_baseline_observations` | 154.8 MB | — | 260,470 | ~26.6k rows/day; oldest 13 Nov; unbounded at 039. |
| `vie_app.bot_messages` | 34.1 MB | 24.6 MB TOAST | 12,570 | ~950 rows and ~2.3 MB per day. |
| `liquidity_assessments` | 11.8 MB | | | |
| `market_alerts` | 7.4 MB | | | |
| `cron.job_run_details` | 4.9 MB | | | Bounded (oldest 17 Dec). |
| `volume_surge_events` | 3.8 MB | | | ~430/day, append-only. |

**Reconciling the "739k duplicates" figure.** The 739k figure was the mirror-row count on 18–19 Dec
(742,713 on 19 Dec). It counted *all* 5m rows that the trigger copied, not rows proven identical to
`scan_bars`. The production query that checks identity row by row timed out at 60 s, and I did not
retry it in a heavier form. The cleanup function therefore re-proves identity itself and deletes
only byte-identical rows; its dry run reports the real count.

Growth at 039 is about 27–30 MB/day:
- mirror copies, about 10.5 MB/day;
- observations, about 15.8 MB/day;
- bot messages, about 2.3 MB/day.

## 2. Forecast

The forecast comes from `projectStorage` in `apps/worker/src/storage-diagnostics.ts`, applied to
`PRODUCTION_MEASUREMENT_2026_12_20`. Figures are **logical** sizes in MiB. They are a model, not a
measurement.

| Scenario | day 0 | day 7 | day 14 | day 30 | day 60 | Still unbounded |
|---|---|---|---|---|---|---|
| status quo (039) | 620 | 768 | 916 | 1,340 | 2,104 | mirror, 1d candles, observations, surge events |
| 045 only | 620 | 556 | 531 | 554 | 565 | 1d candles, surge events (< 1 MB/day) |
| 045 + 046 | 580 | 446 | 391 | 413 | 425 | as above |
| 045 + 046 + 050 cleanup + VACUUM FULL | 383 | 387 | 391 | 413 | 425 | as above |
| above + observations 7 d + scan_bars 9 d | 383 | 262 | 248 | 277 | 288 | as above |

Model assumptions:
- Rows in a retention window age out uniformly.
- New rows accumulate up to rows/day × retention.
- Unmodelled relations stay constant.
- The 050 scenario assumes every mirror row is identical to `scan_bars`, which makes it an upper
  bound on savings.

Recompute it with `ops:storage`.

**7 versus 14 days of observation retention.** At ~26.6k rows/day and ~594 bytes/row:
- 14 days holds ~372k rows, about 221 MB;
- 7 days holds ~186k rows, about 110 MB.

The 7-day setting saves about 110 MB at steady state. It also shortens the history that baseline
recomputation can use. The owner decided 14 days (18 Dec), so 7 days needs a new owner decision.
It is not changed in code.

**Physical size.** DELETE does not shrink table files. Supabase measures database size, so the
space returns only after a rewrite (`VACUUM FULL`) or after enough reuse by new rows. 045 and 046
alone bring the *logical* size under the quota in about 10–14 days. The *physical* size of
`market_candles` stays near 237 MB until it is rewritten.

## 3. Unbounded growth inventory

| Source | At 039 | After 045 + 046 |
|---|---|---|
| 5m mirror rows in `market_candles` | unbounded, ~39k/day | none written; existing rows age out in 10 days |
| `volume_baseline_observations` | unbounded | 14-day retention (045) |
| `scan_bars` | bounded, 15 days (setting) | bounded; ≥ 9 days enforced (046) |
| `bot_messages` | bounded, 30 days | unchanged |
| `market_candles` 1d | unbounded, ~330/day (~0.09 MB/day) | unchanged; acceptable |
| `volume_surge_events` | unbounded, ~430/day (~0.3 MB/day) | unchanged; it is the product's history |
| `storage_samples` (050) | n/a | 1 row/day, pruned at 400 days |

## 4. Operator commands

| Command | Writes | Exit code |
|---|---|---|
| `node apps/worker/dist/admin.js ops:storage [--quota-mb 500]` | read-only | 2 over quota or critical, 1 warning, 0 ok |
| `ops:storage-sample` | one row per UTC day | — |
| `ops:storage-cleanup` | dry run by default; audit row only | — |
| `ops:storage-cleanup --apply true --authorized-by <name> [--limit 50000]` | deletes identical mirror rows | — |

`ops:storage` prints the live report, all scenarios and the procedure. Without 050 it falls back to
a catalogue-only report.

Before `ops:storage-cleanup --apply` deletes anything it refuses unless both hold:
- `SPATIUM_ENVIRONMENT` / `VIE_ENVIRONMENT` is explicitly `development`, `test`, `local` or `ci`, or
  `SPATIUM_STORAGE_CLEANUP_APPROVED=true` is set (fail-closed);
- the 031 mirror trigger is absent.

## 5. Emergency procedure (every write needs owner approval)

| # | Step | Lock and downtime | Reversible |
|---|---|---|---|
| 1 | Take and verify an encrypted backup (`backup:run`, `backup:verify`); save the `ops:storage` output. | REPEATABLE READ snapshot; no lock | n/a |
| 2 | Apply **045** then **046**. Both delete nothing; mirror retention stays off until the owner enables it (RET). | Short ACCESS EXCLUSIVE on `scan_bars` / `market_candles` for trigger and index DDL (sub-second at this size) | 046 down re-creates the trigger and index; 045 down restores strict append-only |
| 3 | Apply **050**. | catalogue only | 050 down |
| 4 | Run `SELECT vie.retire_redundant_mirror_candles(50000, true);` and record the candidate count. | none | nothing changes |
| 5 | Repeat `SELECT vie.retire_redundant_mirror_candles(50000, false);` until `candidates = 0`. | ROW EXCLUSIVE; one short transaction per batch; the scanner keeps running | `vie.rematerialize_mirror_candles(series, since)` re-inserts from `scan_bars` while the bars are still retained |
| 6 | `VACUUM (FULL, ANALYZE) vie.market_candles;` | **ACCESS EXCLUSIVE** for the rewrite. About 113k remaining rows, so seconds to about a minute. Candle readers and the daily-candle writer wait; run outside the daily engine window. The rewrite needs free space for the new copy (~35 MB). | no (space only) |
| 7 | Run integrity checks (below). | none | n/a |

Optional, each a separate owner decision:
- observation retention 7 days (a new migration; it changes 045's constant);
- `scan_bars` retention 9 days (a setting).

Then run `VACUUM (FULL) vie.volume_baseline_observations` and `vie.scan_bars` with the same lock
caveat. `scan_bars` is written every few minutes, so schedule its rewrite in a quiet scanner window.

**If the project is already read-only.** Supabase documents that a session can be switched to
read-write to free space. Use `SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE;` in the
operator session, then run steps 4–6. Do this only with approval and only for the cleanup.

**Never** run `VACUUM FULL` on the whole database, `TRUNCATE`, or a manual `DELETE` that bypasses
the 045 and 050 guards.

## 6. Post-cleanup integrity checks

- `SELECT vie.storage_diagnostics();` must show:
  - `storedMirrorRowsDuplicatingScanBars = 0`;
  - `mirrorTriggerPresent = false`;
  - `retention.*BeyondRetention` near 0 after the next `scan_prune`, **only if** the owner enabled that policy (RET); otherwise it is expected to stay non-zero.
- Read-path parity: for three scanner series, the count and last open time from
  `vie.market_candles_resolved` must equal those taken before step 5. The integration test
  `050: retiring redundant mirror rows leaves the read path unchanged` checks this locally.
- Fundamentals and Volume Intelligence: `ops:health` must report marketData and dailyEngine as not
  failing; surge detection reads `scan_bars` and baselines, which cleanup does not touch.
- `SELECT count(*) FROM vie.storage_cleanup_runs` must show the audit trail.

## 7. Verification evidence (local only, not CI, not production)

| Check | Result |
|---|---|
| `test/postgres/validate-migrations.sh` | up / smoke / down / rollback / reapply through 051, exit 0 |
| `test/postgres/smoke_050.sql` | guard refusal, dry run, identical-only deletion, read-path parity, audit immutability, reversal, forecast statuses, grants |
| `test/integration/storage-remediation.integration.mjs` | 7/7, including the 050 read-path parity and the fail-closed CLI |
| `test/worker/storage-diagnostics.test.mjs` | 9/9 (model invariants, thresholds, procedure ordering and approvals) |
