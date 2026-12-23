# Product startup schema gate

Status: **implemented and tested** (local PostgreSQL 17 and PR CI). In production it takes effect only once this
release is deployed; production still runs `8801c02`, which has no gate.

## Why it exists

Render runs the product entrypoint (`render.yaml` → `dockerCommand: node apps/product/dist/main.js`). Before this
build, that entrypoint did not check the schema version at all. Only the worker (`apps/worker/src/main.ts`) refused
pending or drifted schemas, and Render does not run the worker. Ordering migrations before code was therefore
only procedural: deploying PR #80 before migrations 040–051 would have served traffic against a schema the code
does not match.

## Required schema and how it was derived

**Rule: the database ledger must equal the migrations shipped in the image**, which for this release means
`001`…`051_product_schema_status`:
- every file is applied;
- every recorded checksum equals the SHA-256 of its file;
- no unknown version is recorded, with one exception. A version **newer than the image's latest** is tolerated
  when its own migration SQL declared it `previous_release_compatible` in `vie.schema_migration_compatibility`.
  From 052 on, only expand migrations classified compatible may do so (`docs/release/MIGRATION-POLICY.md`,
  enforced by `scripts/release/compat.mjs`). An undeclared, older or forked version is still refused (SG14,
  SG15).

This is the worker's rule, implemented once in `packages/persistence` (`evaluateLedger`) and used unchanged by the
product, the worker, the backup and the admin schema status. The worker reads
`vie.schema_migrations`; the product reads the view `vie_app.v_schema_migrations`. Integration test SG4 shows
that both reads give identical verdicts.

How the product's dependencies on 040–051 were established. The `vie_app`/`vie_pub` objects these migrations
create were cross-referenced with the product code (`apps/product/src`, `packages/product/src`):

| Migration | Object | Product use | Without it |
|---|---|---|---|
| 042 | `v_fi_events`, `v_fi_event_assets`, `v_fi_source_coverage` | fundamentals reads (`packages/product/src/data.ts`) | tolerated: 42P01 → "not provisioned" |
| 043, 048 | `v_fi_surge_explanations` (043 defines `market_audience`; 048 appends `price_change_pct`, `market_concurrency`) | surge explanation reads | tolerated: 043 missing → "not provisioned"; 048's columns are read via `to_jsonb(e) -> …` (null when absent) |
| 049 | `v_public_volume_surges` | public surge feed (Mini App dashboard, `/surges`) | **hard failure** (no fallback) |
| 051 | `v_schema_migrations` | the gate itself | gate refuses: `ledger_view_missing` |
| 040, 041, 044–047, 050 | `vie` objects (engine, research, storage) | not read by the product role | — |

The code strictly requires only 049 and 051. The gate nevertheless requires an **exact** match with the image,
for three reasons:
- partial compatibility would have to be maintained by hand, and would silently go stale with each migration;
- 045 changes data behaviour (owner-gated deletions), which a column check cannot capture;
- it is the same rule the worker already enforces.

**Why migration 051 is needed.** The product login is a member of `vie_product_app`, which has no USAGE on schema
`vie` (migration 013). So it cannot read `vie.schema_migrations`.
- 051 adds a SELECT-only view exposing `version`, `checksum` and `previous_release_compatible`. All three are
  public facts about this repository's migrations: file names, hashes and declarations. `applied_at` is not
  exposed, and the product role has no direct privilege on the declaration table (`smoke_051.sql`).
- The view follows the owner-privileged `vie_app` view pattern already used by 017, 020, 043 and 049.
- It adds no SECURITY DEFINER function and gives no USAGE on `vie`. `smoke_051.sql` asserts both.

## Startup and readiness sequence

1. `main.ts`, staging and production only: the existing role preflight (`verifyRuntimeRole`). It exits 3 on a
   superuser, on a role that can use `vie`, or on a role that is not a `vie_product_app` member. If the database
   is unreachable at this point, it exits 1 and Render restarts the process.
2. `startRuntime` opens the HTTP port immediately (Render needs it) and starts the gate. The gate state is
   `checking`.
3. While the gate is not `ready`:
   - the Render health check (`/api/app/v1/health`) returns **503** with `{"status":"not_ready","gate":…,"reason":…}`;
   - every other route returns **503** `service_unavailable` with `Retry-After: 15`. This covers the API, the Mini
     App static bundle, `/admin` and `/telegram/webhook`;
   - `/livez` returns 200, for process liveness only. Render does not use it.
4. Background loops do not start, and the singleton lock is not taken, until the gate is first ready. Each loop
   tick is also skipped while the gate is closed. The strategy engine stays governed only by
   `SPATIUM_STRATEGY_ENGINE_ENABLED` (default false; S05 is not executed). The gate changes nothing there.
5. The gate validates:
   - every **15 s** while not ready;
   - every **60 s** while ready.

   - Each validation has a **10 s** client time limit. It also has a database-side `statement_timeout` and
     `lock_timeout` of 80% of that (minimum 100 ms), set inside its own transaction. A validation stuck behind a
     lock is therefore cancelled by PostgreSQL and releases its connection (SG16).
   - Validations are **single-flight**: a re-check never starts while one is outstanding, so a slow database
     cannot pile up connections from the pool (SG16, unit test).
   - **While ready**, up to **2 consecutive availability failures** (`database_unreachable`,
     `validation_timeout`) are tolerated. They are logged as `schema_gate_recheck_failed`, and traffic is kept,
     so a brief outage or failover does not take the product down. The third consecutive failure closes the gate
     (SG13).
   - Any **schema, permission or query** failure closes the gate immediately.
   - The first validation after start is always fail-closed: no tolerance applies before the first ready.
6. The gate **never runs migrations**. Test SG9 shows this, and a static check rejects `applyMigrations` or
   `migrationsThrough` in the product startup files.

Render behaviour that follows:
- **A deploy against an incompatible schema never becomes healthy.** Render fails that deploy, and the previous
  instance, if any, keeps serving.
- **A running instance whose health check keeps failing** (outage or schema change) is restarted by Render. It
  stays not-ready until the cause is fixed.

## Failure reasons and operator diagnostics

Log events: `schema_gate_refused`, which logs only when the state or reason changes; `schema_gate_ready`; and `schema_gate_recheck_failed` (a tolerated availability failure while ready: `reason`, `sqlstate`, `consecutive`, `tolerated`).
- Fields: `reason`, `problems` (allow-listed codes), `attempts`, `retryMs`, `sqlstate` (a 5-character code, when
  there is one) and `action`.
- Never logged: driver or PostgreSQL error text, connection strings, hostnames, credentials or SQL parameters.
- Unrecognised ledger values are logged as `<withheld>`.

| reason | Meaning | Operator action |
|---|---|---|
| `schema_incompatible` | Ledger ≠ image (`pending_migration:…`, `unknown_applied_migration:…`, `checksum_mismatch:…`, `checksum_not_recorded:…`) | Apply the approved migrations, or reconcile drift (C1 for 019–025). Never deploy ahead of migrations. |
| `ledger_view_missing` | 051 not applied | Apply migrations through 051 |
| `ledger_permission_denied` | Runtime role cannot read the view (42501) | Re-run 051's grant to `vie_product_app` |
| `database_unreachable` | Connection, auth, shutdown or resource errors (08xxx, 28xxx, 53xxx, 57P01–03, ECONN*) | Check database availability and connection settings |
| `validation_timeout` | The ledger query exceeded its limit (57014 statement timeout, 55P03 lock timeout, or the 10 s client limit) | Check locks and load |
| `validation_query_failed` | Any other SQLSTATE | Read the database log for the ledger query |
| `migration_files_unreadable` | Image lacks `db/migrations` | Rebuild the image |

## Recovery after a failed check

No restart is needed. Fix the cause; the gate re-checks every 15 s and opens on its own (tests SG8 and unit tests).
To confirm:
- `GET /api/app/v1/health` returns `200 {"status":"ok",…}`;
- the log shows `schema_gate_ready`, then `singleton_acquired`.

## Migration-before-deployment sequence (this release)

Render auto-deploy stays on, so merging this release is deploying it. The full order is in
[AUTO-DEPLOY-RELEASE.md](AUTO-DEPLOY-RELEASE.md). For the gate it means:

1. The bridge release (no gate) carries 040–051 to `main`.
2. A0′ passes, C1 reconciles 019–025, and the three migrate stages apply 040–**051**.
3. The level is recorded in `release/production-ledger.json`; the deploy guard then passes.
4. PR #80 merges and auto-deploys. The gate finds 051 and opens.

If the release were deployed without this, the gate keeps the health path at 503. Render cancels the deploy after 15
minutes and keeps the running instance. If the service has no running instance, that is an outage; the deploy guard
exists to stop the merge before that.

**Consequence for future migrations.**
- A running instance keeps serving when the ledger gains a newer version that is declared
  previous-release-compatible: expand migrations from 052 on (SG14).
- An undeclared version (contract or operational) closes the gate until the matching code is deployed. Ship such
  migrations through a bridge release whose gate accepts them, before the release that needs them.
- The release plan validator (`scripts/release/compat.mjs`) reports either case.

## Evidence

- `test/integration/product-schema-gate.integration.mjs`: 16 tests on real PostgreSQL 17 with the real product
  login role.
  - SG1: correct schema → ready, traffic served, loops start after readiness, no strategy engine.
  - SG2: missing migration (DB at 050; deleted ledger row).
  - SG3: pending migration in the image.
  - SG4: checksum drift, with worker and product verdicts identical.
  - SG5: connection failure.
  - SG6: query failure (42501 revoked grant; 22012 failing view).
  - SG7: timeout (ledger locked).
  - SG8: no traffic and no loops when incompatible; recovery without restart; closes again on later drift.
  - SG9: never migrates.
  - SG10: hostile ledger values withheld; no credentials or error text.
  - SG11: runtime against an unreachable database.
  - SG12: latest migration pinned.
  - SG13: connection loss after readiness (connections refused and backends terminated): two failures tolerated,
    the third closes the gate (503, `/livez` 200), and it reopens after recovery.
  - SG14: a migration applied while the release runs. Declared previous-release compatible: keeps serving.
    Undeclared: closes with `unknown_applied_migration`, and the worker gives the identical verdict.
  - SG15: a declared version at or below the image's latest (a forked history) is still refused.
  - SG16: a locked ledger never starves the pool: at most one waiting validation, cancelled by the database;
    traffic stays up; nothing is left waiting after stop.
- **Negative controls:**
  - With the server's readiness wiring removed, SG8, SG9 and SG11 fail.
  - With single-flight and the database-side timeout removed, SG16 fails (22 Dec 2026).
- `test/product/schema-gate.test.mjs`: 7 unit tests (code-only classification, problem allow-list, timeout,
  state machine, abort, transient tolerance while ready, single-flight).
- `test/postgres/smoke_051.sql` / `smoke_051_down.sql`: wired into `validate-migrations.sh` (up, down, re-apply).
- **Unchanged when the schema is valid:** Mini App and fundamentals E2E, and the existing product integration
  suite, including PI30, which starts the real runtime.
