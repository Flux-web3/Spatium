# M2 (045–046) and M3 (047–051): dependency audit

23 Dec 2026. **Audit only: nothing here is approved or scheduled.** The migrations are already on `main` (PR #85) and were not
changed. The one edit in this area is to the *down* file of 045, which left its ledger row behind.

## Dependencies

| Migration | Needs | Effect on production |
| --- | --- | --- |
| 045 | 001, 004, 016 | Replaces two append-only triggers and `scan_prune()`. Deletes nothing: both new retention rules start switched off. |
| **046** | 045, the mirror trigger, `bar_retention_days` ≥ 9 | Adds `vie.market_candles_resolved`; **drops the trigger that fills the 5m copy**, and one index |
| 047 | 001, 007, 013, 016 | Adds a read-only health function |
| 048 | 042, 043 (**M1**) | Adds two columns to the surge-explanation view |
| 049 | 043 (**M1**) | Adds a product view |
| 050 | 045, 046 (**M2**) | Adds storage reports and an owner-run cleanup. **Adds a daily pg_cron job** (`spatium-storage-sample`, 03:17 UTC). |
| 051 | 001 | Adds the view that PR #80's schema gate reads |
| 052 | 014–016, 051 (**M3**) | A separate stage after M3: temporary alert records, permanent counts. Deletes nothing itself; the next hourly job then deletes alert records over 24 hours old ([details](../ALERT-LIFECYCLE.md)) |

So M3 cannot run before M2 (050), and neither can run before M1 (048 and 049 use its objects; the runner also refuses gaps).

Production today (read-only, 23 Dec 09:11 UTC): `bar_retention_days` is 15; the mirror trigger and the index exist; none of the new objects
checked exists; pg_cron is available.

## Render: what M2 needs

`8801c02` reads 5m bars from the copy that 046 stops. If it were still running, its baselines would silently go stale. So
046 needs proof that the bridge is running, not that it was merged:

1. The service is running again. It has been suspended since 21 Dec (*Monthly Quota Exceeded*).
2. The health endpoint answers 200 and names its commit in `x-spatium-commit`.
3. That commit is on `main` and contains `packages/persistence/src/candle-source.ts`.

`migrate-guard.mjs` checks 2 and 3 live. Do not remove that check to save time. Render says free usage returns at the start
of the next month; it does not promise that the service resumes by itself, or which commit it then runs.

M3 has no live check of its own, because it cannot start before 046.

## Backup age

Every stage needs a full backup at most **7 days** old. This is the binding constraint:

| If A0′ runs on | It covers C1 and M1 until | Covers M2 if Render returns on 1 Jan? |
| --- | --- | --- |
| 23 Dec | 30 Dec | No |
| 25 Dec or later | 1 Jan or later | Only on 1 Jan itself, within hours |

**Plan for a second full backup** just before M2, with the same workflow. It is also the better backup: it contains C1, M1 and the latest data.
The rehearsal takes one at level 044 and restores it with 26 of 26 checks passing. Do not extend the 7 days. An older A0′ is
still worth keeping, but its GitHub artifact expires after 30 days, so keep the offline copy.

M2 and M3 fit in the same day on one backup, and so does the merge of PR #80.

## Before M2: open work

- `stage-preflight.mjs` covers M1 only, and `migrate` now refuses every other stage until it is extended. Extend the schema reference to 046, 051 and (if shipped) 052 when M2 is approved, against the files as they are then.
- 046 needs an exclusive lock on `vie.scan_bars`, which the scanner writes every 30 seconds. A lock timeout is more likely than in M1.
  It is safe: run the stage again.
- Storage: 771 MB, growing about 1.1 MB an hour, against a Free quota of 500 MB. Supabase can switch such a project to read-only.
  Then nothing here could run; the preflight detects it. Neither M2 nor M3 shrinks the database: only the separately approved cleanup does.
- 046 is the first stage whose rollback needs an extra data step (`scripts/ops/sql/backfill-baseline-mirror-after-046-rollback.sql`).
