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
- no unknown version is recorded;
- every recorded checksum equals the SHA-256 of its file.

This is the worker's rule, implemented once in `packages/persistence` (`evaluateLedger`). The worker reads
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
- 045 changes data behaviour (deletions), which a column check cannot capture;
- it is the same rule the worker already enforces.

**Why migration 051 is needed.** The product login is a member of `vie_product_app`, which has no USAGE on schema
`vie` (migration 013). So it cannot read `vie.schema_migrations`.
- 051 adds a SELECT-only view exposing `version` and `checksum`. Both are public: they are file names and hashes
  of this public repository. `applied_at` is not exposed.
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

   Each validation has a **10 s** time limit. A failed re-check while ready closes the gate again.
6. The gate **never runs migrations**. Test SG9 shows this, and a static check rejects `applyMigrations` or
   `migrationsThrough` in the product startup files.

Render behaviour that follows:
- **A deploy against an incompatible schema never becomes healthy.** Render fails that deploy, and the previous
  instance, if any, keeps serving.
- **A running instance whose health check keeps failing** (outage or schema change) is restarted by Render. It
  stays not-ready until the cause is fixed.

## Failure reasons and operator diagnostics

Log events: `schema_gate_refused`, which logs only when the state or reason changes, and `schema_gate_ready`.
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
| `validation_timeout` | The ledger query exceeded 10 s (or 57014) | Check locks and load |
| `validation_query_failed` | Any other SQLSTATE | Read the database log for the ledger query |
| `migration_files_unreadable` | Image lacks `db/migrations` | Rebuild the image |

## Recovery after a failed check

No restart is needed. Fix the cause; the gate re-checks every 15 s and opens on its own (tests SG8 and unit tests).
To confirm:
- `GET /api/app/v1/health` returns `200 {"status":"ok",…}`;
- the log shows `schema_gate_ready`, then `singleton_acquired`.

## Migration-before-deployment sequence (this release)

1. Merge PR #83 and confirm auto-deploy is **Off** in the Render dashboard (owner).
2. A0 backup passes.
3. C1 reconciles the 019–025 checksums. Until it does, any instance of this release refuses readiness with
   `checksum_mismatch:019…025`.
4. M1, M2 and M3 apply 040–**051** with `--lock-timeout-ms 5000`. M3 is now `--to 051_product_schema_status`.
5. Verify: `admin.js schema-status` reports `ok` with no `pending`.
6. D5: merge PR #80 and deploy manually. The new instance becomes healthy only if steps 3–5 are complete.
   Otherwise Render fails the deploy, and the old instance, if running, keeps serving.

**Consequence for future migrations.** A running instance closes its gate when the ledger gains a version the
image does not know. Applying a migration therefore takes the product to not-ready until the matching code is
deployed. Apply migrations immediately before the manual deploy.

## Evidence

- `test/integration/product-schema-gate.integration.mjs`: 12 tests on real PostgreSQL 17 with the real product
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
- **Negative control:** with the server's readiness wiring removed, SG8, SG9 and SG11 fail.
- `test/product/schema-gate.test.mjs`: 5 unit tests (code-only classification, problem allow-list, timeout,
  state machine, abort).
- `test/postgres/smoke_051.sql` / `smoke_051_down.sql`: wired into `validate-migrations.sh` (up, down, re-apply).
- **Unchanged when the schema is valid:** Mini App and fundamentals E2E, and the existing product integration
  suite, including PI30, which starts the real runtime.
