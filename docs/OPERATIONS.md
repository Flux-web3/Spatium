# VIE worker operations runbook

**Status:** Prepared, not deployed. No cloud resources have been created and no charges incurred. The selected direction is a Render Background Worker with managed PostgreSQL, subject to cost, region and data-source qualification.

## Safety defaults

- `VIE_MODE` defaults to `safe`: no exchange connection, no database write. The Docker image also sets `VIE_MODE=safe`.
- `VIE_MODE=ingest` additionally requires `DATABASE_URL`, an explicit `VIE_DATABASE_SSL_MODE`, a valid schema, the ingestion lease, and at least one mapping that the operator has individually moved to `active`.
- No exchange API keys exist or are accepted. All endpoints are public GET or public WebSocket. Non-official hosts are rejected unless `VIE_ALLOW_NON_OFFICIAL_ENDPOINTS=true`, which is refused in production ingestion.

## Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `VIE_MODE` | no | `safe` | `safe` or `ingest` |
| `DATABASE_URL` | ingest/admin | — | PostgreSQL URL (**secret**; inject at runtime) |
| `VIE_DATABASE_SSL_MODE` | with `DATABASE_URL` | — (must be explicit) | `verify-full` (recommended), `require` (encrypts without verifying the certificate), `disable` (local only) |
| `VIE_DATABASE_SSL_ROOT_CERT_PATH` | no | — | CA bundle for `verify-full` |
| `VIE_DB_MAX_CONNECTIONS` | no | 5 | Pool size (the lease uses one) |
| `VIE_LOG_LEVEL` | no | `info` | `debug`/`info`/`warn`/`error` |
| `VIE_HEALTH_PORT` / `VIE_HEALTH_HOST` | no | disabled / `127.0.0.1` | Read-only health endpoint |
| `VIE_HEALTH_LOG_INTERVAL_MS` | no | 60000 | Health snapshot log cadence |
| `VIE_FEED_STALE_AFTER_MS` | no | 60000 | No trade for this long → `feed_stale` |
| `VIE_METADATA_REFRESH_INTERVAL_MS` | no | 900000 | Metadata re-confirmation cadence |
| `VIE_METADATA_CACHE_TTL_MS` | no | 300000 | Metadata cache lifetime |
| `VIE_METADATA_MAX_AGE_FOR_ACTIVATION_MS` | no | 86400000 | Metadata must be this fresh to activate |
| `VIE_FINALIZE_GRACE_MS` | no | 15000 | Wait before labelling an uncovered window |
| `VIE_RECOVERY_WAIT_MS` | no | 120000 | Wait while a recovery is pending |
| `VIE_MAX_RECOVERY_AGE_MS` | no | 1800000 | Older checkpoints are recorded as unrecoverable downtime (max 47 h; Binance USDⓈ-M REST serves 48 h) |
| `VIE_PERSISTENCE_QUEUE_CAPACITY` | no | 5000 | Bounded commit queue |
| `VIE_DB_OUTAGE_FATAL_AFTER_MS` | no | 600000 | Exit for supervisor restart after this outage |
| `VIE_OPERATOR` | no | `owner` | Actor recorded in audit events |
| `VIE_ENVIRONMENT` | no | — | Set `production` in production |
| `VIE_*_REST_URL`, `VIE_*_WS_URL` | no | official endpoints | Overrides (validated) |
| `VIE_MIGRATIONS_DIR` | no | `db/migrations` | Migration location |
| `VIE_LIVE_VERIFICATION` | verify-live only | — | Must be `1` to run the live check |

## Database provisioning (when approved)

1. Provision managed PostgreSQL 17 in the same region as the worker. Enable automated daily backups and point-in-time recovery if the plan offers it.
2. Create a dedicated application role (no superuser). Grant `CREATE` on the database for the first migration, or pre-create schema `vie` owned by the role. `gen_random_uuid()` is built into PostgreSQL 13+.
3. Store `DATABASE_URL` as a secret environment variable, never in the repository.
4. Run migrations explicitly, for example as Render's pre-deploy command: `node apps/worker/dist/admin.js migrate`. The worker **never** migrates implicitly. At startup it validates that the applied migrations exactly match the build (versions and SHA-256 checksums) and refuses to ingest otherwise.
5. Verify: `node apps/worker/dist/admin.js schema-status` returns `{"status":"ok"}`.

Down migrations are lossy and intended for disposable databases only.

## Backup and restoration requirements

- **What matters:** `vie.venue_instrument_mappings`, `provider_entitlements`, `instrument_metadata_snapshots` and `audit_events` (governance evidence); `market_aggregates_1m`, `ingestion_gaps` and `ingestion_checkpoints` (market history and its coverage). Losing aggregates loses history that public REST can only partially rebuild: Binance USDⓈ-M aggTrades covers 48 h, and Bybit recent-trade only the latest trades.
- **Minimum:** daily automated backups retained ≥ 7 days; point-in-time recovery where available.
- **Restore procedure:** stop the worker (or scale to 0). Restore into a new database and run `schema-status`. Point `DATABASE_URL` at it and start the worker. Windows after the restored checkpoint are re-derived where the source allows (Binance within `VIE_MAX_RECOVERY_AGE_MS`); the rest are recorded as unrecoverable downtime gaps, never as zero activity.
- **Restore test:** perform and record one test restore before declaring the system operational.

## Enabling ingestion for one instrument

All commands are `node apps/worker/dist/admin.js <command>` (or `npm run admin -- <command>`). Each step is transactional and audited.

1. `discover --venue binance --product spot --symbol BTCUSDT --mapping-version binance-spot-btcusdt-v1`. This fetches live public metadata and records a snapshot. It moves to `metadata_validated` only if the instrument is trading.
2. Collect quantity-unit evidence:
   - Binance Spot: official documentation (base-asset quantity) is accepted by the gate.
   - Binance USDⓈ-M, Bybit Spot, Bybit linear: run `VIE_LIVE_VERIFICATION=1 npm run verify:live -- --venue … --product … --symbol … --duration-seconds 600 --out report.json`. Review the trade-vs-kline reconciliation and store the report somewhere durable.
3. `verify-unit --mapping-id <id> --unit base_asset --evidence-kind trade_kline_reconciliation --evidence-uri <where the report is stored>`. Contract units require `--contract-size`; it is never inferred from the symbol.
4. Review the provider's data terms for the intended private research purpose and territory, then `record-entitlement --venue … --product … --terms-version … --status approved --territory <CC> --evidence-uri <rights record>`. API reachability is not evidence of rights.
5. `review-rights --mapping-id <id> --entitlement-id <id>`. The database rejects entitlements that are not approved, are expired, or are for another venue or product.
6. `approve --mapping-id <id>`
7. `refresh-metadata --mapping-id <id>`, if the last metadata check is older than 24 h.
8. `activate --mapping-id <id>`, then restart the worker with `VIE_MODE=ingest`. Activation takes effect at worker start.

## Disabling ingestion

- One instrument: `deactivate --mapping-id <id>`, then restart the worker.
- Emergency: `suspend --mapping-id <id> --reason "<text>"`. This is terminal for that mapping version; re-enabling requires a new version through discovery.
- Everything: set `VIE_MODE=safe`, or stop or scale the worker to 0. The worker drains queued commits on SIGTERM (up to 10 s).
- Automatic: the metadata refresh suspends a mapping when its contract changes, it stops trading or it is delisted. Its remaining windows are labelled `unverified_mapping`.

## Monitoring

- `health_snapshot` log lines (default every 60 s) and the optional `/status` endpoint.
- Alert on: `status=failing`, `database_unavailable`, `feed_unrecoverable`, `feed_stale` sustained, `persistence_backlog_high`, a rising `unrecoverableGaps` count, `metadata_*` problems, and the `fatal_condition` log event.

## Opt-in live verification (non-production)

`VIE_LIVE_VERIFICATION=1 npm run verify:live -- --venue binance --product spot --symbol BTCUSDT --duration-seconds 180 [--out file.json]`

The command connects to the real public endpoints and runs the production pipeline with an in-memory sink. It performs **no database writes**, then compares fully covered windows with the exchange's own 1m klines. The output is evidence for owner review and does not approve or enable anything.

## Render notes (not executed)

- Service type: Background Worker. Docker image from this repository. Start command: default `CMD`.
- Pre-deploy command: `node apps/worker/dist/admin.js migrate`.
- Overlapping deploys are safe: the second instance waits on the ingestion lease.
- Region must be chosen after confirming that Binance and Bybit public endpoints are reachable and permitted from it. The exchanges block some jurisdictions (HTTP 403/451); the worker reports these as `unrecoverable`.
