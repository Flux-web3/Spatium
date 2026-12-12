# SPATIUM Intraday Trading Timeframe Policy & Data Specification

**Policy version:** `spatium-intraday-trade-timeframes-v1`  
**Decision date:** 12 December 2026  
**Status:** Owner instruction adopted; engineering contract in progress. This does not approve any strategy, historical source, signal or live order execution.

## 1. Binding trade-timeframe rule

Every timeframe that can influence a trade must be one of:

`1m`, `5m`, `10m`, `15m`, `30m`, `45m`, or `1h`.

**Maximum timeframe: 1 hour.** Four-hour, daily, weekly, monthly and every other unlisted timeframe are prohibited from trade qualification, ranking, filtering, bias, trigger, sizing, entry, management, stop/target selection, risk calculations and exit decisions. A strategy may use one or several permitted intervals, but every analytical input must remain inside the allowlist. A missing or stale lower-timeframe source must block that evaluation; the system must never fall back to a higher timeframe.

Legacy 4h and 1d candles may remain representable for historical audit, old records and non-trading intelligence where separately required. Their presence in storage does not make them valid trading inputs. Daily volume-intelligence reporting is not automatically disabled, but it must not leak into a trade's feature or decision path.

## 2. Exchange intervals and candle construction

Binance native kline intervals include 1m, 5m, 15m, 30m and 1h. Bybit V5 native intervals include 1, 5, 15, 30 and 60 minutes. Neither endpoint provides 10m or 45m as native kline intervals. The exchange adapter explicitly rejects 10m and 45m provider requests before making a network call; it maps Bybit 30m to the native `30` interval. Those intervals must be constructed from complete 1m candles. References: [Binance Spot REST API — kline intervals](https://github.com/binance/binance-spot-api-docs/blob/master/rest-api.md#kline-intervals), [Bybit V5 — Get Kline](https://bybit-exchange.github.io/docs/v5/market/kline).

For consistency, the canonical feature/replay input is one-minute OHLCV partitioned by venue, product type and symbol. All seven permitted bars can be deterministically resampled from that base series. Native 5m/15m/30m/1h bars may be retained as independent quality-control comparators; do not silently mix native and internally derived data within one strategy run.

Aggregation rules:
- UTC/Unix-grid aligned fixed-duration buckets.
- Open is the first minute's open; high the maximum high; low the minimum low; close the final minute's close.
- Base volume, quote turnover and trade count are summed. If any minute has an unknown quote volume or trade count, the aggregate field remains unknown (`null`), not zero.
- Emit a target candle only when every expected one-minute candle exists, is final, valid and contiguous.
- A missing minute invalidates the whole target bucket. No interpolation, forward fill, zero-volume fabrication or backfill from larger candles.
- Report partial coverage and missing-minute intervals explicitly. Incomplete buckets are never passed to strategy evaluation.
- Preserve source/venue/product/symbol provenance and version the aggregation logic.
- Only completed target candles can create a confirmed strategy decision.

## 3. Decision timing and execution realism

A bar-based replay must not fill using the same candle close that created the decision. The next eligible bar/open is the earliest reference fill, followed by explicit spread, fee, slippage, latency, gap and no-fill modelling.

One-minute OHLCV is not tick data. It does not reveal the true intraminute ordering of a stop and target, queue position or executable bid/ask. When both barriers are touched within one bar and timestamped trades/order-book data cannot disambiguate the path, use a pre-registered conservative rule (adverse barrier first) and mark the case ambiguous. Never describe candle-only simulations as tick-accurate.

This timeframe policy controls analysis and decision cadence; it does not change the exchange matching engine. Live execution, when separately authorised, must use current instrument filters, executable prices, account permissions and actual fill reports.

## 4. Required data per instrument series

Minimum price/volume dataset:
- Final 1m OHLCV: open/high/low/close, base volume, quote turnover and trade count where provided.
- Open and exclusive close timestamp, UTC, venue, product type, exchange symbol, provider endpoint, fetched/received time and source lineage.
- Coverage manifest, cursor/pagination state, expected-minute grid, missing-minute intervals, duplicate/revision policy, stale-feed status and exchange-clock offset.
- Verified instrument metadata: active/listing status, base/quote assets, price tick, quantity step, minimum quantity/notional and contract multiplier/unit where relevant.
- Venue/product-specific fee schedule and maker/taker assumptions.

Additional linear-perpetual dataset:
- Funding rate history and exact funding timestamps.
- Mark price and index price observations/bars for mark-to-market, basis and risk checks.
- Contract quantity, settlement, conversion and rounding semantics.
- Leverage and maintenance-margin brackets for the selected product/account; funding payments and fees represented in the replay ledger.

Execution-quality dataset:
- Timestamped best bid/ask and order-book depth with sequence/gap validation.
- Trade prints with exchange and receive timestamps, stable trade IDs/sequence and aggressor classification only where semantics are verified.
- Actual account fee tier and fills for cost calibration.
- Latency, outage, rejected-order and no-fill evidence. Unknown cost components must not be treated as zero.

## 5. Historical coverage planning

Initial planning target: 3–5 years of rights-cleared one-minute history per venue/product/instrument, limited to the period that instrument actually existed. This is a planning target, not proof of statistical power or sufficient trades. A narrower period requires a justified scope and prospective power/sample-size analysis.

For BTCUSDT, ETHUSDT and SOLUSDT × Binance/Bybit × Spot/linear perpetual there are 24 distinct series. Three years would be approximately 1.58 million minutes per series, about 38 million rows before derived features, but actual usable coverage varies with listing date, exchange availability, completeness and legal rights. Never pool venues or products to fill gaps.

Acceptance requires unique timestamps per series, strictly increasing UTC opens, valid OHLC invariants, final-only bars, expected cadence, quantified missing minutes, verified mapping, consistent quantity units, source lineage and reproducible input hashes. Rights approval is an independent prerequisite.

## 6. Provider-rights boundary

Public availability or a successful API request does not by itself grant storage, retention, historical-backtest, derived-data, internal-signal, display or commercial rights. Entitlements must be assessed separately by provider, venue, product, endpoint, territory and intended purpose.

The live production entitlement records checked on 12 December 2026 report Binance kline rights as `pending_terms_review` and Bybit as `pending_written_clarification`. Storage, retention, historical-backtesting, forward-research, internal-signal and derived-data permission fields are `not_assessed`. Owner operational-risk acceptance for limited forward REST capture is not a provider licence or historical-backtesting approval. Existing historical collection refusals must not be bypassed or relabelled. No historical data should be imported until the appropriate permission is documented.

## 7. Production data audit — 12 December 2026

Read-only audit of `spatium-prod` for BTCUSDT, ETHUSDT and SOLUSDT on Binance and Bybit, Spot and linear perpetual:
- 24 candle series exist (12 venue/product/symbol combinations × two intervals).
- Every inspected combination currently has `5m` and `1d`; no `1m`, `10m`, `15m`, `30m`, `45m` or `1h` series exists.
- Each 5m series has 2,931 candles from 2 December 2026 11:25 UTC through 12 December 2026 15:35 UTC (roughly ten days). The 5m rows are collection-enabled but forward-evaluation-disabled and show no successful collection timestamp.
- Each 1d series has 403 candles from 4 November 2025 through 11 December 2026. Daily series were forward-evaluation-enabled at the time of the audit; this policy forbids using those rows for trade analysis, irrespective of that flag.
- Existing 5m bars cannot reconstruct their underlying 1m OHLCV. Daily candles cannot be downsampled to valid intraday bars. No permitted trade analysis is backtest-ready from the current candle inventory.

No production rows were changed and no historical market data was downloaded as part of this audit.

## 8. Current strategy impact

- **VIE-SR01:** current draft prototype uses 4h zone detection and 1h approach extraction. The 4h dependency violates this rule. Refactor its context/zone logic to an allowed timeframe (initially 1h where appropriate) and keep the reaction/outcome timeframe configurable only inside the allowlist before any event study or trade use.
- **S05:** retired by owner instruction. Its historic 1d/4h logic remains archive/compatibility only. The worker's scheduled engine is now a database-free no-op; the worker research loop no longer invokes S05; and the admin `forward:run` command now refuses execution. Historical S05 research CLI remains for archived analysis only.
- **S01/S08 and future strategies:** every version must explicitly declare the subset of permitted trade timeframes it uses. No inherited or implicit higher-timeframe filter, fallback or confirmation is allowed.

## 9. Build plan and acceptance

1. Add the canonical intraday trade timeframe allowlist while retaining legacy candle types for record compatibility.
2. Add deterministic one-minute resampling, completeness checks, missing-minute reporting and exact volume aggregation.
3. Add an explicit trade-config contract and make the generic replay runtime default to intraday trade mode. Only definitions explicitly declaring allowed trade timeframes can pass. Legacy S05 can be read only through the explicit legacy-research runtime mode; it is not a trade-capable path.
4. Extend one-minute collection only after provider-rights review; do not mark entitlement fields approved by inference.
5. Build multi-timeframe features/replay using only the allowlist; include next-bar fills, trading costs, funding, instrument metadata, walk-forward, holdout, and independent replication.
6. Refactor SR01 to remove its 4h dependency.
7. Run compatible Node 26 and PostgreSQL 17 package, unit, migration and integration tests before merging. No live strategy activation or order placement is part of this build.

Acceptance:
- All and only the seven declared intervals pass the trading timeframe gate.
- 4h/daily/weekly/monthly and every unlisted timeframe fail before trade evaluation.
- Derived bars are complete-only, deterministic, UTC-aligned, exact, single-series and traceable to 1m source candles.
- No gap filling, cross-market pooling, higher-timeframe fallback or same-bar lookahead.
- Qualified rights-cleared historical 1m data and cost-aware replay exist before any empirical performance conclusion.
- A strategy remains research-only until independent out-of-sample review passes.


## 10. Data acquisition and ingestion plan

### Initial raw-source universe

Acquire one-minute data independently for each of these 24 series:

- Binance Spot: BTCUSDT, ETHUSDT, SOLUSDT.
- Binance USDⓈ-M linear perpetual: BTCUSDT, ETHUSDT, SOLUSDT.
- Bybit Spot: BTCUSDT, ETHUSDT, SOLUSDT.
- Bybit linear perpetual: BTCUSDT, ETHUSDT, SOLUSDT.

Each is a separate time series. Never merge spot with perpetual, or Binance with Bybit. Validate symbol listing/activation and contract metadata before setting the historical start date. Each series begins no earlier than the instrument's own actual availability.

### Official endpoint and page plan

- Binance Spot: `GET /api/v3/klines`, interval `1m`, page limit up to 1,000. Spot kline endpoint has request weight 2. Binance documents chronological kline responses and start/end-time pagination.
- Binance USDⓈ-M: `GET /fapi/v1/klines`, interval `1m`, maximum limit 1,500. SPATIUM's shared collector currently uses a conservative maximum page size of 1,000.
- Bybit Spot / linear: `GET /v5/market/kline`, category `spot` or `linear`, interval `1`, start/end timestamps and page limit up to 1,000. Bybit returns results newest-first; the adapter normalizes the bars to chronological order before storage or replay.
- Bybit mark/index/funding endpoints are separate datasets for perpetual risk and cost modelling; they are not substitutes for contract traded OHLCV.

Official references: [Binance Spot Kline API](https://github.com/binance/binance-spot-api-docs/blob/master/rest-api.md#kline-intervals), [Binance USDⓈ-M Kline API](https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Kline-Candlestick-Data), [Bybit V5 Get Kline](https://bybit-exchange.github.io/docs/v5/market/kline), [Binance Public Data archives](https://github.com/binance/binance-public-data).

Binance makes historical Spot and USDⓈ-M kline files available as daily/monthly archives, with checksum files. These are candidate historical sources, not an entitlement determination. Spot archive timestamps from 1 January 2025 are microseconds; the current local CSV parser converts them to milliseconds only when the source value is exactly divisible by 1,000. Preserve original files, checksums, retrieval timestamps and parser version if the archive is eventually approved. Bybit's documented API exposes start/end pagination but does not establish a guaranteed continuous 3–5-year history for every target; actual earliest available rows and gaps must be measured per series.

### Backfill size and operational pacing

A complete 3-year one-minute panel is approximately 1,576,800 bars per series; for 24 series this is about 37.8 million rows. Five years is approximately 2,628,000 bars per series and 63.1 million rows. At a 1,000-row page size this is approximately 37,848 pages for three years or 63,072 pages for five years, before accounting for listing dates and gaps. These are planning estimates only.

The current collector is bounded to 1,000-row pages and 50 pages per invocation, with durable checkpoints, page/content hashes, refusal checks and a shared request pacer. Backfill must resume by checkpoint rather than run unbounded. Implement provider-specific weight/rate budgets and honour `Retry-After` / exchange reset signals. Do not rotate hosts, IPs or keys to evade limits. On HTTP 429/403/418 or access denial, pause and persist the endpoint block; do not hammer the endpoint.

### Forward capture and historical backfill are separate permissions

Historical archive/API retrieval and ongoing forward capture must each be assessed separately by provider, product and purpose. Forward series must be explicitly approved for their intended evaluation purpose and have the corresponding collection/evaluation flags enabled only after that approval is recorded. The current production collector already checks source purpose, collection-enabled state and entitlement refusal on every run; retain those controls.

No 1m provider collection or archive download was started in this build. Rights remain unresolved. The next data gate is written provider-specific approval for historical storage, retention, research/backtesting and derived-data use, plus separate forward-research permission. Once approved, first run a small bounded sample for all four provider/product endpoints; validate units, timestamps, listing boundaries, response order, checksum, missing minutes and symbol metadata; then approve full backfill.


## 11. Additional engineering controls (builds 2–3)

### Native-versus-derived reconciliation

The 1m-derived bars remain the only strategy input for intervals above 1m. Where an exchange also publishes the target interval (5m, 15m, 30m, 1h), the native bars are a separate quality-control series. The new deterministic reconciliation module:

- Requires the same venue, product, symbol and target timeframe on both sides.
- Requires the derived source marker to match the exact current resampler version and refuses a derived marker on the native side.
- Compares open/high/low/close/base volume exactly using decimal arithmetic; quote turnover and trade count are compared only when both sources report them.
- Reports missing native/derived timestamps separately from field mismatches and unavailable optional fields.
- Never substitutes a native candle when a derived candle is missing or mismatched. Any mismatch is a data-quality incident; it is not a reason to change strategy inputs.

The current production persistence schema supports 1m, 5m, 15m, 1h, 4h and 1d. It does not currently support 10m, 30m or 45m. 30m is a native interval at both exchanges, but the current DB constraint still excludes it. The canonical strategy 30m bar is nevertheless built from 1m; native 30m is retained only as a comparison when its use/storage is authorised. The persistence repository now refuses these three schema-disallowed intervals before SQL. No migration is included until schema and derived-data rights are approved.

### Strict replay input contract

Trade-mode replay now validates every candle's OHLCV and UTC alignment, requires one venue/product/symbol/timeframe series, rejects duplicate or out-of-order timestamps, rejects any missing target candle rather than silently bridging the gap, and enforces versioned 1m-resampler lineage for every interval above 1m. For a gapped historical series, the caller must split the data into fully contiguous segments and report the omitted coverage; it must not stitch the segments together as if continuous.

### Trade-signal issuance gate

A separate `issueTradeSignal` domain entry point now accepts only the seven permitted intervals and refuses issuance until the source candle has fully closed. The legacy `issueSignal` remains for reading/replaying archived lifecycle records; it is not the new trade issuance API. The scheduled S05 engine, research worker forward runner and manual S05 forward/backtest CLI paths remain retired/disabled. No new strategy is yet wired to issueTradeSignal.

### Validation status

New authored coverage includes exact native/derived reconciliation, all seven interval resampling cases, invalid/gapped replay inputs, and intraday-only signal issuance. The current GitHub Actions run is failing at the job level, but step logs are unavailable (`BlobNotFound`); this is not evidence that the code passed or that a particular test failed. The current branch has not had a complete successful Node 26 / PostgreSQL 17 build. No manual Actions rerun was initiated.

S05 CLI closure is also complete: new S05 experiment plans and fixture/real-data runs are disabled, including the previous offline fixture path. Only archived result comparison/reporting and read-only readiness remain available. A dedicated worker CLI regression test covers this retirement boundary.