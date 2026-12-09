# SPATIUM multi-timeframe volume-surge profiles

**Release requirement:** the four user-facing alert profiles start at 30 minutes and execute concurrently for each enabled market, independently per exchange and product type. Five-minute candles remain source inputs for aggregation; there is no 5-minute surge alert. Binance spot, Binance linear perpetual, Bybit spot and Bybit linear perpetual are separate series; their turnover is never blended.

| Profile | Current completed window | Historical comparison | Default |
|---|---:|---|---:|
| Intraday | 30 minutes | Same UTC 30-minute slot over 1–3 days | 3 days |
| Hourly | 1 hour | Same UTC hour over 1–3 days | 3 days |
| Four-hour | 4 hours | Same UTC four-hour slot over 4 days–2 weeks | 14 days |
| Daily | 1 day | Previous 7–90 completed daily candles (1 week–3 months) | 90 days |

The daily profile supports 7–90 completed daily candles (one week to three months), defaulting to 90 days. The 1-hour and 30-minute profiles each support 1–3 days and default to three days. The 4-hour profile supports 4–14 days and defaults to 14 days. There is no 5-minute alert profile; closed 5-minute candles remain source data for 30-minute, 1-hour and 4-hour calculations.

## Detection and integrity rules

- Every intraday alert window is built only from completed source candles: 30m, 1h and 4h windows aggregate exact multiples of closed 5m bars; the daily profile uses completed 1d candles.
- The 30m, 1h and 4h baselines compare the same UTC-aligned slot on prior days, not an arbitrary mixture of periods. The 4h rule requires 48 complete 5m bars for the current window and each historical 4h sample.
- No 5-minute alert is emitted. The 30-minute, 1-hour and 4-hour profiles aggregate complete sets of closed 5-minute source candles; the daily profile compares the latest completed daily candle with prior completed daily candles.
- Missing bars are not treated as zero. An incomplete current window, stale latest source bar, insufficient historical sample count, non-positive baseline, or baseline below the liquidity floor produces no alert.
- Each global scanner profile has independent enablement, lookback, minimum sample count, alert/high thresholds, cooldown, minimum baseline turnover and data-age limit. Personal user thresholds and delivery settings do not modify these shared profiles.
- Default threshold semantics: 3× baseline creates an alert; 5× creates high severity. These thresholds remain owner-configurable.
- Scanner event uniqueness remains venue/market/rule/window-specific. For delivery, surge events for the same normalized symbol, product type, interval and completed window are grouped across venues during a short aggregation grace period. Each venue's multiple, turnover and baseline remain separate; values are never pooled. Each user receives one grouped notification containing only the venues that pass that user's preferences, watchlist and entitlement rules. A shared per-user cooldown prevents venue-by-venue duplicates.
- Messages state the exact current window, baseline method/lookback/sample count, turnover, baseline and multiple. They must not describe a volume anomaly as a trading signal.
- Venue-level data is not merged. Grouped messages name every contributing venue and show each venue's metrics independently.

## Implementation notes

Migration 018 adds the 4h profile, applies the 30m/1h/4h/daily lookback ranges, preserves the 1h evaluation cursor, expands the database's allowed window/baseline combinations, and increases 5m working-set retention from 9 to 16 days. Migration 023 disables the legacy 5m alert rule, prevents re-enabling it, and removes 5m targets from saved user preferences. The admin page exposes editable lookbacks and allows owners to add further 5-minute-aligned intraday slots from 30 minutes upward (for example 2h or 12h) with their own 1–14 day baselines. Custom slots are created through an audited database function that rejects intervals below 30 minutes. Migration 018 originally created the five-rule framework; migration 023 disables its legacy 5m alert row, prevents re-enabling it, replaces the custom-profile validator with the 30m minimum, removes saved sub-30m user targets, and enables grouped cross-exchange delivery. Migration 018 smoke tests verify the original schema; migration 023 smoke tests verify the current 30m product policy.

A profile is not considered production-verified merely because its row exists. Verify live closed-candle coverage, at least one real detection per profile (or an explicitly documented wait for a qualifying market condition), alert queue creation, fan-out, Telegram delivery, and observed latency before marking it operational.
