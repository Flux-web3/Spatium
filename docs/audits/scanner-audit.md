# Live market scanner audit

Scope: read-only checks on spatium-prod, 13 Dec 2026. Crypto only (Binance and Bybit spot and USDT linear
perpetuals); no trading capability.

## Health

| Check | Result |
| --- | --- |
| Scanner enabled, 30-second tick | yes; `spatium-market-scan` and `spatium-liquidity-qualification` every 30 s, no cron failures in 24 h **verified (prod read)** |
| Latest bar fetch | 12:12 UTC, within a minute of the check **verified (prod read)** |
| Active markets | Binance spot 30, Binance perp 30, Bybit perp 30, **Bybit spot 10** (31 known) **verified (prod read)** |
| Warnings in 24 h | 14 `request_failed`, all Bybit `ret_code 10006` (rate limit), each followed by a 60 s back-off **verified (prod read)** |
| Surge rules | 30m/3d, 1h/1-3d, 4h/2w and 1d/4w on; legacy 5m/6h off **verified (prod read)** |
| Settings | universe 30 per venue/product, min 24h quote volume 5,000,000, alert multiple 3, high multiple 5, cooldown 120 min, 5m retention 34 days, daily history 400 days **verified (prod read)** |

## Findings

| # | Finding | Severity | Evidence |
| --- | --- | --- | --- |
| S1 | Bybit spot has only 10 active markets against 30 elsewhere. Most likely fewer Bybit spot pairs clear the 5,000,000 USDT 24h quote-volume floor. | Low | **inferred** from the settings; not traced through `scan_rank_tickers` |
| S2 | Bybit rate limits hit 14 times in 24 h (13 on perps). Back-off works and no data gap was seen, but the 30-second cadence across 30 perp markets sits close to Bybit's public limit. | Low | **verified (prod read)** counts; impact **inferred** |
| S3 | 423 surge events in 24 h became 939 Telegram messages to 3 users (about 313 each). The per-user hourly cap of 20 holds exactly, so in busy hours each user gets the full 20. This is the same overload issue #35 describes, reduced but not solved. | Medium (product) | **verified (prod read)** |
| S4 | Every scanner 5m bar is also stored in `vie.market_candles` without retention (migration 031), which is what pushed the database past the Free quota. See the free-tier audit, F1. | Critical (capacity) | **verified (prod read, code read)** |
| S5 | The 50 scanner and rights functions flagged by the advisor had a mutable `search_path`; migration 041 on this branch pins them with no behaviour change. | Low | **verified (test)** locally; not applied to production |

## Suggestions (none applied)

1. Decide the default alert budget: lower the hourly cap or send an hourly digest after the first few alerts
   (S3). **owner decision required**
2. Fix the 5m mirror retention before anything else (S4). **owner decision required**
3. If Bybit rate limits grow, stagger Bybit perp requests across the 30-second tick rather than adding retries
   (S2). **proposed**
