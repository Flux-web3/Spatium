# SPATIUM — VIE PostgreSQL Schema & Persistence Contract

**Product:** SPATIUM is an independent crypto-only market-intelligence and signal product. VIE is its Volume Intelligence Engine. The only supported asset classes are crypto Spot and linear perpetual markets; FX, metals, commodities, equities and other non-crypto markets are out of scope. SPATIUM is separate from FortaFlow.


**Status:** Migrations 001–003 and the TypeScript repository layer are implemented and tested on PostgreSQL 17 (migration smoke + integration tests). No production database exists.

## Scope

This schema supports SPATIUM's independent, private crypto VIE only. No non-crypto instrument adapters, exchange orders, positions, account balances, withdrawals, trading keys or execution tables are included.

## Migrations

- Up: `001_initial`, `002_rpi_reporting`, `003_ingestion_runtime` (`db/migrations/*.up.sql`)
- Down: reverse order (lossy; disposable databases only)
- Application runner: `node apps/worker/dist/admin.js migrate` (advisory lock, one transaction per migration, SHA-256 checksums recorded and verified); the worker validates versions/checksums at startup and never migrates implicitly
- Smoke fixtures: `test/postgres/smoke.sql`, `test/postgres/smoke_003.sql`; runner `test/postgres/validate-migrations.sh`
- Integration tests: `test/integration/postgres.integration.mjs` via `test/postgres/run-integration.sh`
- Namespace: `vie`

The initial down migration drops the entire VIE schema. It is suitable for the disposable CI database only. Do not apply it to a data-bearing environment without a separately approved backup and rollback plan.

## Table model

| Table | Role |
|---|---|
| schema_migrations | Applied migration versions |
| instruments | Canonical asset pairs |
| provider_entitlements | Provider, venue, product, dataset, channel, purpose and territory rights records |
| venue_instrument_mappings | Versioned venue symbol, product, source quantity unit and contract multiplier |
| ingestion_checkpoints | Per-mapping stream position and recovery state |
| market_aggregates_1m | Provenance-, quality- and RPI-classification-aware one-minute market observations |
| baseline_snapshots | Seven-calendar-day arithmetic-mean snapshots with sample count and policy version |
| strategy_definitions | Stable strategy identity and lifecycle |
| strategy_versions | Immutable strategy rule/parameter versions |
| evidence_snapshots | Immutable evidence and source references |
| signals | Current informational signal projection |
| signal_events | Append-only signal lifecycle |
| notification_outbox | Durable Telegram/WhatsApp message intent and retry lease |
| notification_attempts | Append-only provider delivery outcomes |
| watchlists / watchlist_members | Private watchlists tied to exact venue mappings |
| owner_preferences | Private alert/settings JSON |
| audit_events | Append-only configuration and governance history |

## Important constraints

### Exact numeric representation

Financial and market quantities use PostgreSQL NUMERIC. No FLOAT, REAL or DOUBLE PRECISION fields are used for prices/quantities/turnover. The application must preserve decimal strings and use deterministic decimal arithmetic.

### Venue and contract semantics

Every mapping preserves venue, product and instrument identity. Source quantity is typed as base-asset units or contracts. A verified contracts mapping requires a positive contract-size conversion to base-asset units. No multiplier is inferred from a ticker symbol. For Bybit linear products, the source volume unit must be confirmed against current instrument metadata and the official kline base-volume/quote-turnover semantics before a mapping is marked verified.

### Rights gate

A provider entitlement marked approved must have a terms version, rights evidence URI and review timestamp. API reachability alone cannot create an approved entitlement.

### Market aggregate quality

A valid aggregate must be complete, fresh, sequence-gap-free and explicitly have 100% coverage. The database distinguishes measured zero from unavailable NULL. Aggregate rows are unique per mapping and one-minute window.

### RPI classification

Migration 002 adds:
- `rpi_classification_status`: `not_reported`, `partial` or `complete`.
- `rpi_quote_turnover`: source-classified RPI quote turnover.
- `non_rpi_quote_turnover`: source-classified non-RPI quote turnover.
- `rpi_unclassified_quote_turnover`: quote turnover whose RPI status was unavailable.

For `partial` and `complete` rows, all three values are required and their exact NUMERIC sum must equal total `quote_turnover`. A `complete` row must have zero unclassified turnover; a `partial` row must have positive unclassified turnover. `not_reported` requires all three amounts to remain NULL. Existing or candle-derived observations are not silently relabelled as zero RPI.

### Baselines

The schema fixes lookback to seven calendar days and statistic to arithmetic_mean. It requires minimum eligible sample count and alignment-policy version to be supplied. It does not select the unresolved sample minimum, intraday alignment, partial-window or seasonality policy.

A ready baseline needs sufficient samples and a non-null mean. Insufficient baselines must have a null mean. A numerical baseline of zero is permitted; downstream RVOL must guard division by zero.

### Immutable records

Triggers reject UPDATE/DELETE on strategy versions, signal events, notification attempts, baseline snapshots, evidence snapshots and audit events. Current projections such as signal state and outbox delivery state remain mutable with corresponding event/history rows.

### Notification outbox

Signal and notification intent should be inserted in the same transaction by the future service. Outbox idempotency key is unique; processing messages carry a lease token and expiry; attempts are appended to notification_attempts.

## CI validation

GitHub Actions launches a disposable PostgreSQL 17 container and:
1. Applies migration 001 and migration 002.
2. Inserts valid fixture records.
3. Tests rights-evidence and contract-size gates.
4. Tests duplicate aggregate protection and valid-coverage requirements.
5. Tests complete and partial RPI breakdown arithmetic and rejects inconsistent sums.
6. Tests insufficient-sample/ready baseline invariants and zero baseline support.
7. Tests signal/evidence/outbox relationships.
8. Tests append-only triggers.
9. Runs migration 002 down, then migration 001 down and checks that the schema is removed.

A successful smoke run proves the migrations and listed constraints work on the CI PostgreSQL version. It does not prove production deployment, backup/restore or application transaction handling.

## Migration 003: ingestion runtime

- `schema_migrations.checksum` (SHA-256 of the applied file).
- `instrument_metadata_snapshots`: append-only exchange metadata (candidate JSON with exact decimal strings, fingerprint, status, endpoint, fetch time).
- `venue_instrument_mappings`: `lifecycle_state` (8 states) consistent with legacy `mapping_status`; retained tick size, quantity step/min/max/max-market, minimum notional/order amount, base/quote precision, contract type, exchange status; quantity-unit evidence; entitlement link and review time; approval/activation/suspension records; metadata check time and drift flag. `source_quantity_unit` is NULL until verified. Constraints require the evidence for each state; a trigger requires an approved, current, matching entitlement for `rights_reviewed`/`approved`/`active`. Legacy rows are demoted to `discovered` (never assumed approved).
- `ingestion_checkpoints`: `last_finalized_window_end` (minute-aligned) and `commit_count`.
- `market_aggregates_1m`: `coverage_state` (`complete` ⇔ `valid`), `covered_duration_ms`, first/last source event IDs and min event time, adapter version list, block-trade classification (same sum rules as RPI), late-event count. `unavailable` rows must have NULL trade count, prices and volumes; `trade_count` may be NULL only when unavailable; taker buy + sell must equal total quote turnover. A trigger rejects trade-derived aggregates for mappings never approved or with a different mapping version.
- `ingestion_gaps`: append-only recovered/unrecoverable gap records (idempotent unique key).

## Still outstanding

- Outbox claim/send/retry worker (no notifications are sent).
- Baseline snapshot calculator (policy open: issue #1).
- Retention policy for aggregates, gaps and audit history.
- Backup/restore automation and a recorded restore test.
- Production database provisioning and private network/security verification.

See [VIE-002](https://github.com/Flux-web3/VIE-MAVI/issues/2).
