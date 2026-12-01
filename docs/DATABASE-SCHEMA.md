# SPATIUM — VIE PostgreSQL Schema & Persistence Contract

**Product:** SPATIUM is an independent crypto-only market-intelligence and signal product. VIE is its Volume Intelligence Engine. The only supported asset classes are crypto Spot and linear perpetual markets; FX, metals, commodities, equities and other non-crypto markets are out of scope. SPATIUM is separate from FortaFlow.


**Status:** Initial migration and RPI extension migration are under CI verification. Application repository layer and production database are not implemented.

## Scope

This schema supports SPATIUM's independent, private crypto VIE only. No non-crypto instrument adapters, exchange orders, positions, account balances, withdrawals, trading keys or execution tables are included.

## Migrations

- Up: `db/migrations/001_initial.up.sql`, then `db/migrations/002_rpi_reporting.up.sql`
- Down: reverse order, `002_rpi_reporting.down.sql`, then `001_initial.down.sql`
- Smoke fixtures: `test/postgres/smoke.sql`
- Runner: `test/postgres/validate-migrations.sh`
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

## Still outstanding

- TypeScript PostgreSQL client and repository interfaces.
- Application migration runner and startup checks.
- Repository integration tests, including transaction rollback.
- Outbox claim/send/retry worker.
- Ingestion checkpoint persistence and aggregate upsert path.
- Backup/restore automation, retention and storage sizing.
- Production database provisioning and private network/security verification.

See [VIE-002](https://github.com/Flux-web3/VIE-MAVI/issues/2) for the remaining implementation and acceptance work.
