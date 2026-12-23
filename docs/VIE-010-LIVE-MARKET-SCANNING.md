# VIE-010 — Stages 13–14: live market scanning, volume-surge alerts and forward-shadow signals

**Status (9 December 2026):** Stage 13 is merged in `main` and migration 016 is applied in production. Migration 017
implements an explicit, auditable and revocable owner-risk override for Binance and Bybit public REST klines and the separate
24-hour ticker dataset used only for internal top-30 universe derivation. Once merged and applied, it activates Spot and
linear-perpetual collection, the separate public-display scope for every registrant, and the minimal internal ticker lookup.
The provider terms remain unreviewed/unclarified and provider entitlement rows remain pending with permission fields
`not_assessed`; the owner decision is not represented as provider approval or a licence. Written clarification continues
in parallel and does not block the owner-authorized production test scope.

Scope: crypto only. Binance and Bybit public market data, USDT Spot and USDT linear perpetuals. No order placement, no user
exchange accounts, no withdrawals, no FX, no prediction markets. Strict $0: Supabase Free and one Render Free web service.

## 1. What runs where

| Part | Where | Survives Render sleep? |
|---|---|---|
| Universe, 5-minute and daily candle collection | Supabase PostgreSQL: `pg_cron` job `spatium-market-scan` every 30 s runs `vie.scan_tick()`, which sends HTTPS GETs with `pg_net` and stores responses on the next tick | Yes: it never touches Render |
| Volume-surge detection | Same tick, `vie.scan_detect()` per market after new closed bars | Yes |
| Alert queue | `vie_app.market_alerts`; the existing backstop wakes the web service while alerts wait (`vie_app.wake_if_work_due`) | Yes: a wake request is a real HTTPS call that only happens when work is due |
| Alert fan-out and Telegram delivery | Render web service, loop `market-alerts` every 15 s, then the existing outbox and delivery worker | Runs when woken |
| S05 forward-shadow signals | Render web service starts `apps/worker/dist/engine.js` as a child process under its own database login when new daily candles have closed | Runs when woken; the daily fingerprint makes it catch up idempotently |
| Pruning | `pg_cron` job `spatium-market-prune` hourly | Yes |

No external uptime-ping service is used. The web service sleeps whenever nothing is due.

## 2. Data collection

- **Universe:** every `universe_refresh_minutes` (default 360) the scanner reads each venue's 24 h ticker list and keeps the top
  `universe_size` (default 30) USDT markets per venue and product by quote volume, above `min_quote_volume_24h` (default 5,000,000 USDT).
- **Crypto-only classification:** a maintained exclusion registry removes tokenized equities, stocks, ETFs, commodity contracts and stablecoins before ranking. Excluded bases are deactivated, pending collection requests are cancelled and their alerts are hidden from public feeds. Historical bars and surge events remain retained for audit.
  Stablecoins, leveraged tokens and dated futures are excluded.
- **Closed candles only.** A kline is stored only once its close time has passed by the response time; unclosed, malformed or
  inconsistent rows (high below low, non-positive prices, misaligned open times) are refused and logged, never stored.
- **Normalised quote turnover:** Binance `quoteAssetVolume`, Bybit `turnover`, in USDT.
- **Rights at use time:** every venue requires both a current `klines/private_forward_research` scope and a separate
  `ticker_24h/internal_derivation` scope before a ticker request or universe update. Every 5-minute bar insert re-checks the
  forward-research kline entitlement. Expiry or revocation stops the matching activity immediately. Ticker payloads are not republished.
- **Ticker-data boundary:** 24-hour quote volume and last price are retained only in the internal scanner table for universe selection and the liquidity floor. The product role cannot read `vie_app.v_scan_markets`; the public surge queue does not include ticker quote volume or ticker-derived rank. The public market overview is built from published signals and leaves price/change/24-hour-volume fields null.
- **Rate limits and health:** per venue and product: request cap per tick, HTTP 429 back-off honouring `Retry-After` (418 IP ban: 30 minutes),
  `X-MBX-USED-WEIGHT-1M` recorded, consecutive-failure back-off, a request with no response after three minutes counts as failed,
  a delisted symbol (HTTP 400) stops that market only. Status per venue is on the admin website (section 5).
- **Freshness:** data older than `max_age_minutes` (default 15) is never evaluated as current; a market whose baseline is incomplete
  produces no decision. The 5m source backfill and retention are 31+ days and 34 days respectively so the 4h rule can evaluate a 30-day same-slot baseline; the 1d series already retains 400 days for the 180-day daily average.

## 3. Volume-surge alerts

Separate from the 14-class VIE-006 anomaly engine.

Four user-facing alert profiles run concurrently against completed candles. The minimum alert interval is **30 minutes**. Closed 5-minute candles remain scanner source data for constructing larger windows; there is no 5-minute surge alert.

| Rule | Current window | Historical average | Supported lookback | Default |
|---|---:|---|---:|---:|
| Intraday | 30 minutes | Same UTC 30-minute slot on prior days | 7–14 days (1–2 weeks) | 14 days |
| Hourly | 1 hour | Same UTC hour on prior days | 7–14 days (1–2 weeks) | 14 days |
| Four-hour | 4 hours | Same UTC 4-hour slot on prior days; 48 complete 5m bars per sample | 14–30 days (2 weeks–1 month) | 30 days |
| Daily | 1 day | Mean of previous completed daily candles | 30–180 days (1–6 months) | 90 days |

The 30m profile defaults to 7 days and supports a 7–14 day same-slot baseline; the 1h profile defaults to 14 days and supports 7–14 days. The 4h profile defaults to 30 days and supports 14–30 days. The daily profile compares the latest completed daily candle with 30–180 previous completed daily candles and defaults to 90 days. It requires at least 75% of the requested sample count (rounded up), so the 90-day default requires at least 68 real daily samples; missing candles are never zero-filled. Daily history is retained for 400 days.

The 5m alert rule remains disabled. Five-minute candles are retained as source data for constructing 30m, 1h and 4h windows. The 5m working set retains 34 days: 30 baseline days plus the active 4h window and a backfill margin. The initial market-universe backfill uses 30 days plus one day of margin and the configured active window.

- Severity tiers are fixed: default trigger 3× through exactly 5× is SURGE; strictly above 5× through exactly 15× is HIGH; strictly above 15× is CRITICAL. The lower `alert_multiple` trigger is owner-configurable from 1.5× to 5×; the 5× and 15× severity boundaries are not configurable.
- Cooldowns remain independent per profile: 120 minutes (30m), 180 minutes (1h), 480 minutes (4h), and 24 hours (1d) at launch.
- A rule emits no alert when its current window is incomplete, its baseline has too few complete samples, its data is stale, or its baseline is below the configured liquidity floor.
- Events are append-only and venue-specific in `vie.volume_surge_events`. From migration 052 they expire after 24 hours, together with their liquidity assessment; counts and the cooldown remain ([ALERT-LIFECYCLE.md](ALERT-LIFECYCLE.md), section 6). Each event retains its own rule/window, baseline mode/lookback, sample count, turnover, baseline and surge multiple.
- Delivery groups matching completed-window events across exchanges by normalized symbol, product type, timeframe and identical UTC window. A 30-second grace period allows later venue rows to arrive before fan-out. Each user receives one logical alert for the group, containing only exchanges that pass that user's entitlement, watchlist and volume thresholds.
- **Venue data is never pooled.** The grouped message displays each exchange's multiple, turnover, baseline, sample count and price move separately. Future venue identifiers participate without changing the logical grouping key.
- One per-user all-exchanges cooldown and hourly budget apply to the logical group. Every constituent venue event is still persisted and marked fanned out independently.
- The message states the exact interval, completed UTC window, baseline method/lookback/sample count, detection time and "Market-data alert only: not a trading signal and not financial advice."
- Alerts older than 20 minutes when the web service wakes are not sent (they would no longer be current). They are closed in one statement before fresh alerts are handled.
- An individual alert record is deleted 24 hours after it was queued; its counts are permanent. See [ALERT-LIFECYCLE](ALERT-LIFECYCLE.md).

The owner can edit each global scanner profile's lookback and its lower surge trigger (1.5×–5×) from the admin website. High (5×–15×) and critical (>15×) severity boundaries are fixed. Users can independently edit delivery thresholds, turnover floors, baseline sample floors, scopes, cooldowns and hourly caps in the Mini App or Telegram. Personal rules do not mutate the shared scanner profiles. Database constraints enforce both the 30-minute alert minimum and each built-in profile's lookback range.

## 4. Who receives what

Applies to every registered user, the owner included, except where a line says owner only.

- **By default every user gets alerts for every scanned coin.** A user can switch alerts off, or limit them to coins on their
  watchlists (bot: Settings → "Watchlist only"; Mini App: Account). Users must be active, have accepted the terms and have the
  feature on their tier (free and Pro both include volume-surge and signal alerts).
- **Audience depends on the source's active publication decision** (`vie.market_alert_audience`):
  - provider-approved **third_party_display** (or commercial_use) → every eligible registrant;
  - migration 017 owner-risk acceptance for the exact Binance/Bybit public-kline scope → every eligible registrant;
  - provider-approved **internal_display** only → the owner only;
  - neither → nobody; the event is still recorded.
- The migration 017 path does not change provider terms, provider permission columns or `rights_status`; the rights register
  continues to show Binance terms pending and Bybit written clarification pending. This covers the exact kline collection,
  ticker internal-derivation and kline third-party-display purposes only. It is not a provider licence or legal clearance.
- **S05 signals:** the publication gate requires a separate third-party-display scope for the same source. After migration 017,
  the owner's explicit public-display risk decision satisfies that operational gate; the existing signal fan-out delivers the
  `SHADOW / SIMULATED` lifecycle updates to every eligible registrant without duplicating messages.

## 5. S05 forward-shadow signals

- Strategy: S05 as frozen in `config/s05-real-data-protocol.v1.json`, on closed daily candles of active scanner series. Forward-only:
  the replay window starts at `forward_start_at`; signals are issued only on candles that closed after it. No lookahead.
- `forward_start_at` is set once by the owner (admin website, Market scanner → "Start forward-shadow tracking"). It is the next
  00:00 UTC by the database clock and can never be moved, so the record cannot be chosen with hindsight. It is available after
  the matching private-forward entitlement is provider-approved or has an active migration 017 owner-risk acceptance.
- Every signal and report is labelled **SHADOW / SIMULATED**. Nothing is executed. No profitability claim is made.
- **Costs:** gross unless the deployment sets `VIE_COST_FEE_BPS`, `VIE_COST_HALF_SPREAD_BPS` and `VIE_COST_SLIPPAGE_BPS`. Fee
  assumptions are an owner decision and are not invented here.
- **Engine isolation:** the engine runs under a login that is a member of `vie_engine` (NOLOGIN): it reads the research schema,
  writes only strategy, signal, evaluation, simulation and publication records and its own run log, and has no access to `vie_app`
  (users, chats, alerts) or viewer tokens. Its environment carries no bot token and no product credentials. Timeout 20 minutes,
  256 MB heap, one run at a time (advisory lock), a failed run retried after 60 minutes.
- The engine stays **disabled** until `SPATIUM_ENGINE_DB_USER` and `SPATIUM_ENGINE_DB_PASSWORD` are set (section 6, step 4).
  Volume-surge alerts do not need it.

## 6. Activation and owner risk decision

The owner has directed SPATIUM to run public Binance/Bybit spot and linear-perpetual kline collection and display the resulting
market alerts and SHADOW/SIMULATED signals to every registrant from Nigeria (`NG`), even though the applicable provider terms
have not yet been fully reviewed or clarified.

Migration 017 records that instruction in the append-only `vie.owner_risk_acceptance_events` table and seeds eight kline
entitlements (B1, B4, Y1, Y2 × `private_forward_research` and `third_party_display`) plus four separate
`ticker_24h/internal_derivation` entitlements (B11, B12, Y7, Y8). The ticker scope is used only for internal top-30 market
selection. Ticker quote volume, last price and rank stay internal; neither the public alert payload nor product-role scanner
view exposes them. Public surge messages use kline-derived window turnover and historical baseline only. The runtime requires
both the kline-collection and ticker-derivation decisions before it sends a venue ticker request. The latest, non-revoked owner
event is matched to exact provider/product/dataset/channel/purpose/NG scope. Rollback
removes the operational override but preserves the immutable decision log and pending entitlement records. It does **not**
set `rights_status='approved'`, add a terms document/hash/reviewer, or set a provider permission to `permitted`.

1. **Deploy** (done: production has migrations 001–039; later ones go one approved stage at a time,
   [AUTO-DEPLOY-RELEASE](release/AUTO-DEPLOY-RELEASE.md)). Migration 017 records the NG operating profile and the eight kline plus four ticker-purpose risk decisions. The existing
   `spatium-market-scan` cron runs every 30 seconds; no paid service or uptime ping is used.
2. **Verify ingestion** on the admin website → Market scanner: Binance/Bybit spot and linear-perpetual venues should show
   collection active under the owner-risk decision, market counts increasing, recent closed candles, and no persistent
   errors. Historical 5-minute bars must fill the 7-day baseline window before volume-surge decisions become eligible.
3. **Verify public alert delivery**: a real `vie.volume_surge_events` row must have its matching `vie_app.market_alerts`
   row with audience `public`, fan-out recipients, outbox send and a corresponding message on the owner's normal Telegram
   account. No synthetic or manually fabricated event is to be presented as a real market alert.
4. **S05 engine secret**: the engine is isolated from bot/user credentials and uses a separate login. Confirm
   `SPATIUM_ENGINE_DB_USER=spatium_engine` and `SPATIUM_ENGINE_DB_PASSWORD` are set in the Render service and the
   `spatium-production` GitHub environment secret. Then run the database workflow with `roles-check`, and `roles` with the code it prints
   ([production access](release/PRODUCTION-ACCESS.md#3-the-roles-operation)), to create/re-key that login.
   Never paste the password into chat or source control.
5. **Start forward-shadow tracking** after the daily history has loaded for active markets. The admin Market scanner page starts
   it once at the next 00:00 UTC; it cannot be backdated or moved. Verify a completed row in `vie.scan_engine_runs` and signals
   whose issue times are after `forward_start_at`.
6. **Public access**: market, active/history signal, detail, performance/breakdown, reports, methodology, watchlists and alerts
   are available on Free. The free signal delay is zero in production. User consent, active-account status, Telegram chat
   availability and individual alert opt-outs still apply. Payments and billing remain disabled.

The normal rights workflow remains available for the later formal terms review and provider approvals. Those formal decisions
must be based on the actual current terms or written provider permission; the owner-risk record must never be described as
provider approval.

## 7. Free-tier usage (measured or calculated, not guessed)

- 5-minute working set: 120 markets × 16 days × 288 bars ≈ 552,960 rows; at the prior measured 9-day footprint of 53 MB, the linear estimate is approximately **94 MB** including the primary key. Pruned hourly to `bar_retention_days` (16).
- Daily candles: about 120 markets × 400 days ≈ 48,000 rows, growing slowly as markets enter the top 30. Kept as research records.
- Backups: the 5-minute working set and in-flight requests are excluded from the encrypted backup's data (structure kept), so the
  30 retained encrypted backups do not carry the estimated 94 MB working set each. Verified locally: backup and restore test passed with every check, 105 tables reconciled.
- Requests: at most `max_requests_per_tick` (30) per venue and product per 30-second tick; in steady state about one 5-minute kline
  request per market per 5 minutes plus a ticker list per venue every 6 hours. Responses are read by the database; they are not
  Supabase egress to clients.
- Render: the web service is woken only when alerts, Telegram updates or messages are due, or the engine's daily run is due.
- Supabase Free pausing after a week of inactivity is handled as before (FREE-TIER-DEPLOYMENT.md §3: bot traffic; no backup is scheduled).
  The scanner adds no keep-alive of its own. No paid add-on is used.

## 8. Verification plan (production)

To be completed after activation; nothing below is claimed yet.

- Database: `vie_app.v_scan_venues` shows `collection_rights`, `current_markets` near `active_markets`, `latest_window_end` within
  15 minutes, no persistent errors; `vie.scan_bars` and `vie.market_candles` growing; `vie.scan_log` free of repeated failures.
- Surges: verify all five rule IDs independently (5m, 30m, 1h, 4h, 1d), including sufficient historical samples, a real `vie.volume_surge_events` row when a qualifying condition occurs, its `vie_app.market_alerts` row fanned out with `recipients` > 0, the outbox message sent, and the message received on the owner's normal Telegram account, with values matching the database.
- Signals: an engine run `completed` in `vie.scan_engine_runs`; signals issued only at or after `forward_start_at`; if published,
  the Mini App and bot show them with SHADOW / SIMULATED labels.
- Coverage, latency (bar close → alert received) and failures recorded in this document.

## 9. Tests

- `test/postgres/smoke_016.sql`, `smoke_017.sql` and `smoke_018.sql` (run by `validate-migrations.sh`): rights gates, kline quality, 3× volume-surge detection, public alert audience, revocation, cooldown, staleness,
  audience, dispatch and harvest through a pg_net stand-in, timeouts, delistings, settings validation, web-service role isolation,
  forward start (refused without rights, next 00:00 UTC, never moved), engine due logic and engine role isolation.
- `test/integration/engine.integration.mjs`: the engine child process under a `vie_engine` login on scanner-stored daily candles;
  forward-only issuance, idempotent reruns, owner/public shadow-alert audience checks, and publication through the separate display gate (provider approval or the scoped owner-risk decision).
- `test/integration/admin-web.integration.mjs` AW09: scanner page, owner-only controls, audit, database validation, forward start.
- `test/product/bot-notifications-validation.test.mjs` P-NOT-02b/c: same rule for every user, watchlist opt-in, owner-only
  versus public audience, renderers, and Free-tier parity for every product feature. `test/product/runtime-config.test.mjs` P-CFG-06, P-ENG-01. `test/product/free-tier.test.mjs` P-FREE-05, P-FREE-07.

## 10. Defects found and fixed during Stage 13

- `publicationRefusal` turned "no refusal" (SQL NULL) into "unknown", which would have refused every production publication.
- Scanner series could never be published: the publication gate accepted only the entitlement bound to the series (forward
  research). It now also accepts a separately approved third-party-display entitlement for exactly the same source, passing the
  full entitlement gate; nothing that was refused before (fixtures, archive imports, Binance Vision) becomes publishable.
- Dispatch recorded `now()` while harvest used its own clock, so timeouts could be mis-measured.

## 11. Not done / open

- Source terms are **not verified by engineering**: fetching the exchanges' terms pages was not possible from the build
  environment. The owner's review (section 6) is required before any collection.
- Production activation and Telegram verification (section 8) — pending the owner's rights decisions.
- Phase 2 (OKX, Bitget, KuCoin, Gate.io) starts only after Stage 13 is verified in production.
