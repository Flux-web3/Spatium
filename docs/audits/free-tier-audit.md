# Free-tier audit: Render Free and Supabase Free

Scope: read-only checks on 13 Dec 2026 (about 12:15 UTC). No paid infrastructure, no keep-alive traffic, nothing
changed. Budget rule from `docs/FREE-TIER-DEPLOYMENT.md` applies: Supabase Free project `spatium-prod` and one
Render Free web service, no spend.

## Summary

| # | Finding | Severity |
| --- | --- | --- |
| F1 | **Supabase database is 634 MB; the Free quota is 500 MB.** Measured growth on 10–13 Dec was 60–100 MB a day (mostly 34-day backfills of newly created 5m mirror series); steady state is estimated at 28–31 MB a day. See `supabase-storage-investigation.md`. | **Critical** |
| F2 | GitHub Actions jobs are not starting (billing or spending limit), so the daily backup has not run since 10 Dec, no migration can be applied through the workflow, and Render's auto-deploy (which waits for checks) never fires. | High |
| F3 | Render web service is within limits: one free instance, 35 to 117 MB of 512 MB memory, sleeping and waking as designed. | OK |
| F4 | Edge Function invocations are negligible (no requests logged in the last 24 h). | OK |
| F5 | Telegram delivery failures are transient ("fetch failed", retried); 4,369 of 4,369 outbox messages ended `sent`. | OK |

## F1: database over the Free quota (critical)

**Facts** (all **verified (prod read)**):

- Organization "FortaFlow Org" is on the `free` plan; project `spatium-prod` database size is 634 MB (649 MB for
  all databases in the cluster). `default_transaction_read_only` is still `off`.
- Largest tables: `vie.market_candles` 326 MB (about 1.09 million rows), `vie.scan_bars` 214 MB (1.53 million
  rows), `vie.volume_baseline_observations` 48 MB. Everything else is under 12 MB.
- `vie.market_candles` holds 1,031,582 five-minute rows (first 9 Nov 2026) and 76,700 daily rows. Each day adds
  about 33,300 five-minute rows, the same count `vie.scan_bars` adds.
- `vie.scan_bars` is pruned hourly to `bar_retention_days = 34`. The five-minute rows in `vie.market_candles`
  have no retention.

**Supabase's rule** (docs, "Understanding Database and Disk Size", read 13 Dec 2026): "Free Plan projects enter
read-only mode when your database size exceeds 500 MB." Disk metrics are updated daily. **verified (docs read)**

**Root cause.** Migration 031 mirrors every closed scanner 5m bar into `vie.market_candles` as an append-only
research series so the VIE-001 v2 baseline engine can hash same-slot baselines. `market_candles` rejects
deletes (`vie.reject_mutation`), and no retention job covers those series. The free-tier sizing in
`docs/FREE-TIER-DEPLOYMENT.md` (about 186 MB total) was written before 031 and does not include this mirror.
**verified (code read)**. Correction (13 Dec, later read): the earlier "about 10 MB a day" undercounted. It missed per-series backfill and the `volume_baseline_observations` stream (about 28k rows a day since 11 Dec). Measured figures, a 68 MB redundant index and a costed remediation plan are in [`supabase-storage-investigation.md`](supabase-storage-investigation.md).

**What read-only mode would do.** Inserts fail. The Telegram intake RPC would error, the Edge Function would
answer 503, and Telegram retries each update for up to 24 hours before dropping it. Scanner collection, alerts
and outbox delivery would stop. **inferred**

**Options (none applied; Flux's call):**

| Option | Effect | Cost | Notes |
| --- | --- | --- | --- |
| A. Add retention for the 5m mirror series in `market_candles`, scoped to the 5m mirror series only, keeping the append-only guard for every other row | With 10 days kept (the engine reads 8), the mirror drops from about 303 MB to about 89 MB once old rows are deleted **and** the table is compacted once with `VACUUM FULL` | Free | Estimated total about 420 MB. Correction (13 Dec, later): keeping 34 days would not help, because the mirror already holds about 34 days. Implemented as migration 045 on `claude/spatium-db-retention`; see [db-retention-fix.md](db-retention-fix.md). **inferred** estimate |
| B. Stop mirroring: compute VIE-001 v2 baselines from `scan_bars` directly | Removes about 326 MB | Free | Larger code change; touches the baseline provenance design in 031. **inferred** |
| C. Shrink the scanner (fewer markets or a shorter 5m window) | Proportional saving | Free | Migration 039 requires `bar_retention_days >= 34` for the 30-day profiles, so the window cannot simply drop. **verified (code read)** |
| D. Upgrade Supabase to Pro | 8 GB disk | Paid | Outside the current budget rule. **owner decision required** |

A or B needs a migration, a local replay and a deliberate production apply; it was not done here because the
brief excludes production changes. **owner decision required**

## F2: GitHub Actions not running

- The latest CI run (13 Dec 12:13 UTC) failed before any job started: "The job was not started because recent
  account payments have failed or your spending limit needs to be increased." **verified (prod read: GitHub API)**
- `SPATIUM database (Supabase production)` scheduled runs failed on 10, 11 and 12 Dec; the last successful run was
  a manual one on 10 Dec 05:51 UTC. The workflow's scheduled job is the daily backup and restore test, so
  **no backup has been taken since 10 Dec**. **verified (GitHub API)**; same billing cause **inferred**
- Render deploys only after checks pass (`autoDeployTrigger: checksPass`), so nothing merged to `main` reaches
  production while Actions are blocked. **verified (prod read: Render API)**

Fix: the account's GitHub billing or spending limit; only Flux can change it. GitHub Free includes 2,000
minutes a month for private repositories, so a $0 spending limit is enough once the payment problem is cleared.
**owner decision required**

## F3: Render

| Check | Result |
| --- | --- |
| Services | `spatium-mbym` (free, active, Frankfurt, Docker) and `spatium` (free, suspended by user) **verified (prod read)** |
| Memory | 35 to 117 MB used against a 512 MB limit over the last 24 h **verified (prod read)** |
| Sleep/wake | Nine different instance ids in 24 h, consistent with free-tier sleep and pg_cron wake-ups **inferred** |
| Instance hours | One awake service uses at most 744 h in a 31-day month, under the 750 h workspace quota. The suspended service uses none. **inferred** |
| Errors | Only `401 unauthorized` API requests (expired Mini App sessions) and transient Telegram `fetch failed` retries **verified (prod read)** |

Recommendation: keep the second service suspended (or delete it) so it can never start consuming the shared
750 hours. **proposed**

## F4 and F5

- Edge Function: no invocations in the last 24 h; 12 Telegram updates stored in total. Far below 500,000 a month.
  **verified (prod read)**
- pg_cron: 7,233 successful runs in 24 h, no failures (two jobs every 30 seconds plus hourly and daily jobs);
  `cron.job_run_details` is 4 MB and pruned daily by `spatium-cron-history`. **verified (prod read)**
- Project pausing is not a risk while the scanner runs every 30 seconds. **inferred**
