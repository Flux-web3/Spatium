# SPATIUM database on Supabase (production)

SPATIUM runs one environment, **production**, until a paid Supabase plan allows a separate project for
staging. Project: `spatium-prod`, ref `xvlahjereqrwamjhnqhc`, region `eu-central-1`, PostgreSQL 17,
Free plan.

## Connections

| Who | Role | Endpoint | Where the credential lives |
| --- | --- | --- | --- |
| Product runtime (Render Free) | `spatium_app` (login role, member of `vie_product_app`, no access to schema `vie`) | Session pooler (Supavisor), port 5432, user `spatium_app.xvlahjereqrwamjhnqhc` | Render dashboard: `SPATIUM_PRODUCT_DB_PASSWORD` |
| Operator commands (GitHub Actions, `spatium-admin.yml`) | `spatium_app` | Session pooler, as above | GitHub environment `spatium-production`: `SPATIUM_PRODUCT_DB_PASSWORD` |
| Edge Function `telegram-webhook` | Supabase `service_role` through the Data API; it can execute only `public.spatium_telegram_intake` | `https://xvlahjereqrwamjhnqhc.supabase.co/rest/v1/rpc/…` | Supabase's own default function secrets (nothing to configure) |
| Migrations, login role, backups (GitHub Actions) | `postgres` (database owner, not a superuser) | Session pooler, port 5432, user `postgres.xvlahjereqrwamjhnqhc` | GitHub environment `spatium-production`: `SPATIUM_DATABASE_URL` |

- Use the **session** pooler (port 5432), never the transaction pooler (6543). The runtime holds a session
  advisory lock, which transaction pooling breaks. Render and GitHub-hosted runners are IPv4-only, and the
  direct endpoint `db.<ref>.supabase.co` is IPv6-only on the Free plan.
- TLS is `verify-full` against `prod-ca-2021.crt`, the Supabase Root 2021 CA. It is a public certificate,
  pinned here and copied into the image:
  - SHA-256 of the file: `700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7`;
  - certificate fingerprint: `80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA`;
  - valid until 2031-04-26.
- The web service never holds the `postgres` credential. Startup refuses a superuser, a role that can use
  schema `vie`, or a role outside `vie_product_app` (`verifyRuntimeRole`).
- Supabase's API roles (`anon`, `authenticated`, `service_role`) get no access to `vie`, `vie_app` or `vie_pub`.
  The only object they can reach is `public.spatium_telegram_intake(text, jsonb)`, executable by `service_role`
  alone (migration 014).
  The default privileges checked on 2026-12-08 cover only `public`, `storage` and `graphql`. Every workflow
  run re-checks this, and fails if any of those roles can use a SPATIUM schema.

## GitHub environment `spatium-production` (owner, in a browser)

Go to Repository → Settings → Environments → New environment `spatium-production`. Add yourself as
a **required reviewer**, turn off *Allow administrators to bypass configured protection rules*, and under *Deployment branches and tags*
allow only the branch `main`. Every production workflow refuses to run without these three. Then add these secrets **to the environment, never
as repository secrets** ([who can change production](../../docs/release/PRODUCTION-ACCESS.md)):

| Secret | Value |
| --- | --- |
| `SPATIUM_DATABASE_URL` | Supabase → Connect → **Session pooler** URI, with your database password filled in and no `sslmode` parameter: `postgresql://postgres.xvlahjereqrwamjhnqhc:<password>@aws-<n>-eu-central-1.pooler.supabase.com:5432/postgres` |
| `SPATIUM_PRODUCT_DB_PASSWORD` | A new random password (at least 32 characters) for `spatium_app`. Enter the same value in Render. |\n| `SPATIUM_ENGINE_DB_PASSWORD` | A separate random password (at least 32 characters) for the isolated `spatium_engine` login. Enter the same value in Render; never reuse the product password. |
| `SPATIUM_BACKUP_KEY_PRODUCTION` | 32 random bytes, base64 (`openssl rand -base64 32`). Keep an offline copy: losing it makes every backup unreadable. |
| `SPATIUM_BOT_TOKEN` | Token from BotFather (admin workflow only; the runtime's copy is in Render) |

Variables (same page, **Environment variables**), used by the admin workflow:

| Variable | Value |
| --- | --- |
| `SPATIUM_PRODUCT_DB_HOST` | `aws-<n>-eu-central-1.pooler.supabase.com` |
| `SPATIUM_BOT_USERNAME` | Bot username without `@` |
| `SPATIUM_MINIAPP_URL` | `https://<service>.onrender.com/` |
| `SPATIUM_PRODUCT_DB_ROLE`, `SUPABASE_PROJECT_REF` | Optional; default `spatium_app` and `xvlahjereqrwamjhnqhc` |\n| `SPATIUM_ENGINE_DB_USER` | Optional; default `spatium_engine` for the GitHub Actions database connection |

## Workflow `.github/workflows/spatium-production-database.yml`

Actions → SPATIUM production database → Run workflow, with one of these operations:

- `plan` lists the pending migrations and applies nothing. With `through` set to `044_…` it also runs that stage's preflight.
- `c1-check` reports the state of the 019–025 checksum reconciliation (read-only). `c1-apply` performs it once. Steps, failures and rollback:
  [docs/release/C1-M1-RUNBOOK.md](../../docs/release/C1-M1-RUNBOOK.md).
- `migrate` applies one approved stage (`through`) and nothing else. It runs from `main` only and needs the run id
  of a successful one-off full backup from the last 7 days (`backup_run`), and `confirm` = `migrate <stage> <commit SHA>`, which `plan` prints. A stage without a schema reference is refused (today: all but `044_…`). Then it checks schema status and
  isolation. Order and rollback: [docs/release/AUTO-DEPLOY-RELEASE.md](../../docs/release/AUTO-DEPLOY-RELEASE.md).
- `roles-check` prints what `roles` would change, and a code. It changes nothing.
- `roles` creates or re-keys `spatium_app` and `spatium_engine` (only a SCRAM verifier is sent) and applies
  `deploy/supabase/platform.sql` (enables `pg_net` and `pg_cron`, schedules the jobs below), in one transaction. It needs `confirm` = `roles <code>` and a
  `backup_run` of the last 7 days: [production access](../../docs/release/PRODUCTION-ACCESS.md#3-the-roles-operation).
- `status` checks schema status and isolation only.
- `backup` takes an encrypted `pg_dump` of `vie`, `vie_app` and
  `vie_pub` (AES-256-GCM) from a single snapshot, and verifies it. It then restores the dump into a throwaway
  PostgreSQL 17 on the runner and reconciles row counts and hashes. It records the job, manifest and restore
  result in `vie`. The dump, manifest, restore report and diagnostics are uploaded encrypted and kept 30 days;
  decrypt them offline with `scripts/ops/decrypt-backup-artifact.mjs`.

Nothing runs on a schedule: there is **no automatic backup**. Run `backup` by hand, from `main` only. It fails closed while the
applied migration checksums differ from the files.

Why backups run here: Supabase Free has no managed backups or point-in-time recovery. Supabase recommends
regular `pg_dump` exports kept off-site. On Pro, Supabase's own backups are kept 7 days; point-in-time recovery
is a paid add-on.

How to restore: [docs/runbooks/supabase-restore.md](../../docs/runbooks/supabase-restore.md) (tested locally, never on Supabase).

These backups do not store passwords for custom roles. After any restore, run `roles-check` and `roles` to re-key
`spatium_app`.

## Limits of the Free plan (production risks you accept until upgrading)

- 500 MB database. The product schema is small, but market-data collection would need more.
- No managed backups and no point-in-time recovery. The workflow above is the only backup.
- A Free project pauses after a week without activity. An active bot keeps it awake; a paused project takes
  the bot down.
- Shared pooler connection limits apply. The runtime uses at most 8 connections, plus 1 for the singleton
  lock.

## Platform jobs and Edge Function (free-tier intake)

`deploy/supabase/platform.sql` is idempotent and runs with the `roles` operation:

| Job | Schedule (UTC) | What it does |
| --- | --- | --- |
| `spatium-wake-backstop` | every minute | `vie_app.wake_if_work_due()`: when updates or outbox messages are due, asks pg_net to `GET` the service's health URL (at most once per 50 s). With no work, no request is sent. |
| `spatium-retention` | hourly at :23 | `vie_app.retention_prune()`: processed updates 14 d, sessions 7 d, finished messages 30 d; from migration 052 also `alert_purge()` |
| `spatium-alert-expiry` | every 5 minutes | `vie_app.alert_purge()`: closes alerts too old to send and deletes alert records past their retention (24 h). Created only when migration 052 is applied: run `roles` once after it (blocked until 052 has a reference schema). See [ALERT-LIFECYCLE](../../docs/ALERT-LIFECYCLE.md) |
| `spatium-cron-history` | daily 04:41 | Deletes `cron.job_run_details` older than 3 days |

The Edge Function `supabase/functions/telegram-webhook` receives Telegram updates. It is deployed with
`verify_jwt = false` (`supabase/config.toml`), because Telegram authenticates with its secret-token header
instead. It rejects anything without a well-formed secret before touching the database. It answers 200 only
after the update is stored (or already was), and answers 503 otherwise, so that Telegram retries. Deploy or
redeploy it with `supabase functions deploy telegram-webhook --project-ref xvlahjereqrwamjhnqhc`. Design and
limits are described in [docs/FREE-TIER-DEPLOYMENT.md](../../docs/FREE-TIER-DEPLOYMENT.md).
