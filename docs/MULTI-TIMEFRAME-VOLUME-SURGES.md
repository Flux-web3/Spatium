# SPATIUM multi-timeframe volume-surge profiles

**Release requirement:** four user-facing alert profiles start at 30 minutes and run concurrently for each enabled market, independently per exchange and product type. Five-minute candles are source data for intraday aggregation only; there is no 5-minute alert profile. Binance spot, Binance linear perpetual, Bybit spot and Bybit linear perpetual remain separate series and their turnover is never blended.

| Profile | Current completed window | Historical comparison | Supported lookback | Default |
|---|---:|---|---:|---:|
| Intraday | 30 minutes | Same UTC 30-minute slot on prior days | 7–14 days (1–2 weeks) | 7 days |
| Hourly | 1 hour | Same UTC hour on prior days | 7–14 days (1–2 weeks) | 14 days |
| Four-hour | 4 hours | Same UTC four-hour slot on prior days | 14–30 days (2 weeks–1 month) | 30 days |
| Daily | 1 day | Mean of previous completed daily candles | 30–180 days (1–6 months) | 90 days |

The 30-minute profile defaults to a 7-day same-slot average and supports 7–14 days; the 1-hour profile defaults to 14 days and supports 7–14 days. The 4-hour profile defaults to 30 days and supports 14–30 days. The daily profile compares the latest completed daily candle with the mean of 30–180 previous completed daily candles and defaults to 90 days. It requires at least 75% of the requested sample count (rounded up); at the 90-day default this means at least 68 real daily candles. Missing candles are not zero-filled.

There is no 5-minute alert. Closed 5-minute bars remain the source for the 30-minute, 1-hour and 4-hour profiles. The 4-hour profile requires 48 complete 5-minute bars for the current window and for every historical sample.

## Detection and integrity rules

- All alert windows use completed source candles only. Intraday windows are exact multiples of closed 5-minute bars; daily uses completed 1-day candles.
- 30m, 1h and 4h comparisons use like-for-like UTC-aligned slots, not arbitrary rolling windows.
- Missing bars are not treated as zero. An incomplete current window, stale source data, insufficient historical samples, non-positive baseline or baseline below the liquidity floor produces no alert.
- Each shared scanner profile has independent enablement, lookback, minimum sample count, alert/high thresholds, cooldown, minimum baseline turnover and data-age limit. Personal thresholds and delivery settings do not mutate these global profiles.
- Severity bands are fixed: the default 3× trigger through exactly 5× is a SURGE; strictly above 5× through exactly 15× is HIGH; strictly above 15× is CRITICAL. The lower surge trigger remains owner-configurable from 1.5× to 5×, but the 5× and 15× severity boundaries are fixed.
- Scanner event uniqueness remains venue/market/rule/window-specific. Delivery groups surge events for the same normalized symbol, product type, interval and completed UTC window across venues during the aggregation grace period. Each venue's multiple, turnover, baseline, sample count and price move remain separate; values are never pooled. Each user receives one grouped notification containing only venues that pass that user's entitlement, watchlist and threshold checks.
- A shared per-user all-exchanges cooldown and hourly budget govern the logical grouped alert. Each venue event is still persisted and marked as fanned out independently.
- Messages state the exact interval, completed UTC window, baseline method/lookback/sample count, turnover, baseline, multiple and contributing venues. They must not describe a volume anomaly as a trading signal.

## Same-pair alert context

Cross-exchange aggregation remains exact to the same normalized pair, product type, alert interval and completed UTC window. After that event-level grouping, SPATIUM can add a short user-specific history block above a new alert when that user received or has queued a prior surge for the same pair and product type.

- Intraday alerts use a rolling four-hour context window; a daily alert can refer to the previous 24 hours.
- The context may cross the 30m, 1h and 4h intervals. Spot and linear-perpetual pairs remain separate.
- A prior synchronized event is shown as one historical item, with each contributing exchange and its own multiple listed separately. Venue turnover and baselines are never pooled.
- Context is assembled only from that recipient's prior eligible alert messages. It does not disclose alerts another user received, change scanner eligibility, consume a separate alert budget, delay delivery or suppress the new alert.
- No recent matching event means the notification remains the normal standalone alert. Aged-out history is omitted.

Example:

```text
Earlier activity for LINKUSDT (last 4 hours):
• 30m: Binance 10.0×, Bybit 9.5× (2 hours ago)

New alert:
HIGH volume alert: LINKUSDT · Binance ...
```

Migration 025 adds a partial index for this user-scoped recent-alert lookup. It is reversible and does not alter existing alert or outbox rows.

## Data retention and implementation

Migration 024 sets the 5-minute scanner backfill horizon to 30 days plus one day of margin and the active window, and retains 34 days of closed 5-minute bars. This supports the 30-day 4h baseline without dropping the current window. Daily candle history is already configured for 400 days, which covers the 90-day default and the full 180-day supported maximum. The 5-minute alert rule remains disabled under migration 023.

The admin website exposes bounded lookback controls for each built-in profile: 7–14 days for 30m/1h, 14–30 days for 4h, and 30–180 days for daily. Owner-created custom intraday slots remain 30-minute minimum, five-minute aligned, and use a 7–30 day same-slot baseline. The global surge trigger can be tuned from 1.5× to 5×; high and critical boundaries remain fixed. Migration 024 adds database constraints and changes defaults; it does not weaken the 30-minute alert floor or cross-exchange grouping.

A profile is not production-verified merely because its row exists. Verify live closed-candle coverage, at least one real detection per profile (or document waiting for a qualifying market condition), queue creation, grouped fan-out, Telegram delivery and observed latency before marking it operational.
