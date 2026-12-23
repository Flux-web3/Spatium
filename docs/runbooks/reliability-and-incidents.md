# SPATIUM reliability audit and incident runbook (Build 16, 19 Dec 2026)

Labels: **verified (prod, read-only)**, **verified (local test)**, **code read**, **inferred**, **owner decision**.

## 1. Audit findings

| Area | Finding | Evidence |
| --- | --- | --- |
| Scheduling | All live work runs in Supabase pg_cron (scan every 30 s, liquidity every 30 s, prune hourly, retention hourly, wake backstop every minute, cron-history daily). Render Free runs only the web service. | `cron.job`, `cron.job_run_details` last 24 h: 2,855 scan runs ok, 2 failed; 11 failures in total, all 02:48–02:50 UTC (one platform blip). **verified (prod, read-only)** |
| Market data | 109 active markets across 4 venue/products, newest bar 10 min old (normal: open time of the last closed bar), no stale market, no request stuck > 10 min, 90 request failures in 24 h (50 error, 40 warn). | **verified (prod, read-only)** |
| Daily engine | Last completed `scan_engine_runs` 12 Dec 07:53 UTC. It is started from GitHub Actions, which do not start while account billing is failing. | **verified (prod, read-only)** |
| Backups | Daily `spatium-database.yml` backup failed every day 12–19 Dec (billing). Last successful backups: 9 and 10 Dec (artifacts `spatium-backup-48477806370`, `-48482730679`, ~2.4 MB, kept 30 days → expire ~9 Jan). No backup after 10 Dec exists through this path. Supabase-side backups on the Free plan are not verified here. | GitHub API runs/artifacts. **verified** |
| Restore test (defect, fixed) | `pg_restore` always connected to the *source* server even when `SPATIUM_RESTORE_ADMIN_DATABASE_URL` pointed elsewhere, so every restore test created a full copy inside the production Supabase project (quota impact while already over quota). The CLI also exited 0 when the restore test failed. Both fixed. | Reproduced locally: restore went to the source port. **verified (local test)** |
| Telegram webhook | Secret-checked, size-limited, rate-limited; stores the update (PK `update_id`, `ON CONFLICT DO NOTHING`) before acknowledging, so duplicate deliveries and Telegram retries are no-ops; processor retries 5× then marks `failed` (dead letter). Bot outbox has `dedupe_key` UNIQUE and `dead` state. Production: 12 updates done, 10,690 messages sent, none failed/dead. | `apps/product/src/server.ts`, `workers.ts`, `packages/product/src/store.ts`; prod counts. **code read / verified (prod, read-only)** |
| Health endpoint | `/api/app/v1/health` is liveness only (static). Kept that way on purpose: a dependency check there would make Render restart the service on a database blip. Deep health is now in the database (047) and `ops:health`. | **code read** |
| Ingestion recovery | The scanner re-requests from per-market cursors (`next_5m_ms`), so a missed cycle is filled on the next one; in-flight requests are one per market/kind (unique index). | migration 016. **code read** |

## 2. What was built

- **Migration 047 `vie.operational_health()`**: one read-only JSON report: market-data staleness, ingestion errors and stuck requests, daily-engine age, last verified backup and restore test, storage vs the 500 MB quota, pg_cron failures (when visible), Telegram inbox/outbox dead letters and backlog. SECURITY INVOKER; EXECUTE for `vie_engine` only; sections the caller cannot read say `not_visible`. Thresholds are arguments; defaults are engineering defaults, **not owner-approved**, and the report says so.
- **`ops:health`** (`node apps/worker/dist/admin.js ops:health`): prints the report; exit 0 ok, 1 degraded, 2 failing, so an operator's own cron (or CI once billing is fixed) can alert.
- **`scripts/ops/backup-and-restore-test.sh`**: encrypted backup plus restore test from any operator machine with Docker and Node, restoring into an isolated, throwaway PostgreSQL 17, so neither GitHub Actions nor the production quota is involved.
- **Restore fixes**: `restoreToolConnection` (pg_restore targets the restore server); the CLI uses `SPATIUM_RESTORE_TOOL_DATABASE_URL` or the admin URL; a failed restore test exits 1.

## 3. Verification

| Check | Result |
| --- | --- |
| Migration replay 001→047 with 047 up/smoke/down/re-apply | pass **verified (local test)** |
| `scripts/ops/backup-and-restore-test.sh` against a migrated PG17 source (through 047) | backup `bk-20261219t235409-7c27cef6` encrypted; restore into isolated PG17 **passed all 22 checks** (checksum, decryption, schemas, migrations, table integrity, views, triggers, constraints, functions, append-only, signal replay, …); no restore database on the source server **verified (local test)** |
| Same script before the fix | restore failed: `pg_restore` connected to the source port; script then refused to report success after the exit-code fix **verified (local test)** |
| `ops:health` on that database | `failing` (no active markets), backups `ok` after the restore test; exit 2 **verified (local test)** |
| Existing `backup.integration.mjs` | 5/5 **verified (local test)** |
| Production backup with this script | **not run**: needs the owner-held production URL and key; no production writes were made. |

**Backups are not proven to work for production until the owner runs the script against production and the restore passes.**

## 4. Incident runbook

First step for every incident: `SELECT vie.operational_health();` (Supabase SQL editor, after 047) or `ops:health`.

| Symptom | Check | Action |
| --- | --- | --- |
| Database over quota / read-only | `vie.storage_diagnostics()`; `pg_database_size` | Follow `docs/runbooks/storage-remediation-046.md`. Supabase read-only recovery: `SET default_transaction_read_only = off` in the session, delete per the approved plan, `VACUUM FULL` the table, then confirm. **Owner approval for any deletion.** |
| Stale market data (`marketData` degraded/failing) | `cron.job_run_details` for `spatium-market-scan`; `vie.scan_log` errors; venue status | If cron is failing, check Supabase status; if one venue fails, wait (cursors resume); never back-fill with an unapproved source. |
| Ingestion errors above threshold | `SELECT event, detail FROM vie.scan_log WHERE level='error' ORDER BY at DESC LIMIT 20` | Rate limits (429/418) back off by design; geo-blocks need the region policy; persistent 4xx needs a code fix. |
| Daily engine stale | `vie.scan_engine_runs` | Blocked by GitHub Actions billing. Run the engine command from an operator machine only with owner approval (it writes production rows). |
| Backups stale/failing | `checks.backups` | Run `scripts/ops/backup-and-restore-test.sh` with production credentials (owner). Store artifacts outside the repository and outside temp dirs. |
| Telegram dead letters / failed updates | `vie_app.telegram_updates WHERE state='failed'`; `vie_app.bot_messages WHERE state='dead'` | Inspect `last_error`; fix cause; retry through the operator commands (`notifications:retry`). Webhook replays are idempotent. |
| Render web service down | Render dashboard / logs | Free instances sleep; the first request wakes them (~1 min). Do not add paid workers or keep-alive pings. |

## 5. Owner decisions

1. Run the backup script against production now (last backup is 10 Dec; artifacts expire ~9 Jan), and choose where encrypted artifacts are kept.
2. Approve 047 together with 041–046.
3. Approve or replace the default health thresholds.
4. GitHub Actions billing (daily engine, scheduled backups, CI).
