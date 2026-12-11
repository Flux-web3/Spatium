# SPATIUM market-data rights register (v2)

**Product:** SPATIUM (VIE engine) — crypto Spot and linear perpetuals only. **Source of truth:** [`config/market-data-rights-register.v2.json`](../config/market-data-rights-register.v2.json) (this page is generated from it). **Prepared:** 2026-12-10 by engineering as a draft for owner review. **Not legal advice.**

## Status in one paragraph

**Formal provider approval count remains zero.** Binance API sources remain pending terms review; the current Binance API/market-data terms have not been entered as reviewed evidence. Bybit sources remain pending written clarification; the API Terms excerpts were supplied by the owner and the current PDF has not been retrieved or answered in writing. This is distinct from the owner’s operational test decision below. Binance Vision archives remain personal, non-production historical research only. The signed Binance leverageBracket endpoint remains restricted and excluded.

**Separate owner operational-risk decision (migration 017):** the owner has instructed SPATIUM to collect Binance and Bybit public REST Spot and linear-perpetual klines, display derived volume-surge alerts and SHADOW/SIMULATED signals to every registrant, and retrieve 24-hour ticker metadata solely for internal top-30 market-universe derivation from territory NG. This decision is append-only, auditable and independently revocable in vie.owner_risk_acceptance_events; it is not provider approval or a licence. For B1, B4, Y1 and Y2, migration 017 creates eight purpose-specific records: collection (private_forward_research) and public display (third_party_display). For B11, B12, Y7 and Y8 it creates four separate ticker_24h records for internal_derivation only. Provider rights_status remains pending; terms/evidence fields remain absent; all provider permission fields remain not_assessed. Ticker payloads, ticker-derived quote volume, last price and rank are not republished; the product role cannot query the raw scanner-market view, and public surge payloads contain only kline-derived window turnover/baseline data. The Bybit public signal path is included in this owner-directed test scope. Other datasets, channels, venues, endpoints and purposes remain outside the override.

## Intended use (assumption to confirm)

SPATIUM is configured for a public equal-Free test release: public registration; crypto Spot and linear-perpetual market overview; active/history SHADOW/SIMULATED signals; lifecycle; analytics breakdowns and reports; and Telegram volume/signal alerts. Migration 017 covers Binance and Bybit public REST klines for Spot and linear perpetuals, separately for collection (private_forward_research) and derived public display (third_party_display), plus 24-hour ticker metadata for internal_derivation used only to select the top-30 market universe. Ticker payloads are not publicly redistributed. Active signals have zero Free delay. Payments, Stars invoices, trials, coupon redemption, subscriptions and billing remain disabled. No raw exchange account data or order execution is used.

## Permission-state vocabulary

Register / database permission states: `unknown`, `pending_terms_review`, `pending_written_clarification`, `owner_acceptance_required`, `owner_risk_accepted_pending_provider_review`, `approved_private_historical_research`, `approved_private_forward_research`, `approved_internal_derivation`, `approved_internal_display`, `approved_third_party_display`, `approved_commercial_use`, `restricted`, `revoked`, `expired`. In PostgreSQL an entitlement row has one **purpose**; `vie.entitlement_register.permission_state` is `approved_<purpose>` only when `rights_status = 'approved'`. Per-permission values: `permitted`, `not_permitted`, `pending_terms_review`, `pending_written_clarification`, `owner_acceptance_required`, `not_assessed`.

## Sources

| ID | Provider / venue / product | Dataset · channel | Endpoint(s) | Purposes requested | State | Implementation |
|---|---|---|---|---|---|---|
| B1-binance-spot-klines-rest | binance · binance · spot | klines · public_rest | GET https://api.binance.com/api/v3/klines<br>GET https://data-api.binance.vision/api/v3/klines (market-data-only host per Binance docs; unverified here) | private_historical_research, private_forward_research, third_party_display | `pending_terms_review` | Collector implemented; migration 017 adds the owner-authorized public Spot test scope for collection and derived third-party display after production migration. |
| B2-binance-spot-trade-history-rest | binance · binance · spot | trades · public_rest | GET https://api.binance.com/api/v3/aggTrades | private_historical_research | `pending_terms_review` | REST recovery client implemented (PR #7); used only behind an approved mapping. |
| B3-binance-spot-aggtrade-ws | binance · binance · spot | trades · public_websocket_and_rest | wss://stream.binance.com:9443/ws/<symbol>@aggTrade<br>GET https://api.binance.com/api/v3/aggTrades (recovery) | private_forward_research | `pending_terms_review` | Stream client implemented (PR #7); stream stays disabled (no approved mapping). |
| B4-binance-usdm-klines-rest | binance · binance · linear_perpetual | klines · public_rest | GET https://fapi.binance.com/fapi/v1/klines | private_historical_research, private_forward_research, third_party_display | `pending_terms_review` | Collector implemented; migration 017 adds the owner-authorized public linear-perpetual test scope after production migration. Separate host, API and series from Spot. |
| B5-binance-usdm-aggtrade-ws | binance · binance · linear_perpetual | trades · public_websocket_and_rest | wss://fstream.binance.com/ws/<symbol>@aggTrade<br>GET https://fapi.binance.com/fapi/v1/aggTrades (recovery) | private_forward_research | `pending_terms_review` | Stream client implemented (PR #7); disabled. |
| B6-binance-vision-spot-klines-archive | binance-vision · binance · spot | klines · archive_download | https://data.binance.vision/data/spot/{daily|monthly}/klines/{SYMBOL}/{interval}/ | private_historical_research | `owner_acceptance_required` | Archive CSV import implemented (local_import series); requires an approved archive entitlement. |
| B7-binance-vision-futures-klines-archive | binance-vision · binance · linear_perpetual | klines · archive_download | https://data.binance.vision/data/futures/um/{daily|monthly}/klines/{SYMBOL}/{interval}/ | private_historical_research | `owner_acceptance_required` | As B6 (separate series from Spot). |
| CDD1-cryptodatadownload-binance-spot-klines | cryptodatadownload · binance · spot | klines · archive_download | API `/v1/data/ohlc/binance/spot/` (Token auth); free website CSV route is separate | private_historical_research | `pending_written_clarification` | $79.99/month API plan advertises a 'Personal commercial license'; clarify scope for SPATIUM company/product use, historical backtesting, derived signals, retention and upstream Binance rights. Free website CSV terms remain non-commercial. API importer/backfill implemented; no data fetched. |
| CDD2-cryptodatadownload-binance-usdm-klines | cryptodatadownload · binance · linear_perpetual | klines · archive_download | API `/v1/data/ohlc/binance/futures/um/` (Token auth); free website CSV route is separate | private_historical_research | `pending_written_clarification` | API catalog lists UM OHLCV as Premium; verify the $79.99 plan's coverage/entitlement and clarify commercial product use, derived signals, retention and upstream Binance rights. COIN-M excluded. API importer/backfill implemented; no data fetched. |
| B8-binance-vision-trade-archives | binance-vision · binance · spot | trades · archive_download | https://data.binance.vision/data/spot/daily/aggTrades/{SYMBOL}/<br>https://data.binance.vision/data/futures/um/daily/aggTrades/{SYMBOL}/ | — (none: not registered for use) | `owner_acceptance_required` | Not implemented (no trade-archive importer). Listed for a later research phase; no entitlement rows are created. |
| B9-binance-usdm-leverage-bracket | binance · binance · linear_perpetual | risk_limits · public_rest | GET https://fapi.binance.com/fapi/v1/leverageBracket (USER_DATA, signed, API key) | — (none: not registered for use) | `restricted` | EXCLUDED. Signed USER_DATA endpoint; SPATIUM uses no API keys or signatures. The HTTP client refuses this path. Binance perpetual portfolio eligibility stays blocked without an alternative approved public/licensed margin source. |
| B10-binance-usdm-funding-history | binance · binance · linear_perpetual | funding_history · public_rest | GET https://fapi.binance.com/fapi/v1/fundingRate | — (none: not registered for use) | `pending_terms_review` | Not implemented. Perpetual net results stay unavailable (fail closed) without a qualified funding source. |
| B11-binance-spot-tickers-rest | binance · binance · spot | ticker_24h · public_rest | GET https://api.binance.com/api/v3/ticker/24hr | internal_derivation | `pending_terms_review` | Required only to rank the top-30 USDT Spot universe; migration 017 records owner-risk acceptance for internal derivation only, not provider approval. |
| B12-binance-usdm-tickers-rest | binance · binance · linear_perpetual | ticker_24h · public_rest | GET https://fapi.binance.com/fapi/v1/ticker/24hr | internal_derivation | `pending_terms_review` | Required only to rank the top-30 USDT linear-perpetual universe; migration 017 records owner-risk acceptance for internal derivation only, not provider approval. |
| Y1-bybit-spot-klines-rest | bybit · bybit · spot | klines · public_rest | GET https://api.bybit.com/v5/market/kline?category=spot | private_historical_research, private_forward_research, third_party_display | `pending_written_clarification` | Native Kline collector/backfill implemented (max 1,000 rows/page). Spot inception is later than S05's frozen earliest date; actual per-symbol coverage must be qualified. Migration 017 owner-risk scope does not equal provider permission. |
| Y2-bybit-linear-klines-rest | bybit · bybit · linear_perpetual | klines · public_rest | GET https://api.bybit.com/v5/market/kline?category=linear | private_historical_research, private_forward_research, third_party_display | `pending_written_clarification` | Native Kline collector/backfill implemented (max 1,000 rows/page), primary Bybit linear OHLCV route. Per-symbol history and gaps still need qualification; owner-risk scope is not provider permission. |
| Y3-bybit-spot-publictrade-ws | bybit · bybit · spot | trades · public_websocket_and_rest | wss://stream.bybit.com/v5/public/spot publicTrade.<SYMBOL><br>GET https://api.bybit.com/v5/market/recent-trade?category=spot (recovery) | private_forward_research | `pending_written_clarification` | Stream client implemented (PR #7); stream disabled. |
| Y4-bybit-linear-publictrade-ws | bybit · bybit · linear_perpetual | trades · public_websocket_and_rest | wss://stream.bybit.com/v5/public/linear publicTrade.<SYMBOL><br>GET https://api.bybit.com/v5/market/recent-trade?category=linear (recovery) | private_forward_research | `pending_written_clarification` | As Y3. |
| Y5-bybit-linear-risk-limit | bybit · bybit · linear_perpetual | risk_limits · public_rest | GET https://api.bybit.com/v5/market/risk-limit?category=linear | — (none: not registered for use) | `pending_written_clarification` | Offline payload validator implemented (parseBybitRiskLimits) with synthetic fixtures; no network fetch. Liquidation semantics unverified, so perpetual portfolio eligibility stays off. |
| Y6-bybit-linear-funding-history | bybit · bybit · linear_perpetual | funding_history · public_rest | GET https://api.bybit.com/v5/market/funding/history?category=linear | private_historical_research | `pending_written_clarification` | Historical backfill requires this approval plus Y11's separate metadata approval; research requires fresh interval metadata, complete boundary rates, exact observed cadence, no conflicts and full provenance. |
| Y7-bybit-spot-tickers-rest | bybit · bybit · spot | ticker_24h · public_rest | GET https://api.bybit.com/v5/market/tickers?category=spot | internal_derivation | `pending_written_clarification` | Required only to rank the top-30 USDT Spot universe; migration 017 records owner-risk acceptance for internal derivation only, not provider approval. |
| Y8-bybit-linear-tickers-rest | bybit · bybit · linear_perpetual | ticker_24h · public_rest | GET https://api.bybit.com/v5/market/tickers?category=linear | internal_derivation | `pending_written_clarification` | Required only to rank the top-30 USDT linear-perpetual universe; migration 017 records owner-risk acceptance for internal derivation only, not provider approval. |
| Y9-bybit-spot-publictrade-archive | bybit-public-trades · bybit · spot | trades · archive_download | https://public.bybit.com/spot/{SYMBOL}/{SYMBOL}_{YYYY-MM-DD}.csv.gz | private_historical_research | `pending_written_clarification` | Streaming gzip downloader, parser, OHLCV reconstruction, local compressed-file SHA-256 provenance/gzip CRC and dataset-specific rights gate implemented (no official archive checksum sidecar). Secondary reconciliation path only; archive coverage starts too late for S05 Spot. |
| Y10-bybit-linear-publictrade-archive | bybit-public-trades · bybit · linear_perpetual | trades · archive_download | https://public.bybit.com/trading/{SYMBOL}/{SYMBOL}{YYYY-MM-DD}.csv.gz | private_historical_research | `pending_written_clarification` | Streaming gzip downloader, parser, OHLCV reconstruction, local compressed-file SHA-256 provenance/gzip CRC and dataset-specific rights gate implemented (no official archive checksum sidecar). Separate from native Klines; use for reconciliation only until qualified. |

| Y11-bybit-linear-instrument-metadata | bybit · bybit · linear_perpetual | instrument_metadata · public_rest | GET https://api.bybit.com/v5/market/instruments-info?category=linear | private_historical_research | `pending_written_clarification` | Parser stores launchTime/fundingInterval; backfill and replay preflight this scope separately from Y6. Metadata must be ≤7 days old; current interval does not prove historical changes. |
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

The API Terms clauses 6.6, 6.7 and 6.9 are owner-supplied excerpts; engineering has not retrieved the current PDF. They raise unresolved restrictions around API monitoring, repackaging/resale and commercial exploitation. Under migration 017 the owner has instructed SPATIUM to include Bybit public Spot and linear-perpetual kline collection and derived public signal/alert display for production testing. This owner-risk decision is not a provider licence, consent or approval; provider permission fields remain not_assessed. No raw Service Data resale/repackaging, paid signals or commercial use are in product scope. Do not add API uptime/latency benchmarking or provider monitoring; keep service_monitoring_permission unassessed and the clarification request open. If Bybit sends a restriction or takedown instruction, record it and use the immediate revocation control.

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
- Formal provider approvals remain zero. Migration 017's owner-risk override activates only the requested Binance/Bybit public REST kline collection and third-party-display scopes for the production test. It does not enable other sources, raw-data resale, WebSocket trade streams, risk-limit/funding datasets or provider monitoring.

## Stage 13/14: purposes requested for the live scanner

The current owner instruction selects private_forward_research for live kline collection, third_party_display for derived volume-surge alerts and SHADOW/SIMULATED signals to every registrant, and internal_derivation for 24-hour ticker metadata used only to rank/select the market universe. These three purposes are recorded separately and revocable through migration 017. Provider status remains pending and no provider approval is asserted. The earlier owner-only display scope is not required for this launch; public Bybit signals are explicitly included.

In production the commands below run through the **`SPATIUM market-data rights`** GitHub workflow (manual dispatch, environment
`spatium-production`, database owner connection, every decision attributed to `gh-<GitHub user>` with a link to the run). Step by
step: [VIE-010 §6](VIE-010-LIVE-MARKET-SCANNING.md#6-activation--owner-steps).

## Operator workflow

1. `rights:operating-profile --territory <CC> --location-label <text> --location-kind owner_local|cloud_region` — where SPATIUM runs (entitlements must match its territory).
2. `rights:sync-register --file config/market-data-rights-register.v2.json --territory <CC>` — records every requested source × purpose with its **current** state; never approves; idempotent.
3. `rights:record-terms-review` — after reading the current terms: document title/version, retrieval time, SHA-256 of the copy read, resulting state and permissions.
4. `rights:record-clarification` — reference to the provider's written answer (stored by the owner).
5. `rights:decide --status approved ...` — owner decision; the database refuses it without reviewer, retrieved terms, review date, storage and the purpose-specific permission.
6. `rights:revoke` — revokes and disables every series using the entitlement; later writes are refused at write time.
7. `rights:list` / `rights:show` / `rights:history` / `rights:check --series-id` / `rights:activity`.

Provider questions drafted (not sent): [INQ-BINANCE-API-001](provider-inquiries/INQ-BINANCE-API-001.md), [INQ-BINANCE-VISION-001](provider-inquiries/INQ-BINANCE-VISION-001.md), [INQ-BYBIT-API-001](provider-inquiries/INQ-BYBIT-API-001.md).

