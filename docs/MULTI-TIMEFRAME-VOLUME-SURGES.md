# SPATIUM multi-timeframe volume-surge profiles

**Release requirement:** all five profiles execute concurrently for each enabled market, independently per exchange and product type. Binance spot, Binance linear perpetual, Bybit spot and Bybit linear perpetual are separate series; their turnover is never blended.

| Profile | Current completed window | Historical comparison | Default |
|---|---:|---|---:|
| Fast | 5 minutes | Rolling 5-minute bars over 2–12 hours | 6 hours |
| Intraday | 30 minutes | Same UTC 30-minute slot over 1–3 days | 3 days |
| Hourly | 1 hour | Same UTC hour over 1–3 days | 3 days |
| Four-hour | 4 hours | Same UTC four-hour slot over 4 days–2 weeks | 14 days |
| Daily | 1 day | Previous 7–90 completed daily candles (1 week–3 months) | 90 days |

The daily profile supports 7–90 completed daily candles (one week to three months), defaulting to 90 days. The 1-hour and 30-minute profiles each support 1–3 days and default to three days. The 4-hour profile supports 4–14 days and defaults to 14 days. The 5-minute profile accepts 120–720 minutes in five-minute increments.

## Detection and integrity rules

- Every current window is built only from completed source candles: 5m windows aggregate exact multiples of closed 5m bars; the daily profile uses completed 1d candles.
- The 30m, 1h and 4h baselines compare the same UTC-aligned slot on prior days, not an arbitrary mixture of periods. The 4h rule requires 48 complete 5m bars for the current window and each historical 4h sample.
- The 5m profile compares the current closed 5m bar against the rolling mean of prior closed 5m bars. The daily profile compares the latest completed daily candle with prior completed daily candles.
- Missing bars are not treated as zero. An incomplete current window, stale latest source bar, insufficient historical sample count, non-positive baseline, or baseline below the liquidity floor produces no alert.
- Each profile has independent enablement, lookback, minimum sample count, alert/high thresholds, cooldown, minimum baseline turnover and data-age limit.
- Default threshold semantics: 3× baseline creates an alert; 5× creates high severity. These thresholds remain owner-configurable.
- Event uniqueness and cooldown are keyed by market + rule + window end. One market may legitimately generate separate alerts at different timeframes; duplicate deliveries for the same rule/window are prevented.
- Messages state the exact current window, baseline method/lookback/sample count, turnover, baseline and multiple. They must not describe a volume anomaly as a trading signal.
- Venue-level data is not merged. Every message names the venue and product type.

## Implementation notes

Migration 018 adds the 4h profile, applies the 30m/1h/4h/daily lookback ranges, preserves the 1h evaluation cursor, expands the database's allowed window/baseline combinations, and increases 5m working-set retention from 9 to 16 days. The admin page exposes editable lookbacks and allows owners to add further 5-minute-aligned intraday slots (for example 15m, 2h or 12h) with their own 1–14 day baselines. Custom slots are created through an audited database function. Migration 018 smoke tests assert all five defaults, the 90-day daily baseline, custom-slot creation and invalid-bound rejection.

A profile is not considered production-verified merely because its row exists. Verify live closed-candle coverage, at least one real detection per profile (or an explicitly documented wait for a qualifying market condition), alert queue creation, fan-out, Telegram delivery, and observed latency before marking it operational.
