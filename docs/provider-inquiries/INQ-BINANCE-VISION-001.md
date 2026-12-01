# INQ-BINANCE-VISION-001 — Binance Vision dataset archives: clarifications

**Status:** DRAFT — **not sent**; requires owner approval.
**Covers register sources:** B6 (Spot kline archives), B7 (USDⓈ-M kline archives), B8 (aggTrades archives, later research) — `config/market-data-rights-register.v2.json`.
**SPATIUM restriction (independent of the answer):** Vision data is never used for live/forward production ingestion, forward production signals, customer-facing publication, commercial services, paid signals or third-party redistribution; this is enforced in PostgreSQL.
**Terms read:** BINANCE VISION DATASET TERMS v1.0, last updated 26 August 2026 (github.com/binance/binance-public-data, TERMS_AND_CONDITIONS.md), retrieved 2026-12-01.

---

Subject: Clarification of the Binance Vision Dataset Terms for private, non-production backtesting

Hello Binance Vision team,

I would like to download Spot and USDⓈ-M kline archives (BTCUSDT, ETHUSDT, SOLUSDT; 1d and 4h) for private, owner-only historical backtesting, which I understand clause 4.1 lists as a permitted non-commercial use. Please confirm:

1. That storing the downloaded archives (and their .CHECKSUM files) in a private database for this purpose is permitted under CC BY-NC-SA 4.0, and that no retention limit applies.
2. Whether using archive-based backtests to inform a *private forward-shadow observation* of simulated signals (no orders, no customers, no distribution) remains "purely personal non-production research".
3. The repository README states "MIT" while the Dataset Terms license the Datasets under CC BY-NC-SA 4.0. Please confirm that MIT applies only to the repository code and CC BY-NC-SA 4.0 to the Datasets.
4. The documented path for USDⓈ-M futures kline archives and their checksum files.
5. For planning only: that any third-party display or commercial use would require the separate written enterprise data licence mentioned in clause 3.4.

Thank you.
<OWNER NAME / CONTACT — to be filled by the owner>
