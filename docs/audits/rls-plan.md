# Row level security plan

Scope: plan only. No RLS was enabled anywhere, and none should be enabled in bulk.

## Current state (spatium-prod, 13 Dec 2026)

| Schema | Tables | RLS on | Selectable by `anon` or `authenticated` | Schema USAGE for `anon` / `authenticated` / `service_role` |
| --- | --- | --- | --- | --- |
| `vie` | 84 | 0 | 0 | none / none / none |
| `vie_app` | 26 | 0 | 0 | none / none / none |
| `vie_pub` | 4 | 0 | 0 | none / none / none |
| `public` | 0 | 0 | 0 | default |

**verified (prod read)**

The Supabase Data API (PostgREST) reaches the database as `anon`, `authenticated` or `service_role`. None of
them can even see these schemas, so RLS being off is not reachable from the API today. The only object the API
can call is `public.spatium_telegram_intake`, executable by `service_role` alone (see the webhook audit). This
is why the security advisor reports no `rls_disabled_in_public` finding. **verified (prod read)**

The application connects directly to Postgres as `spatium_app` (member of `vie_product_app`) and the engine as
`spatium_engine` (member of `vie_engine`). Neither has `BYPASSRLS`. **verified (prod read)**

## Why not to enable RLS across the board

The tables are owned by the migration role. Postgres does not apply RLS to a table's owner unless the table
uses `FORCE ROW LEVEL SECURITY`, but it does apply it to every other role. If RLS were switched on without
policies, `spatium_app` and `spatium_engine` would read and write zero rows and the bot, Mini App and scanner
would stop. **inferred (Postgres semantics; not tested against these roles)**

The real access boundary today is schema and table privileges plus the product service's own ownership checks
(every user-scoped query in `packages/product` filters by the signed-in user). That boundary is what tests such
as the watchlist cross-user isolation tests exercise. **verified (code read)**

## Plan

| Step | What | When |
| --- | --- | --- |
| R1 | Keep the schemas unexposed: add a migration smoke or CI check that fails if `anon` or `authenticated` ever gains USAGE on `vie`, `vie_app` or `vie_pub`, or EXECUTE on anything in `public` other than nothing. | Next migration that touches grants. **proposed** |
| R2 | Keep `search_path` pinned on every function (migration 041 on this branch, rename to 044 at merge). | With this PR. **authored and tested locally** |
| R3 | If a table is ever exposed through the Data API, enable RLS on that table only, in the same migration, with explicit policies for the API role **and** for `vie_product_app` / `vie_engine`, and an integration test that runs as `spatium_app`, not as the owner. | Only if the API exposure is chosen. **owner decision required** |
| R4 | For defence in depth on the most sensitive user tables (`vie_app.users`, `sessions`, `watchlists`, `notification_preferences`, `bot_messages`), a later option is RLS keyed on a per-request `app.user_id` setting. This needs the product service to set it per transaction and is a real engineering change, not a switch. | Optional, after R1. **proposed** |
| R5 | The advisor's other warning, `pg_net` installed in `public`, is a Supabase platform extension used by the wake and scanner functions through `net.*`. Moving it needs care with the cron jobs; leave it unless Supabase changes guidance. | Low priority. **inferred** |
