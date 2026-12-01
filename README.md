# VIE-MAVI

Private, crypto-first Volume Intelligence Engine (VIE), with Multi-Asset Volume Intelligence (MAVI) explicitly deferred until VIE has been validated and is operationally active.

## Current project boundary

- **VIE only:** crypto Spot and linear perpetual market data.
- **Proposed venues:** Binance and Bybit, subject to product, feed, regional and data-rights qualification.
- **Proposed initial instruments:** BTCUSDT, ETHUSDT and SOLUSDT, subject to exact venue metadata verification.
- **Notifications:** Telegram first; WhatsApp later.
- **Hosting direction:** one cloud background worker plus managed PostgreSQL, subject to connectivity and cost approval.
- **Execution:** read-only. No order placement, private trading API keys, withdrawals or position management.
- **MAVI:** blocked until VIE is independently validated, operationally active and explicitly confirmed working.

## Documentation

- [Independent VIE/MAVI product and technical specification](https://app.notion.com/p/4281ae148ede8146981bdce2f204536b)
- [VIE strategy research and candidate rules](https://app.notion.com/p/4291ae148ede8176854cd0b98d9c30fe)
- [VIE additional strategy and signal candidates — independently audited extended evidence review](https://app.notion.com/p/4291ae148ede81b89563ddadf337f3ca) (research only; nothing approved or implemented)
- [VIE signal monitoring, trade simulation and performance analytics](https://app.notion.com/p/4291ae148ede815a9bdad22311eb8a02) (target design; not implemented)
- [VIE exchange and market-data assessment](https://app.notion.com/p/4291ae148ede815c9edee86211af757b)
- [VIE cloud architecture and technology decision record](https://app.notion.com/p/4291ae148ede8131a6f2d949d28a920f)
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
- instrument metadata parsers and a candidate-mapping approval contract;
- a bounded GET-only public REST metadata client for Binance Spot, Binance USDⓈ-M and Bybit V5 Spot/linear endpoints, with HTTPS/origin checks, redirect rejection, timeout and bounded retry handling;
- PostgreSQL migrations 001/002, including the RPI turnover extension;
- deterministic parser/decimal/data-quality/baseline-contract tests;
- a safe-mode worker scaffold;
- GitHub Actions typecheck/test and Docker image-build verification (see the separately dated CI evidence in the implementation status).

The metadata client fetches public instrument metadata only. It does not itself approve data rights or instrument mappings, continuously refresh/cache metadata, open market-data WebSockets, persist trade events, recover sequence gaps, calculate the approved seven-day baseline, generate signals, simulate trade outcomes or send notifications. The worker currently starts in safe mode and exits; it is not a production background process.

## Local development

Requirements: Node.js 26 LTS and npm.

```bash
npm ci
npm run verify
npm start
```

The current `npm start` path is a safe-mode scaffold. It intentionally does not connect to an exchange market-data stream, database or Telegram.

## Project principles

1. Preserve source semantics, units, event timestamps, exchange message timestamps and local receive timestamps.
2. Missing data is not zero; stale or invalid inputs suppress dependent conclusions.
3. Keep every venue/product/instrument series separate.
4. Convert contract quantities only with a verified contract-size mapping.
5. Use deterministic, versioned calculations and immutable signal lifecycle events.
6. Never promote a research candidate to a production signal without cost-aware out-of-sample and shadow validation.
7. Keep bot-generated shadow results separate from user paper activity and any future live results.
8. Do not add MAVI implementation before the VIE exit gate.
9. Do not add live execution functionality.
