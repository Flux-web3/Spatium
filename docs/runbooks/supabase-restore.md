# Restoring SPATIUM on Supabase

**This procedure has never been run against Supabase.** The steps marked *local* below ran on 24 Dec 2026 against disposable
PostgreSQL 17 servers: a source with real `pg_cron`, and an empty target whose owner is not a superuser, as on Supabase. Treat the
first real run as a test, and do it into a new project before you need it.

| Part | Evidence |
| --- | --- |
| Backup file: checksum, decryption, wrong key, changed byte | Local. The production run 51341553346 also restored its own backup on the runner before it succeeded. |
| `pg_restore` as a non-superuser into an empty database, and in place of dropped schemas | Local, small data set: 114 tables, 27 of them with rows |
| Exact schema check, C1 state, M1 and its postcheck on the restored database | Local, and in CI (`test/integration/m1-corrections.integration.mjs`) |
| Intake function, jobs | Local, with a stand-in for `pg_net` |
| Pooler or direct connection to Supabase, its default privileges, disk limits, duration with production data | **Not tested** |
| Edge Function, Render, Telegram webhook, GitHub environment against a new project | **Not tested** |

Restoring changes production. Each of steps 3 to 9 needs the owner's approval when it is done. Stop at the first result that
differs from this page.

## What a backup holds

| In the backup | Not in the backup: where it comes from |
| --- | --- |
| Schemas `vie`, `vie_app`, `vie_pub`: tables, rows, functions, triggers, policies, grants | `public.spatium_telegram_intake`: migration 014 (step 5) |
| The migration ledger `vie.schema_migrations` and the C1 audit events in `vie.audit_events` | `supabase_migrations` (Supabase's own log of applied SQL): lost. Only C1 needs it. |
| `cron.job` definitions, as a record | The scheduled jobs themselves: step 8 |
| A description of roles, extensions and settings, without passwords | Roles and passwords: steps 3 and 8 |
| | Edge Function, its secret, API keys, project settings: step 9 |

Everything written after the backup is lost. Backups are made by hand only, so that can be days. The scanner fetches recent candles
again; user settings, alerts and Telegram updates do not come back.

**Which backup.** The only full backup today (run 51341553346) is from **before C1**. It holds the 019–025 checksum drift, so C1 would
have to be repeated, which needs a decision (step 7). A full backup taken after C1 avoids that: take one before M1.

## New project or the same one

Prefer a **new project**: the old one stays untouched for investigation, and a failed attempt costs nothing. Use the same project only if
its database works and just the SPATIUM data is wrong.

A new project has another project reference. The release tools accept only `xvlahjereqrwamjhnqhc`, on purpose. Steps 7 and 8 therefore need
a reviewed pull request that changes the reference in all of these places:
`packages/persistence/src/release-target.ts`, `scripts/release/migrate-guard.mjs`, `scripts/release/preflight.mjs`,
`.github/workflows/spatium-{production-database,full-backup}.yml`, `supabase/config.toml` and `deploy/supabase/README.md`; `spatium-admin.yml`
reads the variable `SUPABASE_PROJECT_REF`. Find any others with `git grep xvlahjereqrwamjhnqhc`. A changed guard step also needs its new digest in
`scripts/release/lib/workflow-policy.mjs`.

**Size.** The database had 793 MB on 23 Dec 2026. Supabase documents a fixed 2 GB disk for Free projects, read-only mode at 95 % disk use, and a
500 MB database quota ([database size](https://supabase.com/docs/guides/platform/database-size)). A restore also writes WAL. Whether it fits a new Free project is unknown.

## 1. Stop writers and record the state

1. Suspend the Render service in its dashboard. (On 24 Dec 2026 it was already suspended.)
2. Start no workflow. Write down the time, the reason and the backup's run id.
3. If the old database still answers, take a new full backup first. Do not overwrite anything before that.

## 2. Check and decrypt the backup (*local*)

On a trusted computer with an encrypted disk, this repository built (`npm ci && npm run build`) and the PostgreSQL **17** client. Download the
artifact `spatium-full-backup-<run id>` into an empty directory `$B`. The key is the offline copy of `SPATIUM_BACKUP_KEY_PRODUCTION`, in the file `key.b64`.

```sh
(cd "$B" && sha256sum -c SHA256SUMS)
for kind in report config dump cron; do
  SPATIUM_BACKUP_KEY_PRODUCTION="$(cat key.b64)" node scripts/ops/decrypt-backup-artifact.mjs "$B"/*."$kind".spatium-backup "$B/$kind.plain"
done
jq '{result, createdAt, drift: (.checksumDrift | length), migrations: (.source.migrations | length)}' "$B/report.plain"
```

`result` must be `passed`. `drift` is 7 for a backup from before C1 and 0 after it. A wrong key or a changed file gives `Authenticated decryption failed`
and no output. Without the key there is no way to read a backup.

Try the restore on your own computer before touching Supabase: steps 3 to 7 with `RESTORE_URL` pointing to an empty local PostgreSQL 17.
Supabase's API roles do not exist there, so create them first, only on the local server:

```sh
psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -c "CREATE ROLE anon NOLOGIN" -c "CREATE ROLE authenticated NOLOGIN" -c "CREATE ROLE service_role NOLOGIN"
```

## 3. Prepare the target

`RESTORE_URL` is the connection string of the database owner `postgres`, port **5432**, never 6543: the direct one if your network has IPv6, otherwise
the session pooler. Copy it from *Connect* in the Supabase dashboard. Check the project reference in it twice.

```sh
export PGSSLMODE=verify-full PGSSLROOTCERT=deploy/supabase/prod-ca-2021.crt   # not for a local test
psql "$RESTORE_URL" -Atc "SELECT current_database(), current_user, version()"
```

**New project:** PostgreSQL 17, same region. Do not enable `pg_cron` yet. Create the three group roles that the grants in the dump name:

```sh
psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -c "CREATE ROLE vie_publication_reader NOLOGIN" -c "CREATE ROLE vie_product_app NOLOGIN" -c "CREATE ROLE vie_engine NOLOGIN"
```

**Same project:** the roles exist. Stop the jobs, then remove the three schemas. **This deletes the current SPATIUM data for good**, so it needs its own
approval and the backup of step 1.

```sh
psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -c "SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname LIKE 'spatium-%'"
psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -1 -c "DROP SCHEMA vie, vie_app, vie_pub CASCADE"
```

## 4. Restore (*local*)

```sh
pg_restore --no-owner --exit-on-error --single-transaction --dbname="$RESTORE_URL" "$B/dump.plain"
```

All or nothing: any error leaves the target as it was. `schema "vie" already exists` means that step 3 was skipped. Do **not** add `--no-privileges`, which
Supabase's general guide suggests: the grants are part of SPATIUM's access control.

## 5. Recreate the Telegram intake function (*local*)

```sh
sed -n '/^CREATE OR REPLACE FUNCTION public.spatium_telegram_intake/,/^NOTIFY pgrst/p' db/migrations/014_spatium_free_tier.up.sql \
  | psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -1
```

## 6. Compare the data and the access (*local*)

Rows and content of every table against the backup's report:

```sh
psql "$RESTORE_URL" -qAt -c "SELECT format('SELECT %L, count(*), coalesce(sum((''x''||substr(md5(x::text),1,15))::bit(60)::bigint),0) || '':'' || coalesce(sum((''x''||substr(md5(x::text),16,15))::bit(60)::bigint),0) FROM ONLY %I.%I x;', schemaname||'.'||tablename, schemaname, tablename) FROM pg_tables WHERE schemaname IN ('vie','vie_app','vie_pub')" \
  | PGTZ=UTC psql "$RESTORE_URL" -qAtF' ' | LC_ALL=C sort > restored.txt
jq -r '.source.tables | to_entries[] | "\(.key) \(.value.rows) \(.value.fingerprint)"' "$B/report.plain" | LC_ALL=C sort > expected.txt
diff expected.txt restored.txt && echo identical
```

No API role may use a SPATIUM schema, and only `service_role` may call the intake function:

```sh
psql "$RESTORE_URL" -At -c "SELECT count(*) FROM pg_namespace n, unnest(ARRAY['anon','authenticated','service_role']) r WHERE n.nspname IN ('vie','vie_app','vie_pub') AND has_schema_privilege(r, n.oid, 'USAGE')" \
  -c "SELECT r, has_function_privilege(r, 'public.spatium_telegram_intake(text,jsonb)', 'EXECUTE') FROM unnest(ARRAY['anon','authenticated','service_role']) r"
```

Expected: `0`, then `f`, `f`, `t`.

## 7. Check the schema, the ledger and C1

**New project, first:** merge the pull request with its reference, then put its URL for `postgres` (session pooler, port 5432, no `sslmode`) into the secret
`SPATIUM_DATABASE_URL` of the GitHub environment `spatium-production`. Write down that you changed it. The tools refuse if only one of the two has changed.

Then dispatch *SPATIUM production database* → `c1-check`, then `plan` with `through` = the next stage. For the local try, run `scripts/release/c1.mjs check` and `scripts/release/stage-preflight.mjs before --through 044_fundamental_forecast_research` with `DATABASE_URL` set.

| Backup from | C1 state | What to do |
| --- | --- | --- |
| After C1 | `reconciled` | Nothing. The evidence is in the ledger and `vie.audit_events`. `supabase_migrations` is not needed. |
| Before C1, restored into the **same** project | `ready`, if Supabase's log still holds 019–025 | Run C1 again with its normal approval, after step 8.3 has made the backup it needs. |
| Before C1, restored into a **new** project | `unexpected` | The log that proves which SQL ran is gone. **Stop and ask the owner.** |

In the last case the tools refuse C1 and M1, as they should. The log could be rebuilt from the migration files, after which C1 and M1 work (tested locally).
That is weaker proof: it repeats the claim that C1 is meant to check. It is defensible only if the schema check reports no `schema differs`, `missing` or `unexpected`
object, and it is the owner's decision. Never edit the checksums in the ledger by hand.

The schema check ignores the brackets of nested `AND` and `OR` in `CHECK` constraints. PostgreSQL prints four of them differently after every restore. Any other difference is real: stop.

Do not mark migrations as applied with `supabase db push` or `supabase migration repair`. SPATIUM uses its own ledger.

Leave the schema at the level of the backup until the application runs again. Later stages follow their own runbook.

## 8. Login roles and scheduled jobs

Only after steps 6 and 7 are clean: the scanner starts as soon as its job exists.

The order matters. `roles` needs a full backup of the last 7 days, and the full backup refuses a database without any scheduled job. So one job comes first.

1. In the Supabase dashboard, enable the extensions `pg_net` and `pg_cron`. (Same project: they are still enabled.)
2. Schedule `spatium-liquidity-qualification`. It comes from migration 028 and **not** from `roles` (*local*). Without the scanner it finds nothing to do.

   ```sh
   sed -n '/^DO \$schedule\$/,/^\$schedule\$;/p' db/migrations/028_orderbook_response_time_and_retry.up.sql | psql "$RESTORE_URL" -v ON_ERROR_STOP=1
   ```

3. Take a new full backup of the restored database (*SPATIUM one-off full production backup*). Its run id is the `backup_run` for `roles`, and for C1 if that has to be repeated.
4. **New project:** create new passwords for `spatium_app` and `spatium_engine` and put them into the same GitHub environment
   (`SPATIUM_PRODUCT_DB_PASSWORD`, `SPATIUM_ENGINE_DB_PASSWORD`). Keep the backup key, or the old backups become unreadable.
5. Dispatch `roles-check`, read the plan, then `roles` ([production access](../release/PRODUCTION-ACCESS.md#3-the-roles-operation)).
   It creates the login roles and schedules the other five jobs. After a same-project restore the login roles still exist and keep working.
6. Compare with `cronJobs` in `config.plain`, and look at the first runs:

   ```sh
   psql "$RESTORE_URL" -c "SELECT jobname, schedule, active FROM cron.job ORDER BY 1"
   psql "$RESTORE_URL" -c "SELECT jobname, status, count(*) FROM cron.job_run_details JOIN cron.job USING (jobid) GROUP BY 1, 2 ORDER BY 1"
   ```

## 9. Connect the application (new project only)

1. Deploy the Edge Function: `supabase functions deploy telegram-webhook --project-ref <new ref>`. Its access to the database uses the new project's own service key.
2. Render: `SPATIUM_PRODUCT_DB_HOST`, `SPATIUM_PRODUCT_DB_USER` (`spatium_app.<new ref>`), `SPATIUM_PRODUCT_DB_PASSWORD`, `SPATIUM_ENGINE_DB_USER`, `SPATIUM_ENGINE_DB_PASSWORD`. Compare all variables with `render.yaml`.
3. GitHub variables `SPATIUM_PRODUCT_DB_HOST` and `SUPABASE_PROJECT_REF` (the admin workflow builds the webhook address from it).
4. Resume Render and read `/api/app/v1/health`.
5. Last, *SPATIUM admin* → `webhook-set`. From then on Telegram delivers to the new project. (The admin workflow is disabled today; enabling it is the owner's step.)

## 10. Accept or go back

Accept when steps 6 and 7 are clean, all six jobs have a successful run, health is good, and a test message reaches the bot. Then take a new full backup, and update
`release/production-ledger.json` if the level or the checksum drift changed.

Going back: until step 9.5 a new project changes nothing for users. Leave it unused. To return to the old one, revert the
pull request, put the old values back into the GitHub environment, the GitHub variables and Render, and only then resume Render. After a same-project restore there is no way back
except the backup from step 1.

Delete the decrypted files when you are done. They hold user data.

## Recovery limits

- Data loss: everything since the last manual full backup. There is no schedule, no managed backup and no point-in-time recovery on the Free plan.
- Duration: unknown. Nothing has been measured with production's data volume on Supabase.
- The artifact on GitHub expires after 30 days. Copy it to your own storage.
- GitHub's guards check that a backup run is recent and succeeded. They cannot check that you hold its key.
