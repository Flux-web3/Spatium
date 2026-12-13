# VIE-010 — Stage 13: live market scanning, volume-surge alerts and forward-shadow signals

**Status (9 December 2026):** implemented and tested locally on branch `ccr-ede86787-r7nszy`. **Not activated.** Nothing collects
market data in production until the owner records a terms review and an approval for each source (section 6). Until then the
scanner runs, finds no approved source, sends no request to any exchange and queues no alert.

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
  Stablecoins, leveraged tokens and dated futures are excluded.
- **Closed candles only.** A kline is stored only once its close time has passed by the response time; unclosed, malformed or
  inconsistent rows (high below low, non-positive prices, misaligned open times) are refused and logged, never stored.
- **Normalised quote turnover:** Binance `quoteAssetVolume`, Bybit `turnover`, in USDT.
- **Rights at write time:** every 5-minute bar insert re-checks the forward-research entitlement (trigger `vie.scan_bars_rights_gate`).
  Expiry or revocation stops collection immediately.
- **Rate limits and health:** per venue and product: request cap per tick, HTTP 429 back-off honouring `Retry-After` (418 IP ban: 30 minutes),
  `X-MBX-USED-WEIGHT-1M` recorded, consecutive-failure back-off, a request with no response after three minutes counts as failed,
  a delisted symbol (HTTP 400) stops that market only. Status per venue is on the admin website (section 5).
- **Freshness:** data older than `max_age_minutes` (default 15) is never evaluated as current; a market whose baseline is incomplete
  produces no decision.

## 3. Volume-surge alerts

Separate from the 14-class VIE-006 anomaly engine.

- Window: rolling 60 minutes of closed 5-minute bars (`window_minutes`).
- Baseline: the same UTC hour on each of the previous 7 days (`baseline_days`), averaged; at least `min_baseline_turnover` (default 50,000 USDT).
- **3× = alert, 5× = high severity** (`alert_multiple`, `high_multiple`).
- Cooldown: one alert per market per 120 minutes (`cooldown_minutes`).
- Events are append-only (`vie.volume_surge_events`).
- Message (one per user): market and venue, turnover and its UTC window, usual turnover for that hour, multiple, price move with
  open and close, detection time, and "Market-data alert only: not a trading signal and not financial advice."
- Alerts older than 20 minutes when the web service wakes are not sent (they would no longer be current).

All thresholds are owner-editable on the admin website; the database's CHECK constraints refuse invalid combinations.

## 4. Who receives what

Applies to every registered user, the owner included, except where a line says owner only.

- **By default every user gets alerts for every scanned coin.** A user can switch alerts off, or limit them to coins on their
  watchlists (bot: Settings → "Watchlist only"; Mini App: Account). Users must be active, have accepted the terms and have the
  feature on their tier (free and Pro both include volume-surge and signal alerts).
- **Audience depends on recorded rights, per venue and product** (`vie.market_alert_audience`):
  - approved **third_party_display** (or commercial_use) entitlement → every user;
  - approved **internal_display** only → the owner only;
  - neither → nobody; the event is still recorded.
- **S05 signals:** where the source permits third-party display the engine publishes them (`vie_pub`) and the existing signal fan-out
  sends lifecycle alerts to every user. Where only internal display is approved, the owner receives "SHADOW / SIMULATED — owner-only
  research output" alerts. A signal is never sent twice.

## 5. S05 forward-shadow signals

- Strategy: S05 as frozen in `config/s05-real-data-protocol.v1.json`, on closed daily candles of active scanner series. Forward-only:
  the replay window starts at `forward_start_at`; signals are issued only on candles that closed after it. No lookahead.
- `forward_start_at` is set once by the owner (admin website, Market scanner → "Start forward-shadow tracking"). It is the next
  00:00 UTC by the database clock and can never be moved, so the record cannot be chosen with hindsight. It is refused until a
  forward-research entitlement is approved.
- Every signal and report is labelled **SHADOW / SIMULATED**. Nothing is executed. No profitability claim is made.
- **Costs:** gross unless the deployment sets `VIE_COST_FEE_BPS`, `VIE_COST_HALF_SPREAD_BPS` and `VIE_COST_SLIPPAGE_BPS`. Fee
  assumptions are an owner decision and are not invented here.
- **Engine isolation:** the engine runs under a login that is a member of `vie_engine` (NOLOGIN): it reads the research schema,
  writes only strategy, signal, evaluation, simulation and publication records and its own run log, and has no access to `vie_app`
  (users, chats, alerts) or viewer tokens. Its environment carries no bot token and no product credentials. Timeout 20 minutes,
  256 MB heap, one run at a time (advisory lock), a failed run retried after 60 minutes.
- The engine stays **disabled** until `SPATIUM_ENGINE_DB_USER` and `SPATIUM_ENGINE_DB_PASSWORD` are set (section 6, step 4).
  Volume-surge alerts do not need it.

## 6. Activation — owner steps

Nothing below can be done by engineering on the owner's behalf: the terms review and the approval are the owner's decisions,
and the approval records must carry the document actually read.

1. **Deploy** (engineering): merge, run the `SPATIUM database` workflow with `migrate` (applies migration 016 and the cron jobs),
   Render deploys after CI passes.
2. **Read the current terms** for each source you want to use: Binance Terms of Use and API terms (Spot and USDⓈ-M futures market
   data), Bybit Terms of Service and API terms. Check storage, retention, forward research, internal display and third-party
   display (showing derived alerts and signals to your users). Bybit additionally needs the written clarification recorded in
   `docs/provider-inquiries/INQ-BYBIT-API-001.md`. Keep a copy and its SHA-256.
3. **Record the decisions** with the `SPATIUM market-data rights` GitHub workflow (Actions → "SPATIUM market-data rights
   (production)" → Run workflow). No shell and no secret is typed anywhere:
   1. `operating-profile` — territory (country code) and a location label (e.g. "Render Frankfurt + Supabase eu-central-1").
   2. `sync-register` — same territory. Records B1, B4, Y1 and Y2 for `private_forward_research`, `internal_display` and
      `third_party_display` as pending. Approves nothing.
   3. `list` — note the entitlement ids.
   4. `record-terms-review` per entitlement — reviewer, `terms` as `title@version|retrieved-at|sha256`, the permissions you found.
   5. `decide` with `status: approved` only where the terms permit that purpose — the database refuses an approval without
      reviewer, terms document, retrieval time, review date, storage and the purpose permission. Use `restricted`/`rejected`
      otherwise. Approve `third_party_display` only if the terms permit showing derived data to your users, or you have written
      permission; otherwise approve `internal_display` and alerts stay owner-only.
   Within 30 seconds of the first approved forward-research entitlement the scanner starts (admin website → Market scanner).
4. **Engine secret** (for S05 signals): generate a long random password and store it in two places only:
   GitHub → Settings → Environments → `spatium-production` → secret `SPATIUM_ENGINE_DB_PASSWORD`; Render → the web service →
   Environment → `SPATIUM_ENGINE_DB_PASSWORD` (and `SPATIUM_ENGINE_DB_USER` = `spatium_engine`). Then run `SPATIUM database` →
   `migrate` once more to create the login. Never paste it into chat.
5. **Start forward-shadow tracking** on the admin website once daily history has been collected for the scanned markets (the
   Market scanner page shows daily series and the latest daily candle).
6. **Verify on your own Telegram account** (section 8).

**What was actually done (9 December 2026).** The owner chose not to wait for the terms review: "approve third party display and
let everything go live", recorded as an **owner risk acceptance** (migration 017; see
[MARKET-DATA-RIGHTS-REGISTER.md](MARKET-DATA-RIGHTS-REGISTER.md#owner-risk-acceptance-migration-017-9-december-2026)), territory NG.
Steps 3.1–3.3 run as above; instead of 3.4–3.5 each scanner entitlement is approved with the workflow command `accept-risk`
(reviewer = the owner, note = the owner's risk statement, review date in days). The records say "provider terms NOT reviewed".

## 7. Free-tier usage (measured or calculated, not guessed)

- 5-minute working set: 120 markets × 9 days × 288 bars ≈ 311,000 rows ≈ **53 MB** including the primary key (measured on PostgreSQL 16
  with representative values). Pruned hourly to `bar_retention_days` (9).
- Daily candles: about 120 markets × 400 days ≈ 48,000 rows, growing slowly as markets enter the top 30. Kept as research records.
- Backups: the 5-minute working set and in-flight requests are excluded from the daily backup's data (structure kept), so the
  30 retained encrypted backups do not carry 53 MB each. Verified locally: backup and restore test passed with every check, 105 tables reconciled.
- Requests: at most `max_requests_per_tick` (30) per venue and product per 30-second tick; in steady state about one 5-minute kline
  request per market per 5 minutes plus a ticker list per venue every 6 hours. Responses are read by the database; they are not
  Supabase egress to clients.
- Render: the web service is woken only when alerts, Telegram updates or messages are due, or the engine's daily run is due.
- Supabase Free pausing after a week of inactivity is handled as before (FREE-TIER-DEPLOYMENT.md §3: bot traffic and the daily backup).
  The scanner adds no keep-alive of its own. No paid add-on is used.

## 8. Verification plan (production)

To be completed after activation; nothing below is claimed yet.

- Database: `vie_app.v_scan_venues` shows `collection_rights`, `current_markets` near `active_markets`, `latest_window_end` within
  15 minutes, no persistent errors; `vie.scan_bars` and `vie.market_candles` growing; `vie.scan_log` free of repeated failures.
- Surges: a real `vie.volume_surge_events` row, its `vie_app.market_alerts` row fanned out with `recipients` > 0, the outbox
  message sent, and the message received on the owner's normal Telegram account, with values matching the database.
- Signals: an engine run `completed` in `vie.scan_engine_runs`; signals issued only at or after `forward_start_at`; if published,
  the Mini App and bot show them with SHADOW / SIMULATED labels.
- Coverage, latency (bar close → alert received) and failures recorded in this document.

## 9. Tests

- `test/postgres/smoke_016.sql` (run by `validate-migrations.sh`): rights gates, kline quality, detection, cooldown, staleness,
  audience, dispatch and harvest through a pg_net stand-in, timeouts, delistings, settings validation, web-service role isolation,
  forward start (refused without rights, next 00:00 UTC, never moved), engine due logic and engine role isolation.
- `test/integration/engine.integration.mjs`: the engine child process under a `vie_engine` login on scanner-stored daily candles;
  forward-only issuance, idempotent reruns, owner-only shadow alerts, publication only after third-party-display approval.
- `test/integration/admin-web.integration.mjs` AW09: scanner page, owner-only controls, audit, database validation, forward start.
- `test/product/bot-notifications-validation.test.mjs` P-NOT-02b/c: same rule for every user, watchlist opt-in, owner-only
  audience, renderers. `test/product/runtime-config.test.mjs` P-CFG-06, P-ENG-01. `test/product/free-tier.test.mjs` P-FREE-05, P-FREE-07.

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
