# SPATIUM

SPATIUM is an independent, crypto-only market-intelligence and trading-signal bot/platform. Its VIE (Volume Intelligence Engine) processes qualified crypto Spot and linear-perpetual market data to identify, explain and track research-backed signals.

**Asset boundary:** crypto Spot and linear perpetual markets only. FX, metals, commodities, equities, indices, prediction markets, broker CFDs and other non-crypto asset classes are out of scope. SPATIUM has no multi-asset subsystem.

SPATIUM is separate from FortaFlow. FortaFlow remains the distinct strategy-validation and trading-research platform; any future connection is optional and must use a documented, versioned, read-only interface.

## Current project boundary

- **Engine:** VIE — crypto Spot and linear perpetual market data.
- **Proposed venues:** Binance and Bybit, subject to product, feed, regional and data-rights qualification.
- **Proposed initial instruments:** BTCUSDT, ETHUSDT and SOLUSDT, subject to exact venue metadata verification.
- **Notifications:** Telegram first; WhatsApp later.
- **Hosting direction:** one cloud background worker plus managed PostgreSQL, subject to connectivity and cost approval.
- **Execution:** read-only. No order placement, private trading API keys, withdrawals or position management.
- **Asset scope:** crypto only; no non-crypto adapters or expansion.

## Documentation

- [SPATIUM product and technical specification](https://app.notion.com/p/4281ae148ede8146981bdce2f204536b)
- [SPATIUM VIE strategy research and candidate rules](https://app.notion.com/p/4291ae148ede8176854cd0b98d9c30fe)
- [SPATIUM exchange and market-data assessment](https://app.notion.com/p/4291ae148ede815c9edee86211af757b)
- [SPATIUM additional strategy and signal candidates — extended evidence register](https://app.notion.com/p/4291ae148ede81b89563ddadf337f3ca) (research only; nothing approved)
- [SPATIUM signal monitoring, trade simulation and performance analytics](https://app.notion.com/p/4291ae148ede815a9bdad22311eb8a02)
- [SPATIUM cloud architecture and technology decision record](https://app.notion.com/p/4291ae148ede8131a6f2d949d28a920f)
- [SPATIUM growth strategy and FortaFlow boundary](https://app.notion.com/p/4291ae148ede8116a9a5dd9673b8f1e9)
- [Crypto-only product-boundary decision (ADR-004)](docs/DECISIONS/0004-spatium-crypto-only-boundary.md)
- [Exchange trade normalisation contract](docs/EXCHANGE-TRADE-NORMALISATION.md)
- [PostgreSQL schema and persistence contract](docs/DATABASE-SCHEMA.md)
- [Implementation status and CI evidence](docs/IMPLEMENTATION-STATUS.md)
- [Read-only ingestion pipeline](docs/INGESTION-PIPELINE.md) and [ingestion runtime decision (ADR-0005)](docs/DECISIONS/0005-ingestion-runtime-and-durability.md)
- [Operations runbook](docs/OPERATIONS.md)
- [Core research engine: lifecycle, OHLCV, baseline, S05, replay, ledger](docs/RESEARCH-ENGINE.md)
- [VIE-004 constrained portfolio, reports and publication](docs/VIE-004-PORTFOLIO-REPORTING.md)
- [VIE-002 operational durability: outbox, Telegram (disabled), retention, encrypted backups, restore verification, DR runbook](docs/VIE-002-OPERATIONAL-DURABILITY.md)
- [Market-data rights register](docs/MARKET-DATA-RIGHTS-REGISTER.md), [real-data qualification](docs/REAL-DATA-QUALIFICATION.md) and [frozen S05 real-data protocol](docs/S05-REAL-DATA-PROTOCOL.md)
- [Master 10-stage roadmap](docs/ROADMAP.md)
- VIE-009 (Stage 10, merged in PR #27; Stage 11 moved it to free hosting, deployed; Stage 12 adds the admin website and coupon codes, implemented and tested, not yet deployed): [free-tier deployment (Render Free + Supabase Free)](docs/FREE-TIER-DEPLOYMENT.md), [SPATIUM product: Telegram bot, Mini App, shared backend](docs/VIE-009-SPATIUM-PRODUCT.md), [security review](docs/VIE-009-SECURITY-REVIEW.md), [ADR 0015](docs/DECISIONS/0015-spatium-product-runtime.md), [Telegram production setup and runbook](docs/TELEGRAM-SETUP.md), [admin website and coupon codes (Stage 12)](docs/ADMIN-PANEL.md), [Supabase database](deploy/supabase/README.md)
- VIE-008 (Stage 9, merged `831d744`; NOT qualified): [historical qualification and research validation](docs/VIE-008-HISTORICAL-QUALIFICATION.md), [ADR 0014](docs/DECISIONS/0014-historical-qualification-evidence-model.md), [proposed thresholds](config/vie008-qualification-thresholds.proposed.v1.json)
- VIE-007 (Stage 8, merged): [product architecture](docs/VIE-007-PRODUCT-ARCHITECTURE.md), [security and access](docs/VIE-007-SECURITY-AND-ACCESS.md), [release readiness](docs/VIE-007-RELEASE-READINESS.md), [product contract](config/spatium-product-contract.v1.json)
- Decision records: [docs/DECISIONS](docs/DECISIONS)

## Current implementation

The engineering stack through PR #17 was extended by Stage 7 PR #20 (VIE-006 volume intelligence, cross-market diagnostics and the research-only anomaly engine; migrations 011–012), now merged into `main` as `955d9f8`. Stage 7 PR-head CI [47503975744](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47503975744) passed; post-merge `main` CI [47715785951](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47715785951) passed on merge commit `955d9f8`. The system is **not deployed or operationally active**, and **no qualified real market data has been collected** (no provider source is approved for the intended use). See [implementation status](docs/IMPLEMENTATION-STATUS.md). The implementation includes a complete **read-only ingestion vertical slice**:

- strict TypeScript domain contracts and exact decimal arithmetic (no floating point for financial values);
- Binance aggregate-trade and Bybit V5 public-trade parsers (WebSocket and REST), RPI and block-trade classification;
- public, GET-only REST clients for instrument metadata, trade history (gap recovery) and klines, with size caps, jittered bounded retry and ban circuit-breaking;
- an instrument registry with an evidence-gated lifecycle (discovered → metadata validated → quantity unit verified → rights reviewed → approved → active; suspended/retired), enforced in code and in PostgreSQL;
- public WebSocket connection management for Binance Spot, Binance USDⓈ-M, Bybit Spot and Bybit linear;
- source-aware continuity and gap recovery, deterministic one-minute aggregation with explicit coverage states;
- transactional PostgreSQL persistence (aggregate + gap records + checkpoint per commit), migration runner and startup schema validation;
- health reporting, structured logs, an operator CLI and an opt-in live verification command.

The core research engine and its Phase 5/6 follow-ups (PRs #10, #16 and #17) provide:

- a typed, append-only signal lifecycle with an immutable initial stop and trailing-stop, rule, partial and expiry events, with issuance fingerprinting and database-enforced history/projection integrity;
- a rights-gated public OHLCV candle pipeline;
- the VIE-001 seven-calendar-day arithmetic-mean baseline and hashed policy/observation framework (non-invariant settings remain provisional);
- the VIE-S05 Donchian ensemble as a price-only research candidate, plus its pre-registered experiment registry and research-readiness diagnostics (fixture outputs are not real-market evidence);
- deterministic replay with explicit costs and walk-forward evaluation;
- a per-signal SHADOW / SIMULATED ledger with metrics;
- a forward-shadow research worker mode;
- VIE-006 Stage 7: 17 versioned volume/flow feature definitions, cross-market diagnostics and a 15-class research-only anomaly taxonomy, with exact-decimal aggregation, append-only persistence and replay safeguards. All thresholds remain provisional and fixtures are not market evidence.

The merged implementation has been tested with mocked exchange data, synthetic fixtures and PostgreSQL 17 integration tests. It has **not** been verified against live exchange connectivity or qualified real market history, deployed, or operated. No strategy has been validated. The Telegram adapter is implemented but disabled by default; no notification has been sent. See [Implementation status](docs/IMPLEMENTATION-STATUS.md), [Ingestion pipeline](docs/INGESTION-PIPELINE.md) and the [Operations runbook](docs/OPERATIONS.md).

## Local development

Requirements: Node.js 26 and npm; Docker for PostgreSQL tests.

```bash
npm ci
npm run verify                         # typecheck + unit tests
bash test/postgres/validate-migrations.sh
bash test/postgres/run-integration.sh  # PostgreSQL 17 integration tests
npm run test:e2e                       # Mini App browser E2E (Playwright + Chromium)
npm start                              # safe mode (default): no exchange or database writes
```

## Project principles

1. Preserve source semantics, units, event timestamps, exchange message timestamps and local receive timestamps.
2. Missing data is not zero; stale or invalid inputs suppress dependent conclusions.
3. Keep every venue/product/instrument series separate.
4. Convert contract quantities only with a verified contract-size mapping.
5. Use deterministic, versioned calculations and immutable signal lifecycle events.
6. Never promote a research candidate to a production signal without cost-aware out-of-sample and shadow validation.
7. Do not add non-crypto market adapters or asset classes.
8. Do not add live execution functionality.
9. Keep bot-generated shadow results separate from any user paper activity and any future live results.
10. A reachable endpoint is never a data licence: use each data source only within its recorded, approved purpose.
