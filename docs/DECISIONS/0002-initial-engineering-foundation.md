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
- No runtime dependencies in the first safe-mode scaffold.

The researched production technology choices (PostgreSQL, ws, Zod, decimal.js, Pino and grammY) are to be introduced with the corresponding implementation milestone, exact versions and lockfile updates. This avoids shipping unused dependencies before their interfaces are implemented.

## Deliberately excluded from the initial scaffold

Redis, Kafka, ClickHouse, Kubernetes, a public API, a dashboard, MAVI adapters and live-execution modules.

## Rationale

One private VIE worker with a small initial instrument universe does not justify distributed services or a broker before throughput and recovery requirements are measured. Keep boundaries explicit inside a single deployable worker and add infrastructure only for a demonstrated requirement.
