# SPATIUM implementation status

**Product:** SPATIUM is an independent crypto-only market-intelligence and signal product. VIE is its Volume Intelligence Engine. The only supported asset classes are crypto Spot and linear perpetual markets; FX, metals, commodities, equities and other non-crypto markets are out of scope. SPATIUM is separate from FortaFlow.


**Snapshot:** 1 December 2026  
**Repository:** [Flux-web3/VIE-MAVI](https://github.com/Flux-web3/VIE-MAVI)  
**Latest fully verified code commit:** `873e12c2be07c62bea5926d21bbba3c70a1fb951`

## Completed foundation

- Private repository, main branch, README and engineering conventions.
- npm workspaces for worker, domain and exchange-adapters packages.
- Node.js 26.13.1 and TypeScript 7.0.2 strict configuration.
- Exact decimal-string validation, BigInt multiplication and exact non-negative subtraction.
- Typed venue/product/instrument identity with explicit source quantity unit and optional verified contract-size conversion.
- Fail-closed data-quality eligibility contract.
- Seven-calendar-day baseline policy contract; minimum sample/alignment/partial-window choices remain open.
- Binance aggregate-trade parser, including buyer-is-maker semantics, USDⓈ-M `q`/`nq` RPI breakdown and UM/CM symbol-type guard.
- Bybit V5 public-trade parser, including taker side, optional RPI and block-trade flags, trade IDs and sequence metadata.
- Exchange trade-normalisation documentation.
- PostgreSQL migration 001 plus migration 002 for RPI volume classification, each with down migrations.
- PostgreSQL schema for entitlements, mappings, checkpoints, 1m aggregates, baseline snapshots, strategy versions, evidence, signals/events, notification outbox/attempts, watchlists/preferences and audit.
- SQL fixtures for rights gates, contract conversion, duplicate aggregates, quality coverage, baseline sufficiency/zero, complete and partial RPI accounting, immutability and rollback.
- GitHub Actions CI with pinned action revisions and Docker multi-stage worker image.

## Documentation boundary and latest documentation CI

The current product boundary is crypto Spot and linear perpetual markets only. The former multi-asset/non-crypto expansion is removed; this status page contains no non-crypto delivery workstream. GitHub documentation PR [#12](https://github.com/Flux-web3/VIE-MAVI/pull/12) established this boundary and was merged at commit `72c164130549de5493b8d980f6aad7ddb5d8a94b`. Its GitHub Actions run [#60](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46695660811) passed.

## Latest code CI evidence

GitHub Actions run [#35](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46620463692) for commit `873e12c2be07c62bea5926d21bbba3c70a1fb951` completed with **success**.

Verified steps:
- npm dependency install and TypeScript compiler availability.
- Typecheck/build.
- Node test suite: **17 passed, 0 failed**.
- PostgreSQL 17: migration 001 up, migration 002 up, SQL constraints and smoke fixtures, migration 002 down, migration 001 down, and schema-removal check.
- Docker multi-stage worker image build.

This proves the current parser/domain code, SQL migrations and container image build pass CI. It does not validate a live WebSocket connection, application database repository, baseline/strategy correctness or production deployment.

## Current implementation status

| Area | Status |
|---|---|
| Domain contracts and exact decimal operations | Implemented and tested |
| Binance aggregate-trade parser | Implemented and fixture-tested |
| Bybit V5 public-trade parser | Implemented and fixture-tested |
| RPI and block-trade source metadata | Parser support implemented; RPI aggregate storage migration tested |
| PostgreSQL schema and migrations | Implemented; PostgreSQL smoke-tested |
| TypeScript database repository/client | Not implemented |
| Service migration runner/startup checks | Not implemented |
| Exchange WebSocket connection manager | Not implemented |
| REST metadata discovery/versioned mapping repository | Not implemented |
| Sequence-gap recovery and REST reconciliation | Not implemented |
| Seven-day baseline calculator | Not implemented; policy decisions remain open |
| VIE-S01/S02 strategy rules and signal generation | Not implemented |
| Historical replay/backtesting | Not implemented |
| Telegram bot and durable outbox worker | Not implemented |
| Render resources, production secrets, backups and deployment | Not implemented |
| Live order execution | Excluded |

## Safe-mode behaviour

The worker only logs that it has started in safe mode and exits. It does not subscribe to market data, connect to PostgreSQL, generate signals or send notifications. It is not yet a continuous production worker.

## Release controls

- Do not activate an exchange feed until exact data-use rights, product/instrument eligibility, regional reachability, rate limits and data-quality behaviour are accepted.
- Do not enable directional signals until strategy rules and thresholds are versioned and pass cost-aware out-of-sample and forward-shadow evaluation.
- Keep SPATIUM crypto-only: do not add FX, metals, commodities, equities, broker-CFD or other non-crypto market adapters or asset classes. Additional coverage must be crypto-only and must pass the relevant rights, data-quality, quantitative and operational gates.
- Do not add live execution.
