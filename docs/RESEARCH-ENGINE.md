# VIE core research engine (v1)

**Status (2 December 2026):** The core research engine and typed lifecycle were merged via PR #10; VIE-005 lifecycle integrity was added by PR #16; VIE-001 hashed baseline policy and S05 experiment readiness were added by PR #17. Integrated-main CI run [46882704375](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46882704375) passed. **Not deployed, not run on qualified real exchange history, not operationally verified and not approved for production.** S05 remains a price-only research candidate; no result in this repository is evidence of profitability.

Scope: read-only, public OHLCV research and **SHADOW / SIMULATED** informational signals. There are no orders, accounts, balances, keys or non-crypto market components.

```
public klines (REST, rights-gated) ─▶ validated final candles (one series per venue/product/symbol/timeframe/source)
        │                                     │
        │                                     ├─▶ VIE-001 slot-aligned baseline observations
        ▼                                     ▼
 gap / freshness / conflict health      S05 evaluation (components, score, decision) ─▶ typed signal lifecycle (VIE-005)
                                                                                         │
                                         replay / walk-forward / forward shadow ─────────┴─▶ per-signal shadow ledger + metrics (VIE-004)
```

| Package | Responsibility |
|---|---|
| `packages/domain` | Candle contract and validation; signed exact decimals with an explicit division policy; typed signal lifecycle reducer |
| `packages/exchange-adapters` | Binance/Bybit kline pages and Binance archive CSV parsing; public candle client |
| `packages/ingestion` | Rights-gated REST candle collector; freshness; component health |
| `packages/research` | VIE-001 baseline, S05, replay engine, cost/fill/funding models, ledger, metrics, walk-forward |
| `packages/persistence` | Candle, signal-lifecycle and research repositories (migration 004) |
| `apps/worker` | `VIE_MODE=research` worker, forward-shadow runner, operator CLI |

## 1. Signal lifecycle (VIE-005)

See [ADR-0006](DECISIONS/0006-typed-signal-lifecycle.md). In summary:

- **Issuance is immutable:** strategy/version/config hash, venue, product, symbol, timeframe, direction, observable time, source candle, entry reference, initial stop, quantity, entry deadline and data reference. This is enforced by the domain (frozen) and the database (`signals_protect_issuance` trigger).
- **Typed append-only events:** `entry_filled`, `stop_adjusted`, `partial_exit`, `stop_hit`, `rule_exit`, `expired`, `invalidated`, `cancelled`. Each has a strictly increasing sequence and a unique event key.
  - A duplicate redelivery is a no-op; a reused key with different content is rejected.
  - Out-of-order, stale and post-terminal events are rejected in TypeScript and again in SQL.
- **Current stop** = initial stop, then each valid `stop_adjusted` in order. Long stops may only move up, and must stay below the decision reference price. The SQL view `vie.signal_effective_stop` derives it from the events.
- **Exits:**
  - A rule-based exit ends in `exited` with its reason; it can never be stored as a stop.
  - Stop hits record `initial` or `trailing`.
  - Partial exits record quantity, remaining quantity, reference and fill price.
  - Total closed quantity can never exceed the issued quantity; the final exit must close exactly the remainder.
- **Replay** of the same issuance and events always produces the same state, stop, exits and quantities.
- **Integrity (VIE-005 follow-up, migration 008, merged via PR #16):** see [VIE-005-LIFECYCLE-INTEGRITY.md](VIE-005-LIFECYCLE-INTEGRITY.md).
  - Issuance is idempotent on a complete SHA-256 fingerprint of every issuance field plus persistence context (series, record class, run, evidence, source references). An exact replay returns the existing signal and writes nothing; any change is a typed `issuance_conflict`.
  - The candle series must carry the issuance's venue, product, symbol and timeframe (`series_identity_mismatch` otherwise), checked before anything is written. Issuance is serialised per signal key with a transaction-scoped advisory lock.
  - The database validates every typed event against the state rebuilt from the event history (from-state, transition, timestamps, deadlines, stop rules, quantities, stop price/kind) and reconciles the projection with the history at commit, so writes that bypass the repository are rejected too.

## 2. Market data (public OHLCV)

- Series key: venue × product × symbol × timeframe × source kind (`exchange_rest`, `fixture`, `local_import`). Series are never blended, and fixture/imported data never mixes with exchange data.
- Only **final** candles are stored. A candle is final once its close time has passed, and the database refuses a row whose close time is after its fetch time. Open time must be aligned to the UTC grid and close = open + timeframe.
- Validation rejects impossible OHLC relationships, non-positive prices, negative volume, unaligned or wrong-duration timestamps, and series mismatches. Malformed or conflicting rows inside one provider response are rejected.
- Idempotent inserts: an identical re-insert is a no-op. A differing value for a stored candle is kept in `vie.candle_conflicts` as evidence and never overwrites the stored candle.
- **Collector:** paginated backfill and incremental REST, bounded pages per run, shared retry/backoff and ban-cooldown HTTP client, and Binance weight-header pacing. Missing-candle gaps and freshness are reported.
- **Rights gate:** the collector refuses to contact a provider unless the series is an `exchange_rest` series with `collection_enabled`. The database allows that only with an approved, current `klines` entitlement for the same venue/product. All series are disabled by default. Since migration 006 the gate is granular (channel, purpose, territory, terms version, evidence) and historical vs forward collection are separate series; see [REAL-DATA-QUALIFICATION.md](REAL-DATA-QUALIFICATION.md).
- Endpoints: Binance `GET /api/v3/klines` and `/fapi/v1/klines`; Bybit `GET /v5/market/kline` (newest-first rows, no trade count, so trade count is stored as NULL).
- `candles:import` supports Binance kline archives and CryptoDataDownload standard Binance Spot/UM CSVs. `candles:cdd:backfill` supports the authenticated CDD API's Spot/UM JSON endpoints, with Token-header-only credentials, UTC `enddate` paging, 1 rps pacing for normal intervals (36s between 1m requests for the 100/hour endpoint cap), bounded retries, response size caps and per-page SHA-256 provenance. The CDD API plan advertises a 'Personal commercial license', but SPATIUM product/company scope, derived signals, retention and upstream Binance rights remain pending written clarification. Free website CSVs remain non-commercial. All CDD imports require a matching approved `archive_download` entitlement before provider contact and every write; all archive series remain historical-only and never publishable. No CDD API data has been requested or imported. CDD supplies no verified Bybit OHLCV counterpart.
- **Real-data S05:** coverage integrity, history minimums and a frozen protocol are required before any S05 evaluation of real data; see [S05-REAL-DATA-PROTOCOL.md](S05-REAL-DATA-PROTOCOL.md).

## 3. VIE-001 volume baseline

See [ADR-0007](DECISIONS/0007-slot-aligned-volume-baseline.md).

- **Primary statistic (unchanged):** the arithmetic mean of eligible, completed observations from the preceding seven calendar days.
- **Alignment (new):** only the same UTC time-of-day slot is compared (t − k·24h, k = 1..7).
- The minimum eligible sample count (5), MAD outlier threshold (5) and optional floor are **provisional, versioned parameters** (`vie-baseline-slot-v1`, `provisional: true`) pending the VIE-001 owner decision.
- Every observation exposes, separately: raw volume, baseline mean, sample count, required samples, relative volume, robust median/MAD, outlier slots and excluded slots with reasons.
- **States:** `ready`, `warmup`, `insufficient_sample`, `current_missing`, `current_volume_unreported`, `current_stale`, `zero_baseline` (no infinite ratio), `below_floor`, `unsupported_timeframe`. Missing history is excluded, never counted as zero.
- Daily baselines have at most seven samples and are flagged `thinDailySample`.
- An **unaligned control** is computed only to show the effect: a recurring daily session spike has RVOL 1 against aligned slots but more than 3 against the unaligned mean (tested).
- **Policy framework (`vie-baseline-policy-v2`, merged via PR #17 as `ab740a0`):** see [VIE-001-BASELINE-POLICY.md](VIE-001-BASELINE-POLICY.md).
  - Every calculation choice is part of a hashed policy document; the statistic and the 7-day lookback are invariant.
  - Observations carry policy, input and observation hashes and are append-only. A changed result under the same identity is a conflict (migration 009).
  - Exclusion reasons now cover incomplete, maintenance, stale and unverified-mapping windows; measure and provenance are never substituted.
  - The **proposed** configuration (provisional, owner decision required) marks 1d unsupported instead of widening the lookback.
  - The worker now computes v2 observations under the proposed policy; v1 rows are kept unchanged.

## 4. VIE-S05 (research candidate)

Configuration is versioned (`s05-v1`) and SHA-256 hashed; every parameter below is part of the hash.

| Parameter | Default (engineering placeholder, not a published value) |
|---|---|
| Timeframe | `1d` primary; `4h` research variant |
| Lookbacks | 5, 10, 20, 30, 60, 90, 150, 250, 360 completed candles |
| Channel source | closing prices (`close`), or `high_low` |
| Breakout | close strictly above (`gt`), or at/above (`gte`), the prior channel high |
| Component exit | close below a trailing stop ratcheting to the channel midline, or `lower_channel` |
| Entry / exit score | ≥ 0.5 / ≤ 0 (fraction of components long; agreement, **not probability**) |
| Signal stop | lowest low over 20 completed candles ending at the decision candle; trails upward only |
| Max holding | none |
| Partial exits | none (optional score levels supported) |
| Direction | long-only |

- **Components:** each channel uses only the n candles **before** the evaluated candle. Component states, channel values and trailing stops are recorded for every evaluation. Evaluation at candle i is identical with or without later candles (tested).
- **Evaluation statuses:** `evaluated`, `not_ready` (warm-up; all components need history), `data_gap` (missing candles inside the longest lookback window). New entries are blocked on `data_gap`; existing positions keep their stop and exit management.
- **Engineering interpretation:** the literature (Zarattini, Pagani & Barbon, SFI WP 25-80, a working paper) does not fix the VIE ensemble threshold, stop or exit. The values above are placeholders exposed for parameter-grid research and must be chosen on training data only.

**Research readiness (merged via PR #17 as `ab740a0`):** see [S05-RESEARCH-READINESS.md](S05-RESEARCH-READINESS.md).
- A pre-registered 26-experiment matrix: core, robustness and negative controls.
- Overfitting diagnostics (DSR and PBO) are computed only where valid, otherwise labelled unavailable.
- Cost sensitivity uses labelled hypothetical scenarios.
- A machine-readable readiness report: no real data is eligible, so no performance conclusion is possible.
- The config hash now treats lookbacks as a set (defect S1); the canonical and protocol hashes are unchanged.

## 5. Replay, fills and costs

- **Timing:** evaluation at each completed candle close. A decision becomes observable at close + latency (default 60 s) and fills at the **next** candle's open. There is no same-bar close fill.
- **Stops:** apply from the candle after they are set. A touched stop fills at `min(open, stop)`, so a gap through the stop fills at the worse open. A stop touched in the entry candle counts as hit (conservative).
- **Missing data:**
  - If the next candle is missing, the entry is not filled and the signal expires with reason `entry_candle_unavailable_data_gap`.
  - Exits across a gap are flagged.
  - Stop monitoring across missing candles is flagged `stop_monitoring_gap_unknown_hits`.
- **Fill model `next-open-v1` is approximate:** candle-only, no depth or partial fills. Results are labelled `candle_fill_model_approximate`.
- **Costs:** explicit fee (bps per side), half-spread and slippage, labelled by source. Without a cost model there is **no net result** (net = null, `basis: gross_only`); costs never silently default to zero. The CLI refuses a research run without explicit costs unless `--no-costs true` is given.
- **Funding:**
  - Spot is `not_applicable`; funding can never be applied to Spot (code and database).
  - Perpetuals are `unavailable` in this build, because there is no rights-cleared funding history pipeline. Funding is **not applied and not invented**, and trades are flagged `funding_unavailable_not_applied`. The engine applies a supplied funding history exactly (tested).
- **Leverage:** perpetual trades declare 10x (25x disabled). This records margin only and never multiplies P&L. Venue margin tiers are not available, so the liquidation check is `not_evaluated_venue_margin_tiers_unavailable`.
- **Run manifest:** engine and lifecycle versions, strategy/config hash, full config, data snapshot (series, candle count, first/last, content hash), cost and fill models, funding status, window and manifest hash. Each signal also references the hash of exactly the candles available at its decision.

### Chronological evaluation

- `chronologicalSplit`: contiguous train / validation / out-of-sample windows.
- `rollingFolds` + `runWalkForward`: parameters are selected on the training window only (net expectancy, minimum trades, ties go to the lowest grid index). The chosen configuration then runs once on the next, non-overlapping test window. Changing test-window data cannot change selection (tested).
- Out-of-sample results are never used for selection. Reporting a full-sample-selected configuration as out-of-sample evidence is not supported.

## 6. Shadow ledger and metrics (VIE-004 foundation)

> **Extended by [VIE-004-PORTFOLIO-REPORTING.md](VIE-004-PORTFOLIO-REPORTING.md)**, which is merged into `main` via PR #11. That build fixes four defects in this layer:
> - perpetual net with missing funding (now `null`, `funding_missing`);
> - gap-through-stop execution reference;
> - profit factor and expectancy are net-only;
> - walk-forward's gross objective.
>
> It also adds the constrained benchmark portfolio, UTC period reports and read-only publication. The metric version is now `vie-metrics-v2` and the simulation version `vie-shadow-sim-v2`.

- One simulation per signal (`vie.signal_simulation_runs`, append-only revisions keyed by lifecycle sequence and cutoff), with legs for entry, partial and final exits.
- **Gross** uses reference prices. **Net** = fills − fees − funding, with entry costs allocated pro rata.
- **Realized vs unrealized:** realized covers the closed quantity. Unrealized covers the open remainder marked at the cutoff close, and its net figure excludes not-yet-incurred exit costs.
- Each trade also records MFE/MAE (vs entry reference), holding time, cost totals and flags.
- `reconcileTrade` re-checks quantities and `net = gross − spread − slippage − fees − funding` exactly. The SQL `ledgerTotals` query reconciles stored totals with in-memory metrics.
- **Metrics (`vie-metrics-v2`):** signals, not filled, open, completed, wins, losses, breakeven, win rate, average win/loss, net expectancy, net profit factor, gross/net return sums, drawdown, winning/losing streaks, holding time, position-time fraction, round trips and cost components. Open/unrealized figures remain separate. Sample labels and grouping are disclosed; no cross-key pooling.
- **Per-signal results:** returns remain fractions of normalized notional, independent of the constrained benchmark portfolio. Missing costs/funding remain unknown; no dollar starting balance is implied.
- **Constrained benchmark portfolio:** implemented in PR #11 with immutable benchmark-policy versions, candidate admission/rejection reasons, portfolio positions/events/ledger/valuations and reconciliation. Monetary portfolio output remains `not_configured` until the owner approves benchmark currency, capital, sizing, exposure, concurrency and compounding values; perpetual eligibility also fails closed where fee/funding/margin/liquidation inputs are unavailable.
- **Period reporting:** immutable daily, ISO-weekly, monthly, quarterly and yearly UTC report snapshots, correction lineage and durable report jobs/scheduler are implemented in PR #11.
- **Read-only publication:** sanitized `vie_pub` projections, allowlisted GET/HEAD API/dashboard and reader-role isolation are implemented and tested. The publication service is disabled by default and not deployed; the host and viewer-access/public URL policy remain open.
- **Status boundary:** these are merged and CI-tested code capabilities, not deployed services, a real-data track record or evidence that any strategy is profitable.

## 7. Forward shadow and worker

`VIE_MODE=research` runs this cycle:

1. Incremental collection for enabled series.
2. Baseline observation for the latest candle.
3. S05 forward-shadow evaluation for series with `forward_evaluation_enabled` (requires `VIE_S05_FORWARD_START`).

- **Deterministic IDs:** signal and event IDs come from the run key, config hash, series and source candle, so re-running after a restart never duplicates a signal or event (tested).
- **Fail-safe on stale data:** a stale or empty feed records a `data_stale` / `data_unavailable` evaluation and issues nothing. The database refuses to record a skipped evaluation as `no_signal`.
- **Health components:** `candles:*` (provider, last success/error, latest candle, lag, missing candles, conflicts), `baseline:*` (readiness), `strategy:*` (last decision or block reason), `signals:*` (counts, processing failures), `ledger:*` (lifecycle reload check) and `research_cycle`.

## 8. S01 benchmark integrity (design; S01 not implemented)

S05 is a broad price-only benchmark. The required S01 control is a **matched ablation**: the same S01 entries, exits, timeframe, universe, sizing, fill and cost model and evaluation windows, with only the RVOL/volume condition removed. Both arms must run through this engine with the same manifest except the strategy configuration. Claims that volume improves results require that matched comparison on out-of-sample windows. S01–S04 and M01 definitions are unchanged and not implemented.

## 9. Deferred (not implemented, kept in the research register)

S08 hourly reversal, R01 volatility overlay, C01 funding/basis filter, FOMC/event strategies, perpetual/spot lead-lag, options-expiry/gamma, BTC→altcoin lead-lag, pairs/stat-arb, liquidation reversal, VPIN, hour-of-day/session strategies, cross-sectional momentum, and S05 shorts.

## 10. Known limitations

- **No real exchange history has been ingested or evaluated.** Exchange hosts are blocked in the build environment and no klines entitlement is recorded. Every result so far comes from synthetic fixtures.
- The fill model is candle-only (no depth, partial fills or intrabar ordering). Costs are operator assumptions unless replaced by a venue fee schedule.
- Perpetual funding and venue margin/liquidation semantics are unavailable.
- Daily S05 on three assets will produce few trades; any sample here is `statistically_insufficient`.
- The forward runner replays the full stored history each cycle. That is fine at daily/4h scale but not optimised for minute series.
- If a missing historical candle is later backfilled, past replay decisions can change. The repository then refuses the conflicting event and reports a signal-processing failure instead of rewriting history.

## 11. Test traceability (required cases)

| # | Case | Test |
|---|---|---|
| 1 | Initial stop immutable | `test/domain/signal-lifecycle.test.mjs` (issuance immutable); `test/integration/research.integration.mjs` (DB trigger) |
| 2 | Valid stop adjustment is a typed append-only event | signal-lifecycle; research.integration (typed events) |
| 3 | Invalid/loosening stop rejected | signal-lifecycle (fail closed); research.integration (DB check) |
| 4 | Current stop reconstructed | signal-lifecycle; research.integration (`signal_effective_stop`) |
| 5 | Rule exit not a stop | signal-lifecycle; research.integration (DB rejects rule_exit→stopped) |
| 6 | Partial exits update remaining | signal-lifecycle; `test/research/s05-replay.test.mjs` |
| 7 | Closed ≤ original | signal-lifecycle (quantity_exceeded/mismatch); DB projection check |
| 8 | Duplicate delivery no double count | signal-lifecycle; research.integration |
| 9 | Lifecycle replay deterministic | signal-lifecycle; research.integration (DB reload) |
| 10 | Completed candles only | `test/domain/candle-and-signed-decimal.test.mjs`; candle-collector |
| 11 | Incomplete candle cannot issue | `test/integration/forward.integration.mjs` |
| 12 | Idempotent candle ingestion | research.integration (candles) |
| 13 | Invalid OHLCV rejected | candle-and-signed-decimal; research.integration; candle-collector |
| 14 | Missing candles detected | candle-and-signed-decimal; research.integration (seriesStatus) |
| 15 | No cross-exchange blending | s05-replay (mixed series); baseline (another series); research.integration |
| 16 | Like-for-like baseline | `test/research/baseline.test.mjs` |
| 17 | Warm-up / insufficient sample | baseline |
| 18 | S05 uses prior candles only | s05-replay (no look-ahead) |
| 19 | S05 deterministic | s05-replay |
| 20 | Config/parameter versions preserved | s05-replay (hash); research.integration (manifest) |
| 21 | Replay uses no future data | s05-replay (truncation equivalence) |
| 22 | No impossible same-bar fill | s05-replay |
| 23 | Fees and costs accounted | s05-replay (ledger reconciles; costs) |
| 24 | Spot has no funding | s05-replay; research.integration (DB check) |
| 25 | Missing funding not fabricated | s05-replay |
| 26 | Realized vs unrealized distinct | s05-replay |
| 27 | Aggregates reconcile | s05-replay; research.integration (`ledgerTotals`) |
| 28 | Stale feed blocks issuance | forward.integration |
| 29 | Recovery creates no duplicate signals | forward.integration; research.integration (re-issue) |
| 30 | Migrations apply and roll back | `test/postgres/validate-migrations.sh` (004 up/down/up/down over data); integration runner |
| 31 | Complete issuance idempotency; every field/context change conflicts | `test/persistence/issuance-fingerprint.test.mjs`; `test/integration/lifecycle-integrity.integration.mjs` [I1], [I5] |
| 32 | Series identity validated before any write | lifecycle-integrity [I2] |
| 33 | Concurrent identical/conflicting issuance; rollback leaves no orphan | lifecycle-integrity [I3], [I4] |
| 34 | Database rejects invalid events and projections written by direct SQL | `test/postgres/smoke_008.sql`; lifecycle-integrity [I6], [I7] |
| 35 | End-to-end lifecycles reload/replay identically across PostgreSQL + worker restart; no duplicate notification intent | lifecycle-integrity [I8], [I9] |
