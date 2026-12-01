# VIE PostgreSQL Schema & Persistence Contract

**Status:** Initial migration and migration smoke test passed in CI. Application repository layer and production database are not implemented.

## Scope

This schema supports independent, private VIE only. MAVI remains deferred. No exchange orders, positions, account balances, withdrawals, trading keys or execution tables are included.

## Migration

- Up: `db/migrations/001_initial.up.sql`
- Down: `db/migrations/001_initial.down.sql`
- Smoke fixtures: `test/postgres/smoke.sql`
- Runner: `test/postgres/validate-migrations.sh`
- Namespace: `vie`
- Migration version: `001_initial`

The down migration drops the entire VIE schema. It is suitable for the disposable CI database only. Do not apply it to a data-bearing environment without a separately approved backup and rollback plan.

## Table model

| Table | Role |
|---|---|
| schema_migrations | Applied migration versions |
| instruments | Canonical asset pairs |
| provider_entitlements | Provider, venue, product, dataset, channel, purpose and territory rights records |
| venue_instrument_mappings | Versioned venue symbol, product, source quantity unit and contract multiplier |
| ingestion_checkpoints | Per-mapping stream position and recovery state |
| market_aggregates_1m | Provenance- and quality-aware one-minute market observations |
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

Every mapping preserves venue, product and instrument identity. Source quantity is typed as base-asset units or contracts. A verified contracts mapping requires a positive contract-size conversion to base-asset units. No multiplier is inferred from a ticker symbol.

### Rights gate

A provider entitlement marked approved must have a terms version, rights evidence URI and review timestamp. API reachability alone cannot create an approved entitlement.

### Market aggregate quality

A valid aggregate must be complete, fresh, sequence-gap-free and explicitly have 100% coverage. The database distinguishes measured zero from unavailable NULL. Aggregate rows are unique per mapping and one-minute window.

### Baselines

The schema fixes lookback to seven calendar days and statistic to arithmetic_mean. It requires minimum eligible sample count and alignment-policy version to be supplied. It does not select the unresolved sample minimum, intraday alignment, partial-window or seasonality policy.

A ready baseline needs sufficient samples and a non-null mean. Insufficient baselines must have a null mean. A numerical baseline of zero is permitted; downstream RVOL must guard division by zero.

### Immutable records

Triggers reject UPDATE/DELETE on strategy versions, signal events, notification attempts, baseline snapshots, evidence snapshots and audit events. Current projections such as signal state and outbox delivery state remain mutable with corresponding event/history rows.

### Notification outbox

Signal and notification intent should be inserted in the same transaction by the future service. Outbox idempotency key is unique; processing messages carry a lease token and expiry; attempts are appended to notification_attempts.

## CI validation

GitHub Actions launches a disposable PostgreSQL 17 container and:
1. Applies the up migration.
2. Inserts valid fixture records.
3. Tests rights-evidence and contract-size gates.
4. Tests duplicate aggregate protection and valid-coverage requirements.
5. Tests insufficient-sample/ready baseline invariants and zero baseline support.
6. Tests signal/evidence/outbox relationships.
7. Tests append-only triggers.
8. Runs the down migration and checks that the schema is removed.

The passing test proves the migration and listed constraints work on the CI PostgreSQL version. It does not prove production deployment, backup/restore or application transaction handling.

## Still outstanding

- TypeScript PostgreSQL client and repository interfaces.
- Application migration runner and startup checks.
- Repository integration tests, including transaction rollback.
- Outbox claim/send/retry worker.
- Ingestion checkpoint persistence and aggregate upsert path.
- Backup/restore automation, retention and storage sizing.
- Production database provisioning and private network/security verification.

See [VIE-002](https://github.com/Flux-web3/VIE-MAVI/issues/2) for the remaining implementation and acceptance work.
