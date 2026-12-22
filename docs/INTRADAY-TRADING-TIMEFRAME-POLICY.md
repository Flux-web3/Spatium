# SPATIUM Intraday Trading Policy, Data Contract & Release Plan

**Policy version:** `spatium-intraday-trade-timeframes-v2`  
**Decision date:** 12 December 2026  
**Status:** Owner direction implemented as a draft engineering contract. This is not approval of a strategy, historical data licence, signal publication or live execution.

## 1. Binding trading timeframe policy

The permitted trading intervals are:

`5m`, `10m`, `15m`, `30m`, `45m`, `1h`

- **Canonical raw trade-data interval: 5m.**
- **Default primary signal/decision interval: 15m.**
- **Execution and tactical confirmation interval: 5m.**
- **Maximum timeframe: 1h.**
- **1m is excluded from every new trade decision path.** Legacy 1m records may be retained for audit/archive or non-trading research only; they cannot be used for trade qualification, ranking, bias, features, triggers, sizing, entry, risk, stop/target selection, management, exit or replay.
- 4h, daily, weekly, monthly and all unlisted intervals are equally prohibited from trade decisions. There is no higher-timeframe fallback.

A strategy can research an explicitly versioned 5m or 15m primary decision cadence, but new strategy versions must declare one primary decision timeframe, any context intervals, and the separate 5m execution interval. The registered default is:

`primaryDecisionTimeframe = 15m`, `contextTimeframes = []`, `executionTimeframe = 5m`.

This is a starting policy, not a claim that 15m is always more profitable than 5m. Context intervals are opt-in and must be point-in-time complete at the decision timestamp. Missing, stale, invalid or discontinuous context blocks the evaluation.

## 2. Why 15m is the default (and what is not yet proven)

The available literature does not establish a universal 5m-versus-15m trading winner. Huang, Sangiorgi and Urquhart (2024), *Forecasting Bitcoin volatility using machine learning techniques*, report that average realised Bitcoin volatility falls by 9.24% when the sampling frequency is moved from 5m to 10m in their 2014–2021 sample. Their paper selects 10m for its volatility modelling task and discusses microstructure noise. This supports the proposition that very short sampling can contain more noise; it does **not** establish that a 15m trading rule has higher net returns.

Svogun and Bazán-Palomino (2022), *Technical analysis in cryptocurrency markets: Do transaction costs and bubbles matter?*, show that transaction costs materially reduce the number of profitable technical rules in their cryptocurrency sample. This supports including fees, spread and slippage from the beginning, rather than selecting a strategy on gross candle returns.

Sources:
- Huang et al. (2024), DOI: https://doi.org/10.1016/j.intfin.2024.102064
- Svogun & Bazán-Palomino (2022): https://www.sciencedirect.com/science/article/pii/S1042443122000816

**Decision:** 15m is SPATIUM's default primary signal cadence because it is a more conservative decision interval than 5m while preserving intraday responsiveness. Five-minute data remains the base for deterministic construction, tactical context and execution. The 5m-vs-15m profitability question remains open until a matched SPATIUM event study and cost-aware out-of-sample replay are complete. The comparison must use the same instruments, venues, date windows, strategy rules, risk model, fee assumptions and holdout protocol. It must account for multiple testing and report net-of-cost results; it must not select 15m (or 5m) on in-sample returns alone.

## 3. Source candles, derived bars and timing

The canonical trade source is one complete, final 5m candle series per venue, product and symbol. Binance and Bybit both publish native 5m klines. Their native 15m, 30m and 1h klines are useful independent data-quality comparators; they are not silently substituted for SPATIUM's canonical derived strategy bars. Ten-minute and 45-minute intervals are derived-only.

All slower trade bars are built from complete 5m constituents:
- 10m = 2 contiguous 5m candles.
- 15m = 3 contiguous 5m candles.
- 30m = 6 contiguous 5m candles.
- 45m = 9 contiguous 5m candles.
- 1h = 12 contiguous 5m candles.

Aggregation is deterministic and UTC-grid aligned. Open is the first source open, high/low are the maximum/minimum, close is the final source close, and volume/turnover/trade counts are summed exactly where supplied. Unknown optional values remain null. Every expected 5m input must be present, final, valid and contiguous. A missing 5m candle invalidates the entire target bucket. No interpolation, forward-fill, zero-volume fabrication, mixed-venue pooling or reconstruction from 1m/15m/1h candles is allowed.

For derived intervals, every output bar carries the exact versioned 5m resampler marker. A run may not mix native and derived bars as though they were identical sources. Native-vs-derived comparisons are quality-control evidence only.

A strategy decision is made only after the selected decision candle has closed. Execution begins no earlier than the first eligible 5m open after the decision is observable plus the declared latency. A decision candle's own close is never used as its fill. Gaps in the 5m execution stream block fills rather than allowing the replay to jump to a later, potentially better price.

Candle-only execution is approximate. OHLCV does not reveal queue position, bid/ask depth or the actual intrabar order of stop/target events. When barriers are both touched and the path cannot be disambiguated by licensed trade/quote data, replay must apply a pre-registered adverse-first rule and flag the ambiguity. It must never be described as tick-accurate.

Official exchange references:
- Binance Spot kline API: https://github.com/binance/binance-spot-api-docs/blob/master/rest-api.md#kline-intervals
- Binance USDⓈ-M kline API: https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Kline-Candlestick-Data
- Bybit V5 Get Kline: https://bybit-exchange.github.io/docs/v5/market/kline

## 4. Required data for each series

Each venue/product/symbol is a separate time series. The initial universe remains BTCUSDT, ETHUSDT and SOLUSDT across Binance Spot, Binance linear perpetual, Bybit Spot and Bybit linear perpetual (24 series). Do not merge spot with perpetuals or one venue with another.

Required 5m trade source fields and controls:
- Final OHLC, base volume, quote turnover and trade count where the venue supplies them.
- UTC open time and exclusive close time, venue, product type, symbol, endpoint/source, fetch/receive timestamps and versioned source lineage.
- Unique timestamp enforcement, expected cadence, duplicates/revisions policy, gaps and missing-window manifest, pagination/checkpoint state, source hashes, stale-feed status and exchange clock offset.
- Verified active/listed instrument metadata, price tick, quantity step, minimum quantity/notional and contract multiplier where relevant.
- Applicable venue/product/account fee tier and maker/taker assumptions.

Additional linear-perpetual data:
- Funding rates and exact funding timestamps.
- Mark and index prices for mark-to-market and basis/risk accounting.
- Contract units, settlement and rounding rules.
- Applicable leverage and maintenance-margin brackets; no liquidation claim is valid without venue/account-specific margin data.

Execution calibration:
- Timestamped bid/ask and order-book depth with sequence/gap validation.
- Trade prints and stable exchange IDs where rights and semantics are verified.
- Actual account fee tier and fill reports, plus latency/outage/rejection/no-fill evidence.
- Unknown cost components must not be silently treated as zero. Gross results may be reported separately, but net results are unavailable when required cost/funding inputs are missing.

## 5. Historical coverage planning

Planning target: 3–5 years of rights-cleared 5m history per eligible instrument series, beginning no earlier than the actual listing/contract start date. This is a planning target, not proof of statistical power or sufficient trade count.

For 24 series:
- 3 years: approximately 315,360 bars per series, 7.57 million total rows, or about 7,569 pages at 1,000 rows/page.
- 5 years: approximately 525,600 bars per series, 12.61 million total rows, or about 12,615 pages at 1,000 rows/page.

Actual coverage varies by listing date, exchange availability, outages, missing windows and rights. Validate all timestamps, source mapping, OHLC invariants, volume units, duplicate/conflict records, gap manifests, instrument metadata and input hashes before a series is eligible for a replay. A coverage percentage alone is not enough: the exact gaps and excluded windows must be reported.

## 6. Provider rights boundary

Public endpoint availability or a successful request does not itself grant storage, retention, historical-backtest, derived-data, internal-signal, display or commercial rights. These uses must be assessed separately by provider, venue, product, endpoint, territory and purpose.

The read-only entitlement audit on 12 December 2026 recorded:
- Binance kline rights: `pending_terms_review`.
- Bybit kline rights: `pending_written_clarification`.
- Historical storage/retention, historical backtesting, forward research, derived data and internal signal permissions: `not_assessed`.

Operational-risk acceptance for limited forward REST capture is not a provider licence or historical-backtest approval. No historical import or forward collection is authorised by inference. No provider terms, access blocks, rate limits or existing refusals may be bypassed or relabelled.

The existing collector already performs a rights re-check and endpoint-block check before provider requests, uses bounded pages/checkpoints/pacing, and records fetch evidence. The new trade acquisition wrapper permits only 5m source series and delegates to those existing gates. It does not grant rights, enable a production series or start a collection.

## 7. Production data audit — 12 December 2026

The read-only production audit inspected the 24 BTC/ETH/SOL × Binance/Bybit × Spot/linear-perpetual series:
- A 5m series and a 1d series exist for each combination.
- Each 5m series had approximately 2,931 candles from 2 December 2026 11:25 UTC through 12 December 2026 15:35 UTC (about ten days).
- The 5m records were collection-enabled but forward-evaluation-disabled and had no successful collection timestamp at audit time.
- Each daily series contained approximately 403 candles from 4 November 2025 through 11 December 2026. Daily rows are archive/non-trading only and are prohibited from trade decisions, regardless of any legacy flags.
- No production 10m, 15m, 30m, 45m or 1h trade series was established. The current 5m history is too short for a defensible strategy conclusion.
- Legacy 1m records, if present in any future archive or import, remain ineligible for trading.

No production rows were changed and no market data was downloaded during the audit.

## 8. Strategy and lifecycle impact

- **VIE-SR01:** its earlier draft relied on 4h zone detection and 1h approach extraction. The 4h dependency violates this policy. It must be redesigned using only explicitly declared 5m–1h intervals before event study or trade use.
- **S05:** disabled in production; research only ([ADR 0017](DECISIONS/0017-s05-research-baseline-policy.md), 13 December 2026, replacing the 12 December retirement). S05-v1 is an immutable research baseline with pinned configuration, protocol and matrix hashes. Successor candidates (`s05-vN[-name]`, N ≥ 2) may be researched independently. S05 supports only 1d/4h, so it is not a worker strategy or a trade signal source. A successor intended for trading must be re-specified on 5m–1h intervals and pass the deployment gate. **22 Dec 2026 ([ADR 0018](DECISIONS/0018-s05-discontinued.md)): S05 is discontinued; the successor path described here is closed and every non-v1 version is refused.**
- **Future strategy versions:** must declare supported decision/context intervals and a primary timeframe plan. The default is 15m primary, no implicit context, 5m execution. Every input is point-in-time validated and uses the canonical 5m source lineage.

## 9. Build 4 — reproducible verification

The release verifier requires Node.js 26 (the repository engine range), Docker with a reachable daemon, and PostgreSQL 17 for migration/integration tests. It runs typecheck/unit tests, reversible migration smoke, PostgreSQL repository/transaction/restart integration tests and container smoke through the release workflow. The PR's latest Actions run `48997565731` had two failed jobs; GitHub returned no step summaries and the job-log blobs were unavailable, so the cause is unknown. This must not be represented as a known quota, source-code or database failure.

The current execution environment has Node.js 22, no Docker and no PostgreSQL client, so the complete required verification has not been run locally. Focused test changes are authored but not reported as passed. No manual GitHub Actions rerun was initiated.

## 10. Build 5 — canonical 5m acquisition

The initial collector universe is the 24 series listed above at 5m. No 1m trade-source collection or 1m-to-5m trade resampling is permitted. Acquisition remains disabled until the correct written permissions are recorded for historical storage/backtest and, separately, forward research. After approval, perform a bounded provider/product/symbol sample first, verify timestamp units/order, listing boundaries, symbol/contract mapping, gaps, duplicates, hashes and native-5m quality, then run resumable series-by-series collection under the existing rate budget. A 5m series with unresolved rights must be refused before network access.

## 11. Build 6 — multi-timeframe strategy contract

Each strategy version declares:
- one primary decision timeframe (15m by default; 5m is allowed for a separately versioned comparative candidate);
- explicit optional context timeframes from the 5m–1h allowlist;
- 5m execution timeframe, fixed and separate from decision cadence;
- exact strategy/config identity and 5m source lineage.

The decision validator refuses missing or stale context, gaps, mixed venue/product/symbol, future context bars and undeclared intervals. For every context timeframe it requires the latest fully closed bar available as of the decision close. Context cannot peek at the still-forming hourly/30m candle or any candle that closes after the decision.

## 12. Build 7 — cost-aware 5m execution replay

The new execution simulator uses only future 5m bars after decision close plus declared latency. It supports bounded multi-bar partial fills, no-fill windows, gap blocking and explicit fee/half-spread/slippage models. Participation against 5m candle base volume is a proxy/assumption, not actual order-book depth or guaranteed executable capacity. Results are flagged approximate; missing cost models make net performance unavailable.

The existing shadow ledger remains responsible for lifecycle reconciliation, realized/unrealized accounting and funding. Perpetual funding is not zero when missing: rights-cleared funding history must cover the holding window or net P&L remains unavailable. Full generic strategy orchestration, venue-calibrated order-book execution, mark-price liquidation checks and independent out-of-sample validation remain separate release gates. No strategy is activated and no live orders are placed by these builds.

## 13. Acceptance gates

A strategy cannot be promoted based solely on code completion or gross returns. Before empirical acceptance it must pass:
1. Node 26 typecheck/build/unit tests and PostgreSQL 17 migration/integration/E2E.
2. Rights-cleared 5m source coverage and verified instrument/contract metadata.
3. Deterministic 5m-to-target aggregation, exact lineage, no gaps/fallback/look-ahead.
4. Matched 5m-primary versus 15m-primary comparisons under the same instruments, date windows, fees, spread, slippage, latency, funding, risk and execution rules.
5. Chronological training/validation/untouched holdouts, walk-forward stability, parameter sensitivity, instrument/venue splits and a multiple-testing/data-snooping control.
6. Independent replication and explicit owner approval before any signal activation. Live execution requires a separate authorisation.
