# SPATIUM market-data rights register (v2)

**Product:** SPATIUM (VIE engine) — crypto Spot and linear perpetuals only. **Source of truth:** [`config/market-data-rights-register.v2.json`](../config/market-data-rights-register.v2.json) (this page is generated from it). **Prepared:** 2026-12-01 by engineering as a draft for owner review. **Not legal advice.**

## Status in one paragraph

**No source is approved.** Every Binance API source is `pending_terms_review` (terms not readable from the build environment). Every Bybit source is `pending_written_clarification` (API Terms §6.6/6.7/6.9 as supplied by the owner). The Binance Vision archives are `owner_acceptance_required`: the Vision Dataset Terms v1.0 (26 Aug 2026) were read and permit personal, non-production historical backtesting, but the owner must accept them and record the decision. The signed Binance `leverageBracket` endpoint is `restricted` and excluded. Collection, streams, connectivity probes and feed observation therefore all **refuse** today.

## Intended use (assumption to confirm)

Private, owner-only research: historical retrieval, storage and backtesting, and private forward-shadow observation. No resale, redistribution, customer dashboard, paid signals or commercial use. Purposes requested: `private_historical_research`, `private_forward_research`. Not requested: `internal_derivation`, `internal_display`, `third_party_display`, `commercial_use`.

## Permission-state vocabulary

Register / database permission states: `unknown`, `pending_terms_review`, `pending_written_clarification`, `owner_acceptance_required`, `approved_private_historical_research`, `approved_private_forward_research`, `approved_internal_derivation`, `approved_internal_display`, `approved_third_party_display`, `approved_commercial_use`, `restricted`, `revoked`, `expired`. In PostgreSQL an entitlement row has one **purpose**; `vie.entitlement_register.permission_state` is `approved_<purpose>` only when `rights_status = 'approved'`. Per-permission values: `permitted`, `not_permitted`, `pending_terms_review`, `pending_written_clarification`, `owner_acceptance_required`, `not_assessed`.

## Sources

| ID | Provider / venue / product | Dataset · channel | Endpoint(s) | Purposes requested | State | Implementation |
|---|---|---|---|---|---|---|
| B1-binance-spot-klines-rest | binance · binance · spot | klines · public_rest | GET https://api.binance.com/api/v3/klines<br>GET https://data-api.binance.vision/api/v3/klines (market-data-only host per Binance docs; unverified here) | private_historical_research, private_forward_research | `pending_terms_review` | Collector implemented (PublicCandleClient + CandleCollector); collection refused until an approved entitlement exists. |
| B2-binance-spot-trade-history-rest | binance · binance · spot | trades · public_rest | GET https://api.binance.com/api/v3/aggTrades | private_historical_research | `pending_terms_review` | REST recovery client implemented (PR #7); used only behind an approved mapping. |
| B3-binance-spot-aggtrade-ws | binance · binance · spot | trades · public_websocket_and_rest | wss://stream.binance.com:9443/ws/<symbol>@aggTrade<br>GET https://api.binance.com/api/v3/aggTrades (recovery) | private_forward_research | `pending_terms_review` | Stream client implemented (PR #7); stream stays disabled (no approved mapping). |
| B4-binance-usdm-klines-rest | binance · binance · linear_perpetual | klines · public_rest | GET https://fapi.binance.com/fapi/v1/klines | private_historical_research, private_forward_research | `pending_terms_review` | Collector implemented; refused until approved. Separate host, API and series from Spot. |
| B5-binance-usdm-aggtrade-ws | binance · binance · linear_perpetual | trades · public_websocket_and_rest | wss://fstream.binance.com/ws/<symbol>@aggTrade<br>GET https://fapi.binance.com/fapi/v1/aggTrades (recovery) | private_forward_research | `pending_terms_review` | Stream client implemented (PR #7); disabled. |
| B6-binance-vision-spot-klines-archive | binance-vision · binance · spot | klines · archive_download | https://data.binance.vision/data/spot/{daily|monthly}/klines/{SYMBOL}/{interval}/ | private_historical_research | `owner_acceptance_required` | Archive CSV import implemented (local_import series); requires an approved archive entitlement. |
| B7-binance-vision-futures-klines-archive | binance-vision · binance · linear_perpetual | klines · archive_download | https://data.binance.vision/data/futures/um/{daily|monthly}/klines/{SYMBOL}/{interval}/ | private_historical_research | `owner_acceptance_required` | As B6 (separate series from Spot). |
| B8-binance-vision-trade-archives | binance-vision · binance · spot | trades · archive_download | https://data.binance.vision/data/spot/daily/aggTrades/{SYMBOL}/<br>https://data.binance.vision/data/futures/um/daily/aggTrades/{SYMBOL}/ | — (none: not registered for use) | `owner_acceptance_required` | Not implemented (no trade-archive importer). Listed for a later research phase; no entitlement rows are created. |
| B9-binance-usdm-leverage-bracket | binance · binance · linear_perpetual | risk_limits · public_rest | GET https://fapi.binance.com/fapi/v1/leverageBracket (USER_DATA, signed, API key) | — (none: not registered for use) | `restricted` | EXCLUDED. Signed USER_DATA endpoint; SPATIUM uses no API keys or signatures. The HTTP client refuses this path. Binance perpetual portfolio eligibility stays blocked without an alternative approved public/licensed margin source. |
| B10-binance-usdm-funding-history | binance · binance · linear_perpetual | funding_history · public_rest | GET https://fapi.binance.com/fapi/v1/fundingRate | — (none: not registered for use) | `pending_terms_review` | Not implemented. Perpetual net results stay unavailable (fail closed) without a qualified funding source. |
| Y1-bybit-spot-klines-rest | bybit · bybit · spot | klines · public_rest | GET https://api.bybit.com/v5/market/kline?category=spot | private_historical_research, private_forward_research | `pending_written_clarification` | Collector implemented; real collection disabled pending written clarification. |
| Y2-bybit-linear-klines-rest | bybit · bybit · linear_perpetual | klines · public_rest | GET https://api.bybit.com/v5/market/kline?category=linear | private_historical_research, private_forward_research | `pending_written_clarification` | As Y1. |
| Y3-bybit-spot-publictrade-ws | bybit · bybit · spot | trades · public_websocket_and_rest | wss://stream.bybit.com/v5/public/spot publicTrade.<SYMBOL><br>GET https://api.bybit.com/v5/market/recent-trade?category=spot (recovery) | private_forward_research | `pending_written_clarification` | Stream client implemented (PR #7); stream disabled. |
| Y4-bybit-linear-publictrade-ws | bybit · bybit · linear_perpetual | trades · public_websocket_and_rest | wss://stream.bybit.com/v5/public/linear publicTrade.<SYMBOL><br>GET https://api.bybit.com/v5/market/recent-trade?category=linear (recovery) | private_forward_research | `pending_written_clarification` | As Y3. |
| Y5-bybit-linear-risk-limit | bybit · bybit · linear_perpetual | risk_limits · public_rest | GET https://api.bybit.com/v5/market/risk-limit?category=linear | — (none: not registered for use) | `pending_written_clarification` | Offline payload validator implemented (parseBybitRiskLimits) with synthetic fixtures; no network fetch. Liquidation semantics unverified, so perpetual portfolio eligibility stays off. |
| Y6-bybit-linear-funding-history | bybit · bybit · linear_perpetual | funding_history · public_rest | GET https://api.bybit.com/v5/market/funding/history?category=linear | — (none: not registered for use) | `pending_written_clarification` | Not implemented. |

## Permissions by source

| ID | storage | retention | historicalBacktesting | forwardResearch | internalSignal | derivedData | internalDisplay | thirdPartyDisplay | redistribution | commercialUse | serviceMonitoring |
|---|---|---|---|---|---|---|---|---|---|---|---|
| B1 | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed |
| B2 | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed |
| B3 | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed |
| B4 | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed |
| B5 | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed |
| B6 | ✅ permitted | ✅ permitted | ✅ permitted | ⛔ not permitted | ❓ written clarification | ❓ written clarification | ❓ written clarification | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted |
| B7 | ✅ permitted | ✅ permitted | ✅ permitted | ⛔ not permitted | ❓ written clarification | ❓ written clarification | ❓ written clarification | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted |
| B8 | ✅ permitted | ✅ permitted | ✅ permitted | ⛔ not permitted | — not assessed | — not assessed | — not assessed | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted | — not assessed |
| B9 | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted | ⛔ not permitted |
| B10 | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed | — not assessed |
| Y1 | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ⛔ not permitted |
| Y2 | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ⛔ not permitted |
| Y3 | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ⛔ not permitted |
| Y4 | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ⛔ not permitted |
| Y5 | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ⛔ not permitted |
| Y6 | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ❓ written clarification | ⛔ not permitted |

## Source-specific restrictions

- **B1-binance-spot-klines-rest**: The Binance Vision Dataset Terms do not govern this API; it needs its own review.
- **B6-binance-vision-spot-klines-archive**: Personal, non-production historical backtesting only (cl. 4.1). Never live/forward ingestion, forward production signals, customer-facing publication, commercial services, paid signals or third-party redistribution (cl. 3.4, 4.2-4.4). Enforced in PostgreSQL: provider_entitlements_vision_scope, series_publication_refusal (archive and Vision provenance never publishable).
- **B9-binance-usdm-leverage-bracket**: Never implemented or called.
- **Y1-bybit-spot-klines-rest**: No API availability/latency/performance monitoring or benchmarking without written permission (API Terms 6.6 as supplied). No repackaging/resale (6.7) or commercial exploitation (6.9).

### Binance Vision (B6–B8)

Vision Dataset Terms v1.0 (last updated 2026-08-26; NEST EXCHANGE LIMITED (ADGM), referred to as Binance), read 2026-12-01 from the binance-public-data repository. Key clauses: CC BY-NC-SA 4.0 (3.1–3.2); commercial licensing excluded (3.4); permitted non-commercial uses include *algorithmic historical backtesting for purely personal non-production research* (4.1); no live proprietary trading, automated commercial order generation or paid signal distribution (4.2); no commercial exploitation of datasets or derived real-time/historical feeds (4.3); no commercial products, trading bots, paid newsletters (4.4); attribution and NC-SA for redistributed derivatives (4.5); rate limits, no circumvention (7.1–7.3). These restrictions are **not** generalised to Binance's live REST/WebSocket APIs, which need their own review (B1–B5, B10).

Enforcement: `provider_entitlements_vision_scope` (Vision rows can only be `archive_download` + `private_historical_research`, with forward, third-party, redistribution and commercial permissions `not_permitted`); `candle_series_archive_historical` (archive series are never forward series); `series_publication_refusal` (archive imports and Vision provenance are never publishable); `guardDataClass` (production publication refuses `local_import`).

### Bybit (Y1–Y6)

API Terms clauses **as supplied by the owner** (engineering could not read the PDF): §6.6 restricts using/accessing the API or Service Data to monitor availability, performance or functionality or for similar benchmarking; §6.7 restricts repackaging and resale; §6.9 restricts commercial exploitation. Consequences in SPATIUM: no Bybit real-data collection; no Bybit connectivity probe, latency/uptime measurement, API benchmark or forward feed-quality observation without `service_monitoring_permission = permitted` **and** a recorded written clarification reference (`activityRefusal`); no automated benchmarking job exists. Whether internal data-integrity control differs from prohibited monitoring is treated as **unsettled** (INQ-BYBIT-API-001 Q4).

### Margin tiers

Binance `GET /fapi/v1/leverageBracket` is a signed USER_DATA endpoint (API key) — excluded, refused by the HTTP guard. Bybit `GET /v5/market/risk-limit` is public, but its use is pending the API-terms clarification; only an offline exact validator exists. See [`config/cost-and-margin-source-register.v1.json`](../config/cost-and-margin-source-register.v1.json).

## Documents

| Document | Status | Version / date | URL |
|---|---|---|---|
| Binance Terms of Use | `not_retrieved` |   | https://www.binance.com/en/terms |
| Binance API terms / market-data terms (exact title to be confirmed) | `not_retrieved` |   | https://www.binance.com/en/terms-api (candidate; unverified) |
| Binance Spot API documentation (incl. data-api.binance.vision market-data-only domain) | `not_retrieved` |   | https://developers.binance.com/docs/binance-spot-api-docs |
| BINANCE VISION DATASET TERMS | `retrieved` | 1.0 2026-08-26 | https://github.com/binance/binance-public-data/blob/master/TERMS_AND_CONDITIONS.md |
| Bybit Terms of Service | `not_retrieved` |   | https://www.bybit.com/en/terms-service/ |
| Bybit API Terms and Conditions | `owner_supplied_excerpt_only` |   | https://www.bybit.com/common-static/compliance/legal/BYBIT/df1923006718fbba8ba70d7d762b9866.pdf |
| Bybit V5 API documentation | `not_retrieved` |   | https://bybit-exchange.github.io/docs/v5/intro |
| Binance USDⓈ-M Futures market-data REST API | `not_retrieved` |   | https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api |
| Binance Spot — Market Data Only (data-api.binance.vision) | `not_retrieved` |   | https://developers.binance.com/docs/binance-spot-api-docs/faqs/market_data_only |
| Bybit V5 Get Risk Limit | `not_retrieved` |   | https://bybit-exchange.github.io/docs/v5/market/risk-limit |

## Evidence limitations

- On 2026-12-01 the build environment's network policy blocked www.binance.com, developers.binance.com, data.binance.vision, www.bybit.com and bybit-exchange.github.io (DNS refused for the page-reading tool; HTTP proxy refusal for curl). The owner declined a network change for this session.
- Only the Binance Vision Dataset Terms were retrieved (from github.com/binance/binance-public-data). Every other source's terms are unread and their permissions are not assessed.
- No status below is an approval. An HTTP 200 from an endpoint is never a licence.
- Bybit API Terms clauses 6.6, 6.7 and 6.9 are recorded from the owner's brief, not from a copy read by engineering.
- No source is approved. Every collection, stream and assessment command refuses until a matching approved entitlement is recorded by the owner.

## Stage 13: purposes requested for the live scanner

On the owner's Stage 13 instruction (December 2026) the klines sources B1, B4, Y1 and Y2 also request `internal_display`
(owner-only alerts) and `third_party_display` (free alerts and research signals to registered Telegram users). These are requests,
not approvals: every state above is unchanged, and alerts go to users only for a source whose `third_party_display` entitlement the
owner approves after reading the terms (or obtaining written permission).

In production the commands below run through the **`SPATIUM market-data rights`** GitHub workflow (manual dispatch, environment
`spatium-production`, database owner connection, every decision attributed to `gh-<GitHub user>` with a link to the run). Step by
step: [VIE-010 §6](VIE-010-LIVE-MARKET-SCANNING.md#6-activation--owner-steps).

## Owner risk acceptance (migration 017, 9 December 2026)

The owner instructed engineering to approve third-party display and put the scanner live without waiting for a terms review,
and chose to accept the risk personally (operating territory **NG**). Engineering would not record that as a terms review: the
database's approval rule (reviewer, terms read, retrieval time, permission found in the terms) exists so that an approval never
claims a review that did not happen. Migration 017 therefore adds a separate, explicit **approval basis**:

- `approval_basis = 'owner_risk_acceptance'` approves one entitlement on the owner's written statement, with who accepted the risk,
  when, a review date (at most 366 days) and the link to the workflow run that recorded it. The terms fields stay as they were (empty
  where nothing was read); the review notes say "provider terms NOT reviewed". The permission columns on such a row record the
  owner's operating decision, **not** what the provider's terms say.
- Only the scanner's public kline sources (Binance or Bybit, `klines`, `public_rest`) and only `private_forward_research`,
  `internal_display` and `third_party_display`. Redistribution of raw data and commercial use can never be permitted on this basis.
- Only the database owner can record it (`vie.accept_owner_risk`, via the rights workflow command `accept-risk`); not the web
  service, not the engine.
- The register view (`approval_basis` column), `rights:list` and the admin website's Market scanner page ("owner risk accepted ·
  terms not reviewed") show the basis.
- Revocation is unchanged (`revoke`). A later approval with `decide` after a real terms review replaces the basis with
  `terms_review` and clears the risk record (history keeps both).

Risks the owner accepted, as engineering understands them (not verified against current terms): the exchanges' API terms may
restrict showing their market data, or products derived from it, to third parties without consent; Bybit §6.7/6.9 (as supplied by
the owner) restrict repackaging, resale and commercial exploitation. SPATIUM sends derived alerts and research signals, not raw data,
and charges nothing while commercial release is locked, but that does not establish that the terms permit it. The lowest-risk path
remains written permission from each exchange (drafted inquiries below); the review date forces the decision to be revisited.

## Operator workflow

1. `rights:operating-profile --territory <CC> --location-label <text> --location-kind owner_local|cloud_region` — where SPATIUM runs (entitlements must match its territory).
2. `rights:sync-register --file config/market-data-rights-register.v2.json --territory <CC>` — records every requested source × purpose with its **current** state; never approves; idempotent.
3. `rights:record-terms-review` — after reading the current terms: document title/version, retrieval time, SHA-256 of the copy read, resulting state and permissions.
4. `rights:record-clarification` — reference to the provider's written answer (stored by the owner).
5. `rights:decide --status approved ...` — owner decision; the database refuses it without reviewer, retrieved terms, review date, storage and the purpose-specific permission.
6. `rights:accept-risk --entitlement-id <id> --owner <name> --statement <text> --review-due-days <n> --evidence-uri <uri>` — owner risk acceptance (migration 017; scanner sources only; recorded as "terms not reviewed").
7. `rights:revoke` — revokes and disables every series using the entitlement; later writes are refused at write time.
8. `rights:list` / `rights:show` / `rights:history` / `rights:check --series-id` / `rights:activity`.

Provider questions drafted (not sent): [INQ-BINANCE-API-001](provider-inquiries/INQ-BINANCE-API-001.md), [INQ-BINANCE-VISION-001](provider-inquiries/INQ-BINANCE-VISION-001.md), [INQ-BYBIT-API-001](provider-inquiries/INQ-BYBIT-API-001.md).

