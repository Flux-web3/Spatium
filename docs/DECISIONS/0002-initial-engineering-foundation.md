# ADR-0002: SPATIUM initial engineering foundation

**Product:** SPATIUM is an independent crypto-only market-intelligence and signal product. VIE is its Volume Intelligence Engine. The only supported asset classes are crypto Spot and linear perpetual markets; FX, metals, commodities, equities and other non-crypto markets are out of scope. SPATIUM is separate from FortaFlow.

**Status:** Accepted for initial scaffold; production provider/region approval remains pending  
**Date:** 2026-12-01

## Decision

- Node.js 26 LTS runtime.
- TypeScript with strict compiler settings.
- npm workspaces with a modular worker and shared domain package.
- Node.js built-in test runner for the small dependency-free initial domain tests.
- GitHub Actions for typecheck/build/test verification.
- Docker multi-stage image for the worker.
- No runtime dependencies in the first safe-mode scaffold. (Superseded by ADR-0005: `ws` 8.23.1 and `pg` 8.23.1 were added with the ingestion build; Zod, decimal.js and Pino were not needed — validation is hand-written, decimals use the existing BigInt implementation and logging is a small JSON-lines logger.)

The initial research shortlist named PostgreSQL, ws, Zod, decimal.js, Pino and grammY as possible later choices. The implemented stack deliberately diverged where the evidence did not justify an extra dependency: PostgreSQL/pg, ws, strict TypeScript, BigInt/exact-decimal domain arithmetic and a small JSON-lines logger were adopted; Zod, decimal.js and Pino were not added. The initial grammY/long-polling idea was also superseded before implementation by ADR-0011: a small typed, send-only Telegram `sendMessage` adapter with no SDK, polling, webhook or commands. See [ADR-0011](0011-transactional-outbox-and-telegram-delivery.md) and [VIE-002](../VIE-002-OPERATIONAL-DURABILITY.md).

## Deliberately excluded from the initial scaffold

Redis, Kafka, ClickHouse, Kubernetes, a public API, a dashboard, MAVI adapters and live-execution modules.

## Rationale

One private VIE worker with a small initial instrument universe does not justify distributed services or a broker before throughput and recovery requirements are measured. Keep boundaries explicit inside a single deployable worker and add infrastructure only for a demonstrated requirement.
