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
- [SPATIUM cloud architecture and technology decision record](https://app.notion.com/p/4291ae148ede8131a6f2d949d28a920f)
- [SPATIUM growth strategy and FortaFlow boundary](https://app.notion.com/p/4291ae148ede8116a9a5dd9673b8f1e9)
- [Crypto-only product-boundary decision (ADR-004)](docs/DECISIONS/0004-spatium-crypto-only-boundary.md)
- [Exchange trade normalisation contract](docs/EXCHANGE-TRADE-NORMALISATION.md)
- [PostgreSQL schema and persistence contract](docs/DATABASE-SCHEMA.md)
- [Implementation status and CI evidence](docs/IMPLEMENTATION-STATUS.md)

## Current implementation

The repository currently contains:
- strict TypeScript domain contracts;
- exact decimal-string input validation and exact non-negative decimal multiplication;
- venue/product/instrument identity and typed quantity-unit semantics;
- fail-closed data-quality eligibility;
- Binance aggregate-trade and Bybit V5 public-trade payload parsers;
- deterministic parser/decimal/data-quality/baseline-contract tests;
- a safe-mode worker scaffold;
- GitHub Actions typecheck/test and Docker image-build verification.

The exchange parsers only normalize supplied payloads. They do not open WebSocket connections, fetch instrument metadata, persist events, reconcile gaps, calculate the approved seven-day baseline, generate signals or send notifications. The worker currently starts in safe mode and exits; it is not a production background process.

## Local development

Requirements: Node.js 26 LTS and npm.

```bash
npm ci
npm run verify
npm start
```

The current `npm start` path is a safe-mode scaffold. It intentionally does not connect to an exchange, database or Telegram.

## Project principles

1. Preserve source semantics, units, event timestamps, exchange message timestamps and local receive timestamps.
2. Missing data is not zero; stale or invalid inputs suppress dependent conclusions.
3. Keep every venue/product/instrument series separate.
4. Convert contract quantities only with a verified contract-size mapping.
5. Use deterministic, versioned calculations and immutable signal lifecycle events.
6. Never promote a research candidate to a production signal without cost-aware out-of-sample and shadow validation.
7. Do not add non-crypto market adapters or asset classes.
8. Do not add live execution functionality.
