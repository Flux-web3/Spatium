# SPATIUM real-market-data qualification (Phase 3)

**Product:** SPATIUM (VIE engine), crypto Spot and linear perpetuals only. **Status:** qualification framework merged via PR #14; Stage 13 scanner merged in PR #31 and migration 016 is applied in production. Migration 017 adds a separate, explicit owner operational-risk acceptance for the exact Binance/Bybit public-kline scanner scope; it does not constitute provider approval. **Date:** 2026-12-09.

**Bottom line:** the qualification framework is implemented and tested offline. The production audit before migration 017 found no scanner candles, volume events, signals or S05 runs. Provider terms remain unreviewed for Binance and unclarified for Bybit. Migration 017 allows only the named Stage 13 public kline collection and derived public display under the owner's risk decision; it does not qualify the resulting data, verify provider permissions, or prove S05 profitability. Historical backfill, trades/WebSockets, margin/funding endpoints, connectivity benchmarking and all other providers remain under their existing rights and qualification gates.

Status labels: **designed** · **implemented** · **tested locally** · **passed CI** · **merged** · **rights-approved** · **real-data verified** · **deployed** · **operationally active**.

## 1. What exists vs what is new

| Capability | Before Phase 3 (PR #7/#10/#11) | Phase 3 | Real-data verified |
|---|---|---|---|
| Binance/Bybit kline clients, closed-candle parsing, Bybit descending-order handling | implemented | page-order evidence (`outOfOrderInResponse`), private-endpoint guard | **no** |
| Public trade streams (Binance aggTrade, Bybit publicTrade), continuity, recovery | implemented (PR #7) | gated behind forward entitlement + Bybit §6.6 policy; offline trade-feed report | **no** |
| Candle store: validation, idempotency, conflicts kept as evidence, gaps | implemented (PR #10) | write-time rights trigger, per-page fetch evidence, endpoint blocks | **no** |
| Collector | implemented | **mode** (historical/forward), shared `SharedRatePacer`, resumable checkpoints, rights check before first request, durable 403/418/451 blocks | **no** |
| Rights gate | coarse (venue/product/dataset) | granular per provider × venue × product × dataset × channel × purpose × territory × terms version × validity; append-only history; register view | n/a |
| Coverage report | `candles:status` counts | deterministic `vie-coverage-v1` report + data snapshot hash, stored once per content | **no** (no real series) |
| S05 real-data gate | none | frozen protocol, coverage integrity, history minimums, OOS one-shot | n/a |
| Margin tiers | Binance excluded; none integrated | Bybit risk-limit offline validator; semantics-gated conversion | **no** |

## 2. Rights and permission states

See [MARKET-DATA-RIGHTS-REGISTER.md](MARKET-DATA-RIGHTS-REGISTER.md). Summary:

| Sources | State | Why |
|---|---|---|
| B1–B5, B10 (Binance Spot/USDⓈ-M REST + WebSocket, funding) | `pending_terms_review` | Binance Terms of Use / API terms / docs not readable from the build environment |
| B6, B7 (Vision Spot/Futures kline archives) | `owner_acceptance_required` | Vision Dataset Terms v1.0 read; personal non-production backtesting permitted (cl. 4.1); owner must accept |
| B8 (Vision aggTrades archives) | `owner_acceptance_required`, no purpose requested | later research only; no importer |
| B9 (Binance `leverageBracket`) | `restricted` | signed USER_DATA; excluded |
| Y1–Y6 (Bybit klines, forward trades, risk-limit, funding) and Y9–Y10 (historical trade archives) | `pending_written_clarification` | API Terms §6.6/6.7/6.9 (owner excerpt); INQ-BYBIT-API-001. Implementation never opens a provider connection without exact rights preflight. |

## 3. Connectivity qualification

| Location | Source | Method | Terms status | Outcome |
|---|---|---|---|---|
| Build sandbox (not the owner's location, not the proposed region) | all | page fetch of official docs/terms | — | **DNS refused** for www.bybit.com, bybit-exchange.github.io, developers.binance.com (2026-12-01); exchange API hosts are also outside the sandbox network policy. Not a regional result. |
| Owner environment | all | `scripts/qualify-region.sh` (one GET of the public server-time endpoint, no retries) | gated: `qualify:connectivity` must report `permitted` | **not run — unverified** |
| Proposed cloud region (Frankfurt, unconfirmed) | all | same script from a host in the region | gated as above | **not run — unverified**; no paid resource created |

`qualify:connectivity` remains separate from the migration 017 live-kline operational decision. The override does not authorize endpoint benchmarking, connectivity probes or service monitoring. Once those permissions are separately reviewed, the script records DNS, TCP/TLS timing, HTTP status, schema validity, server vs local clock difference and rate-limit headers; 403/451 → `blocked_region`, 418 → `banned`, 429 → `rate_limited`, never retried, never rerouted.

## 4. Historical OHLCV qualification

Intended series (each kept separate by venue, product, instrument, timeframe, source kind, purpose and entitlement):

| Venue | Product | Symbols | Timeframes | Source | Collection status |
|---|---|---|---|---|---|
| Binance | Spot | BTC/ETH/SOLUSDT | 1d (primary), 4h (research) | B1 REST or B6 Vision archive | **refused** (pending rights) |
| Binance | USDⓈ-M perpetual | BTC/ETH/SOLUSDT | 1d, 4h | B4 REST or B7 Vision archive | **refused** |
| Bybit | Spot | BTC/ETH/SOLUSDT | 1d, 4h | Y1 native Klines | **refused** (written clarification); BTC Spot inception is 2021-07-15, after frozen S05 start. |
| Bybit | linear | BTC/ETH/SOLUSDT | 1d, 4h | Y2 | **refused** |

Instruments are used only after metadata verification through the existing instrument registry (PR #7); the coverage report never infers a canonical instrument from a ticker. **Historical coverage by series: none collected** — first timestamps, available warm-up and train/validation/OOS ranges are unknown until permitted data exists. Instrument inception dates differ (e.g. SOLUSDT listed later than BTCUSDT); `s05:readiness` labels a series insufficient rather than assuming equal history.

### Backfill workflow (implemented, tested offline)

1. `candles:series --source exchange_rest --purpose historical` (forward collection is a **separate** series with `--purpose forward`).
2. Owner approves the matching entitlement; `candles:enable --series-id ... --entitlement-id ...` (the database re-checks scope).
3. `candles:plan --series-id ... --mode historical` prints provider, venue, product, dataset, endpoint, entitlement, purpose, mode, terms version and whether data is persisted, plus the refusal (if any). No request is sent.
4. `candles:backfill --series-id ... --from ... --until ...` — rights re-checked before the first request; bounded pages; shared pacer (Binance used-weight budget + minimum spacing, one pacer per process); jittered bounded retries in the HTTP client; ban/regional block recorded durably; per-page evidence (`candle_fetch_log`: counts, invalid samples, page SHA-256); checkpoint after every page. Re-running the same command resumes from the checkpoint.
5. Persistence is idempotent; a differing re-delivery is stored as a conflict (never overwritten); still-open candles are never stored; gaps are never filled.

## 5. Coverage reports

`qualify:coverage --series-id` (alias `snapshot:create`) builds `vie-coverage-v1`: first/last candle, expected vs received, missing intervals, measured zero-volume candles, duplicates, conflicts, invalid/incomplete/out-of-order provider rows (from fetch evidence; `null` = unknown, not zero), coverage %, timestamp precision, endpoints, provider, rights state, data class and the data snapshot hash. As-of is the latest fetch time, so identical data gives a byte-identical report and hash; the database stores each distinct report once. Integrity fails on: no candles, missing candles, unresolved conflicts, unaligned or unordered timestamps.

## 6. Public trade-feed qualification

Existing PR #7 stream clients are reused (no duplicates). Real streams stay disabled: a mapping cannot reach `rights_reviewed` without an approved `trades` · `public_websocket_and_rest` · `private_forward_research` entitlement, and `verify:live` now checks the register (trade stream validation **and** feed observation) before opening any connection.

`qualify:trades --file capture.jsonl` produces an offline per-venue/product/symbol report: duplicate trade IDs; Binance aggregate-ID chain gaps; Bybit shared-sequence groups (multiple trades per message are counted individually and not treated as gaps); event-time regressions; receive-lag distribution including negative lag (clock problems); aggressor provenance (Binance buyer-is-maker reconstruction vs Bybit reported taker side vs unknown); RPI and block-trade classification; missing base quantity/turnover. Optional trade-to-kline reconciliation reports differences per completed kline and labels partially captured windows; equality is **not** forced (aggregation, RPI/block inclusion and capture boundaries legitimately differ). **Result: no real capture exists; not qualified.**

## 7. Forward data observation (30-day capability)

`quality:daily --date` stores a hashed daily report of SPATIUM's **own** pipeline evidence: per mapping, valid/degraded/invalid/missing one-minute windows of 1,440, trade count, gaps and unrecoverable gaps; per forward candle series, candles ingested. Bybit mappings are `not_observed` unless the §6.6 written permission is recorded. No thresholds are approved — they will be proposed after reviewing observed evidence. This is not an exchange benchmark and not a strategy test.

## 8. Margin, funding and cost sources

See [`config/cost-and-margin-source-register.v1.json`](../config/cost-and-margin-source-register.v1.json). Fees: not available (account/VIP/region specific; account endpoints need keys) → net results only under labelled sensitivity scenarios. Funding: Binance B10 pending review; Bybit Y6 pending clarification → perpetual net unavailable. Margin tiers: Binance excluded (signed); Bybit risk-limit validator only → perpetual positions stay `liquidation_check_unavailable` and ineligible for the constrained portfolio. Spot research is not blocked. 25x stays disabled.

## 9. S05 readiness

[S05-REAL-DATA-PROTOCOL.md](S05-REAL-DATA-PROTOCOL.md). Frozen protocol `s05-real-data-v1` (hash `9d8951922091a989156e8d9bdd004a0fa85673d116c6b256fea7938bf4ba6d76`). **No series is eligible** (no real data). Real-data runs refuse without the protocol, a current passing coverage report, sufficient history and a window that stays before the validation end; the final OOS run is one-shot per protocol and series.

## 9a. Retention basis (VIE-002, migration 007)

New collection now also requires an established retention basis: an entitlement whose `retention_permission` is not `permitted` is refused with `retention_basis_not_established`. The VIE-002 retention plan flags revoked/expired entitlements and unknown retention permissions for owner/provider review; expiry or revocation is never treated as permission to delete or retain previously stored data. See [VIE-002-OPERATIONAL-DURABILITY.md](VIE-002-OPERATIONAL-DURABILITY.md) §4.

## 10. Safety cases and where they are tested

| # | Case | Evidence |
|---|---|---|
| 1 | Archive rights never authorise live API collection | `smoke_006.sql` (access_channel_mismatch / vision scope), `activityRefusal` unit test |
| 2 | Spot entitlement never authorises perpetual | `smoke_006.sql` (product_mismatch), postgres integration (wrong product) |
| 3 | Historical entitlement never authorises forward ingestion | `smoke_006.sql`, research + postgres integration (purpose_mismatch), collector unit test |
| 4 | Private research never authorises third-party publication | `smoke_006.sql`, performance integration (production publication refused) |
| 5 | Pending Bybit clarification blocks restricted assessments | unit (`activityRefusal`), research-cli integration |
| 6 | Bybit API benchmarking refuses without written permission | unit + `qualify:benchmark` integration |
| 7 | Vision data never enters production/commercial publication | `smoke_006.sql` (vision scope, archive never publishable), integration (`rights:check`), `guardDataClass` |
| 8 | Binance signed USER_DATA margin endpoint never called | unit (guard refuses before fetch; zero calls), static scan |
| 9 | Bybit risk-limit payloads validated exactly | unit (10 malformed payloads rejected) |
| 10 | Unsupported margin semantics keep perpetuals ineligible | unit (`marginTableFromRiskTiers`, `assessMargin`) |
| 11 | Expired and revoked entitlements block collection | `smoke_006.sql` (write-time revocation, expiry), collector unit test |
| 12 | Rights and provenance preserved | coverage unit (provider, endpoints, rights state, snapshot hash), fetch log, entitlement history |
| 13 | Backfill resumes without duplicates | unit (interrupted run resumes at checkpoint; 0 duplicates) |
| 14 | Shared rate governance enforced | unit (`SharedRatePacer` budget + spacing; every page passes the pacer) |
| 15 | Incomplete candles never enter history | unit (open candle skipped; existing PR #10 tests) |
| 16 | Missing data is not zero | coverage unit (missing vs measured zero; unknown counts null) |
| 17 | Conflicting candles preserved as evidence | existing PR #10 integration + coverage integrity failure |
| 18 | Bybit kline volume/turnover units | unit (base volume vs quote turnover kept separate) |
| 19 | Binance Spot and Futures never blended | coverage unit (mixed series refused); separate series identity |
| 20 | Spot and perpetual never blended | coverage unit; series identity |
| 21 | Synthetic/imported data cannot masquerade as exchange | `dataClassOf` unit; publication guard |
| 22 | Insufficient coverage blocks S05 | protocol unit; research-cli integration (`insufficient_*`) |
| 23 | Coverage reports reproducible | unit (byte-identical) + integration (same hash, stored once) |
| 24 | No API key, signature, secret or private endpoint | static scan unit + guard |
| 25 | No MAVI or non-crypto scope | static scan unit |


## 8. Bybit historical acquisition build (11 December 2026)

- **Native candles are primary.** The existing shared Bybit Kline client/collector uses public V5 `/v5/market/kline` and pages up to 1,000 records. It retains exchange-native Spot/linear OHLCV, with native series kept independent.
- **Trade archives are secondary.** Y9/Y10 add a streaming gzip archive downloader and deterministic trade-to-candle reconstruction. Spot timestamp precision is milliseconds; the daily numeric trade ID is the ordering key for executions sharing a millisecond. Linear timestamps preserve fractional-second ordering; a different-price same-nanosecond collision is skipped as ambiguous, and size/homeNotional are reconciled. The compressed file receives a locally calculated SHA-256 provenance fingerprint and gzip CRC is checked during decompression; no official archive checksum sidecar is available. These rows live in provider-scoped `local_import` series and are never merged with native Klines.
- **Funding history is now integrated behind a strict gate.** Backfill/replay require separate Y6 `funding_history` and Y11 `instrument_metadata` public REST entitlements for private historical research. A ≤7-day row in the dedicated `funding_instrument_metadata_snapshots` table, fetched by the rights-gated `funding:metadata:fetch` command under the exact latest Y11 entitlement, supplies listing time and current interval. The row preserves exact endpoint, JSON-payload SHA-256 and entitlement ID; generic mapping cache metadata is not accepted. Before replay, every stored funding timestamp in the requested range and one interval on either side must be continuous at that exact interval, no conflicts may exist, and all pages must retain source references and hashes. Replay manifests fingerprint the funding series, both rights decisions, metadata snapshot ID, endpoint and payload hash, interval, rate values and page provenance. This can detect observed interval changes and missing settlements but cannot prove that a past interval never changed without archived historical metadata. Unavailable or unqualified rates are never zero-filled and perpetual net results remain incomplete.
- **S05 Spot limitation.** Bybit launched Spot trading on 15 July 2021, later than S05's approximately 6 January 2021 earliest required candle. For BTCUSDT, 15 July 2021 through 31 December 2022 provides 535 daily dates versus 725 required pre-validation warm-up and training dates: a minimum 190-day shortfall, before checking gaps. The frozen protocol is not modified to hide the missing history.
- **No data acquisition occurred.** These are implementation and source-history assessments only. Y1/Y2/Y6/Y9/Y10/Y11 remain pending written clarification; no Bybit request, archive download, database insert or real-data backtest was performed.


## 9. Binance USDⓈ-M funding qualification (11 December 2026)

The B10 source now has a public adapter and rights-gated backfill path, but remains `pending_terms_review`; no request or import has been made. It pages ascending `fundingTime` values through `/fapi/v1/fundingRate` (limit 1,000, 3.1-second local pacing) and records each page's JSON-payload SHA-256. The API `markPrice` associated with each settlement is retained as a positive decimal, and the research gate refuses any selected rate without it; the ledger uses this value directly rather than a candle approximation. The research gate requires the latest exact B10 entitlement, an observed leading and trailing settlement around the requested window, at least three observations, one exact adjacent timestamp interval through the selected boundary set, no gap/interval change/conflict and consistent page provenance. It derives interval from data rather than assuming 8h. The response's `markPrice` at each settlement is retained and used in funding PnL (no candle-price substitution for Binance). Special `rateType` values are rejected. Binance does not use Bybit Y11 interval metadata; it has its own exact B10 scope. B9 margin tiers remain a separate signed endpoint, so qualifying funding does not validate Binance perpetual margin or liquidation performance.
