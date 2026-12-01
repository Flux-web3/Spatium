# VIE-MAVI

Private, crypto-first Volume Intelligence Engine (VIE), with Multi-Asset Volume Intelligence (MAVI) explicitly deferred until VIE has been validated and is operationally active.

## Current project status

This repository has just been initialized. It is a **foundation scaffold**, not a running market-data or trading-signal service.

- VIE only: crypto Spot and linear perpetual market data.
- Proposed first venues: Binance and Bybit, subject to feed, regional and rights qualification.
- Proposed initial instruments: BTCUSDT, ETHUSDT and SOLUSDT, subject to exact venue metadata verification.
- Notifications: Telegram first; WhatsApp later.
- Hosting recommendation: one cloud background worker plus managed PostgreSQL, subject to connectivity and cost approval.
- Execution: read-only. No order placement, private trading API keys, withdrawals or position management.
- MAVI: blocked until the VIE active-confirmation gate is passed.

## Canonical project documentation

- [Independent VIE/MAVI product and technical specification](https://app.notion.com/p/4281ae148ede8146981bdce2f204536b)
- [VIE strategy research and candidate rules](https://app.notion.com/p/4291ae148ede8176854cd0b98d9c30fe)
- [VIE exchange and market-data assessment](https://app.notion.com/p/4291ae148ede815c9edee86211af757b)
- [VIE cloud architecture and technology decision record](https://app.notion.com/p/4291ae148ede8131a6f2d949d28a920f)

## Local development

Requirements: Node.js 26 LTS and npm.

```bash
npm ci
npm run verify
npm start
```

The initial worker starts in safe mode and does not connect to an exchange, database or Telegram. Those integrations must be implemented and separately tested before activation.

## Project principles

1. Preserve source semantics, units, event timestamps and receive timestamps.
2. Missing data is not zero; stale or invalid inputs suppress dependent conclusions.
3. Keep every venue/product/instrument series separate.
4. Use deterministic, versioned calculations and immutable signal lifecycle events.
5. Never promote a research candidate to a production signal without cost-aware out-of-sample and shadow validation.
6. Do not add MAVI implementation before the VIE exit gate.
7. Do not add live execution functionality.
