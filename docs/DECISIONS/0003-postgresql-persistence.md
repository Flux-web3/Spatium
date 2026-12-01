# ADR-0003: SPATIUM PostgreSQL persistence and one-minute aggregate storage

**Product:** SPATIUM is an independent crypto-only market-intelligence and signal product. VIE is its Volume Intelligence Engine. The only supported asset classes are crypto Spot and linear perpetual markets; FX, metals, commodities, equities and other non-crypto markets are out of scope. SPATIUM is separate from FortaFlow.

**Status:** Accepted for initial VIE schema  
**Date:** 2026-12-01

## Context

VIE needs durable state for instrument mappings, provider rights, market observations, baseline snapshots, strategy versions, signal lifecycle, evidence and reliable notification delivery. The initial system is single-owner and processes a small instrument universe. Storing every raw trade in PostgreSQL from the start would unnecessarily increase write volume and retention cost.

## Decision

- Use PostgreSQL as the initial durable system of record.
- Keep all application tables within the `vie` schema.
- Store one-minute trade-derived aggregates as the initial persisted market-data granularity.
- Preserve source/provenance and explicitly distinguish live trade-derived aggregates from exchange kline/historical bar provenance.
- Use NUMERIC for market/financial values; unknown values remain NULL, measured zero remains 0.
- Keep source mapping, rights entitlement, baseline policy, strategy version, signal evidence and lifecycle as explicit records.
- Use an append-only signal event/evidence/audit/attempt history.
- Use a PostgreSQL transactional notification outbox with idempotency and bounded delivery leases.
- Do not add Redis/Kafka/ClickHouse or raw tick/L2 archives until a measured requirement and data-rights/retention decision exists.

## Consequences

- VIE can restart and recover from durable checkpoints and notification intent when the repository/worker layer is implemented.
- The initial database stores compact one-minute aggregates, not full tick or order-book replay. Bar/aggregate backtests must not claim to validate tick/L2 execution.
- Baseline and signal services must respect the explicit data quality, rights and version metadata.
- Minimum-sample and alignment policy remain open and must be approved before baseline calculations qualify signals.
- Application repository code, migrations at service startup, backup/restore and production deployment are still outstanding.
- A future need for tick/L2 research requires a separately rights-reviewed storage and retention design.
