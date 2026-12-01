# Implementation status

**Snapshot:** 1 December 2026  
**Repository:** [Flux-web3/VIE-MAVI](https://github.com/Flux-web3/VIE-MAVI)  
**Latest verified commit:** `5b3c5a0d628d012045ba2230af178855f50ab51d`

## Completed foundation

- Private repository, main branch, README and engineering conventions.
- npm workspaces for worker, domain and exchange-adapters packages.
- Node.js 26.13.1 and TypeScript 7.0.2 strict configuration.
- Exact decimal-string validation and BigInt coefficient/scale multiplication.
- Typed venue/product/instrument identity with explicit source quantity unit and optional verified contract-size conversion.
- Fail-closed data-quality eligibility contract.
- Seven-calendar-day baseline policy contract; minimum sample/alignment/partial-window choices remain open.
- Binance aggregate-trade and Bybit V5 public-trade parsers.
- Exchange trade-normalisation documentation.
- PostgreSQL migration 001_initial, down migration and migration smoke runner.
- PostgreSQL schema for entitlements, mappings, checkpoints, 1m aggregates, baseline snapshots, strategy versions, evidence, signals/events, notification outbox/attempts, watchlists/preferences and audit.
- SQL fixtures for rights gates, contract conversion, duplicate aggregate, quality coverage, baseline sufficiency/zero, immutability and rollback.
- GitHub Actions CI, pinned action revisions and Docker multi-stage worker image.

## Latest CI evidence

GitHub Actions run [#20](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46617334881) for commit `5b3c5a0d628d012045ba2230af178855f50ab51d` completed successfully.

Verified steps:
- npm dependency install and TypeScript compiler availability.
- Typecheck/build and Node test suite: **14 passed, 0 failed**.
- Real PostgreSQL 17 up migration, constraints/relationship/append-only smoke fixtures, down migration and schema-removal check.
- Docker multi-stage worker image build.

The PostgreSQL smoke test validates the SQL migration and listed constraints. It does not validate TypeScript database repositories, service startup migrations, transaction behaviour in the application, production database, backups or restore.

## Current implementation status

| Area | Status |
|---|---|
| Domain contracts and decimal multiplication | Implemented and tested |
| Binance aggregate-trade parser | Implemented and fixture-tested |
| Bybit V5 public-trade parser | Implemented and fixture-tested |
| PostgreSQL schema and migration | Implemented; migration smoke-tested |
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
| MAVI | Deferred; blocked by VIE active-confirmation gate |
| Live order execution | Excluded |

## Safe-mode behaviour

The worker only logs that it has started in safe mode and exits. It does not subscribe to market data, connect to PostgreSQL, generate signals or send notifications. It is not yet a continuous production worker.

## Release controls

- Do not activate an exchange feed until exact data-use rights, product/instrument eligibility, regional reachability, rate limits and quality behaviour are accepted.
- Do not enable directional signals until strategy rules and thresholds are versioned and pass cost-aware out-of-sample and forward-shadow evaluation.
- Do not add MAVI until the owner confirms VIE passed the documented operational-active gate.
- Do not add live execution.
