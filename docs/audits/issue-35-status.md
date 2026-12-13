# GitHub issue #35: status against the base branch

Issue: "Release blocker: make SPATIUM user-facing market, watchlists, profile settings and volume alerts
functional" (opened 9 Dec 2026, still open). This write-up checks each requirement against
`ccr-2729ab71-ww3aks` @ `e79f12e` and spatium-prod. No product code was changed: the remaining items sit in
`packages/product` and `apps/miniapp`, which the fundamentals session is changing on its own branch.

## A. Market catalogue and watchlists

| Requirement | Status | Evidence |
| --- | --- | --- |
| Market lists scanner instruments even with zero published signals | **Done** | `ProductService.market()` now builds instruments from `marketCatalogue()` (view `vie_app.v_market_catalogue`, migration 020), not from signals. Prod view returns 100 rows. **verified (code read, prod read)** |
| Catalogue is rights-aware and hides ticker-derived ranks | **Done for the catalogue** | The view exposes venue, product, symbol and last collection time only. **verified (code read)** |
| Live prices are separately rights-gated | **Open question** | `market()` fetches public live prices whenever the environment is production or staging and the catalogue is non-empty; no rights check is visible at that call. Whether display of these prices is covered by the owner's risk acceptance for `third_party_display` needs a decision. **owner decision required** |
| Watchlist CRUD in the Mini App | **Done** | Watchlist screen has an editor fed by `/market/instruments`; test `[M10]` covers the payloads. Prod has 0 watchlists, so no real user has used it yet. **verified (code read, prod read)** |
| Watchlist management in the Telegram bot | **Done** | Integration test `[PI15c] Telegram commands can configure volume rules and manage personal watchlists` passes locally. **verified (test)** |

## B. Profile and volume-alert controls

| Requirement | Status | Evidence |
| --- | --- | --- |
| Settings under Profile/Account, removed from Home | **Mostly done** | Home's Explore grid no longer links Settings; the Account screen links to Settings. But the bottom navigation still groups the `settings` screen under the **Home** tab, so opening Settings highlights Home. See the UX audit, U2. **verified (code read)** |
| Per-user volume targets (interval, multiple, cooldown, turnover floor) | **Done** | Migrations 021 and 022; tests `[PI15b]`, `[P-NOT-02d]` pass. **verified (test)** |
| Same controls in Telegram `/settings` | **Done** | `[PI15c]`, `[P-BOT-02c]`. **verified (test)** |
| Burst control so a surge batch cannot flood a chat | **Done, but the cap is high** | Hourly cap of 20 per user holds in prod (the busiest user-hours were exactly 20). Still, 939 volume messages went to 3 users in the last 24 h, about 313 each. **verified (prod read)** Whether 20 an hour is the right default is a product call. **owner decision required** |
| Admin profiles stay global defaults | **Done** | `[PI15b]` asserts user edits do not change scanner rules. **verified (test)** |

## C. Signals, Home and Reports

| Requirement | Status | Evidence |
| --- | --- | --- |
| Home distinguishes "scanner running, awaiting first signal" from "nothing published" | **Done** | Home's empty state says the scanner is preparing coverage and shows Explore. **verified (code read)** |
| Signals and Reports explain the pending state | **Done** | Signals' empty state says the scanner is monitoring markets and that signals appear only when a strategy qualifies, with no placeholders; Reports and Performance say results appear after the first published report. The generic "Nothing published yet" notice only shows when the publication feature flag is off. **verified (code read)** |
| Populate from real forward-only outputs | **Superseded** | S05 is retired, so no S05 publication will come. Prod has 9 signals in `vie.signals`; the last engine run finished 12 Dec 07:54 UTC. What Signals should show now depends on the strategy decision. **owner decision required** |

## D. Acceptance tests

All listed integration areas pass locally after the stale-test repair: 117 of 117 integration tests on Postgres
17. **verified (test)** E2E (`test/e2e`) was not run here. **not attempted**

## Suggested next steps for the SPATIUM build session

1. Move `settings` under the Account tab in `apps/miniapp/src/screens.ts` NAV (one-line change, U2).
2. Decide the live-price rights question before more users join.
3. Decide whether the hourly alert cap should drop (for example to 5) or default to a digest.
