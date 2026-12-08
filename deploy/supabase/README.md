# SPATIUM database on Supabase (production)

SPATIUM runs one environment, **production**, until a paid Supabase plan allows a separate project for
staging. Project: `spatium-prod`, ref `xvlahjereqrwamjhnqhc`, region `eu-central-1`, PostgreSQL 17,
Free plan.

## Connections

| Who | Role | Endpoint | Where the credential lives |
| --- | --- | --- | --- |
| Product runtime (Render) | `spatium_app` (login role, member of `vie_product_app`, no access to schema `vie`) | Session pooler (Supavisor), port 5432, user `spatium_app.xvlahjereqrwamjhnqhc` | Render dashboard: `SPATIUM_PRODUCT_DB_PASSWORD` |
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
  The default privileges checked on 2026-12-08 cover only `public`, `storage` and `graphql`. Every workflow
  run re-checks this, and fails if any of those roles can use a SPATIUM schema.

## GitHub environment `spatium-production` (owner, in a browser)

Go to Repository → Settings → Environments → New environment `spatium-production`. Optionally, add
yourself as a required reviewer. Then add these secrets:

| Secret | Value |
| --- | --- |
| `SPATIUM_DATABASE_URL` | Supabase → Connect → **Session pooler** URI, with your database password filled in and no `sslmode` parameter: `postgresql://postgres.xvlahjereqrwamjhnqhc:<password>@aws-<n>-eu-central-1.pooler.supabase.com:5432/postgres` |
| `SPATIUM_PRODUCT_DB_PASSWORD` | A new random password (at least 32 characters) for `spatium_app`. Enter the same value in Render. |
| `SPATIUM_BACKUP_KEY_PRODUCTION` | 32 random bytes, base64 (`openssl rand -base64 32`). Keep an offline copy: losing it makes every backup unreadable. |

## Workflow `.github/workflows/spatium-database.yml`

Actions → SPATIUM database → Run workflow, with one of these operations:

- `migrate` applies pending migrations, creates or re-keys `spatium_app` (only a SCRAM verifier is sent),
  then checks schema status and isolation.
- `status` checks schema status and isolation only.
- `backup` runs the daily schedule step on demand. It takes an encrypted `pg_dump` of `vie`, `vie_app` and
  `vie_pub` (AES-256-GCM) from a single snapshot, and verifies it. It then restores the dump into a new,
  disposable database on the same instance and reconciles row counts and hashes. The encrypted artifact is
  kept 30 days.

The `backup` operation also runs daily at 03:17 UTC.

Why backups run here: Supabase Free has no managed backups or point-in-time recovery. Supabase recommends
regular `pg_dump` exports kept off-site. On Pro, the daily backups are kept 7 days; point-in-time recovery
is a paid add-on.

Daily backups do not store passwords for custom roles. After any restore, run `migrate` again to re-key
`spatium_app`.

## Limits of the Free plan (production risks you accept until upgrading)

- 500 MB database. The product schema is small, but market-data collection would need more.
- No managed backups and no point-in-time recovery. The workflow above is the only backup.
- A Free project pauses after a week without activity. An active bot keeps it awake; a paused project takes
  the bot down.
- Shared pooler connection limits apply. The runtime uses at most 8 connections, plus 1 for the singleton
  lock.
