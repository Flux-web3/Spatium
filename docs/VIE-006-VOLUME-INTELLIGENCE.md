# VIE-006 — Volume intelligence, market-flow features and anomaly engine (Stage 7)

Technical reference for the Stage 7 build. It covers the feature registry, the feature engine, the cross-market layer, the anomaly classifier and lifecycle, persistence (migrations 011–012), replay and the CLI.

**Status:**
- Implemented and tested on deterministic fixtures and in PostgreSQL 17 integration tests.
- **Not** verified with real market data. **Not** statistically validated. **Not** operational.
- Every parameter is **provisional** (no owner decision recorded).
- Outputs are research observations, not trading signals. Notification is impossible by construction.

## 1. Components

| Component | Location | Kind |
|---|---|---|
| Exact aggressor breakdown + duplicate count per 1m aggregate | `packages/ingestion/src/aggregation/window-accumulator.ts`, `mapping-aggregator.ts`, `packages/persistence/src/aggregate-sink.ts`, `db/migrations/011_trade_flow_breakdown.*` | extended (defect fix) |
| Bars and roll-up (1m → 5m/15m/1h/4h) | `packages/features/src/bars.ts` | new |
| Feature registry (17 definitions) | `packages/features/src/registry.ts` | new |
| Single-series feature engine | `packages/features/src/engine.ts` | new, reuses VIE-001 `computeBaselineV2` |
| Cross-market comparison | `packages/features/src/cross-market.ts` | new |
| Anomaly classifier and lifecycle | `packages/features/src/anomaly.ts` | new |
| Stage 7 pipeline and report | `packages/features/src/pipeline.ts` | new |
| Deterministic fixture universe | `packages/features/src/fixtures.ts` | new (test/demo only) |
| Feature and anomaly store | `db/migrations/012_vie_feature_store.*`, `packages/persistence/src/feature-repository.ts` | new |
| Stored-aggregate reader | `packages/persistence/src/aggregate-reader.ts` | new (read-only) |
| CLI | `apps/worker/src/vie-cli.ts` (registered in `admin.ts`) | new |

Unchanged and reused: exchange adapters and aggressor semantics, WebSocket lifecycle, gap recovery and persistence, the mapping and rights gates, the VIE-001 baseline engine (`packages/research`), the lifecycle engine, S05.

### 1.1 Defect fixed in reused aggregation (migration 011)

Before Stage 7 there were two problems:
- **Unknown aggressor sides erased the known split.** If any trade in a minute had an unknown aggressor side, both taker buy and taker sell were stored as NULL, and the unknown amount was not kept.
- **Discarded duplicates were not counted.** In-window duplicate events were dropped without a count.

That made coverage-aware flow features impossible. The `OneMinuteAggregate` now carries the following fields:
- `aggressorClassificationStatus`: `complete`, `partial` or `not_reported`;
- exact buy, sell and unknown quote turnover;
- buy, sell and unknown trade counts;
- `duplicateEventCount`.

Migration 011 adds these columns. The CHECK constraint `market_aggregates_aggressor_breakdown_consistent` has no NULL loophole: for `partial` and `complete`, every component (quote turnover, trade count, the three quote amounts and the three trade counts) must be non-NULL before any arithmetic, so no comparison can evaluate to UNKNOWN (which a CHECK would accept). It then enforces:
- buy + sell + unknown quote = quote turnover, and buy + sell + unknown count = trade count, exactly;
- `complete`: zero unknown trades **and** zero unknown amount; the legacy taker buy/sell columns are both present and equal to the aggressor buy/sell amounts (two-valued, never NULL);
- `partial`: at least one unknown trade **and** a positive unknown amount; the legacy taker columns are both NULL;
- `not_reported`: every breakdown column is NULL;
- provenance must be `trade_derived` for `partial`/`complete`.

`test/postgres/smoke_011.sql` checks this with direct SQL: 2 valid updates are accepted, and 21 invalid ones are rejected (each nullable component, inconsistent complete/partial classification by count or amount, unreconciled sums, taker columns missing or disagreeing, `not_reported` carrying a value).

Rows written before 011 have NULL status. They replay without conflict, and the feature layer reports them as `not_reported`, never as zero.

`duplicateEventCount` is a capture statistic, not part of window identity: a REST replay sees different duplicates than the live stream did.

## 2. Bars and data states

`barsFromAggregates` rolls one-minute trade aggregates up to a feature timeframe. Every bar has one state; if several apply, the first in this list wins:

`unverified_mapping > sequence_gap > stale > missing > incomplete > degraded > complete`

- Measurements are null unless the bar is `complete` or `degraded`. A minute that is degraded only because `aggressor_partially_unknown` is volume-complete.
- **Measured zero turnover is a valid, complete value.** "Not reported", "unknown", "missing", "stale" and "excluded" are separate states, never zero.
- `1d` is refused. It is not a VIE feature timeframe, and the VIE-001 lookback is never widened.
- Candle series (`barsFromCandles`) report flow, RPI and block as `not_reported`. Trade-derived series and candle series are never compared with each other.
- `barsFromCandles` validates its input and throws on any of the following, with no silent last-wins:
  - a range with `toMs <= fromMs`, or a range not aligned to the timeframe grid;
  - a candle from another venue, product, instrument or timeframe;
  - a candle open time off the grid;
  - a duplicate open time (identical or conflicting);
  - a non-final candle.
- Bar high/low are chosen by **exact decimal comparison**, never through JS `Number` (distinct prices that collapse to the same double are ordered correctly).

## 3. Feature registry

`vie:features:registry` prints the canonical registry.

| Item | Value |
|---|---|
| Registry hash (17 definitions, v1) | `0dbc0129afaa30ac3745c671bebc234b3fa39664f296aa5700c87e9238803081` |
| Definition hash | SHA-256 of canonical JSON (sorted keys, exact decimal strings) |

Every definition records:
- ID, version, name, group, interpretation, formula, outputs, units and precision;
- input kinds and required fields, provenance, applicability and timeframes;
- window, warm-up, eligibility, missing-data behaviour, zero-denominator behaviour and suppression reasons;
- parameters (`parameterStatus: provisional`), evidence class and associated tests.

**Approval fails closed.** No approval-evidence model exists yet, so `provisional` is the only status that can be stored: the registry validator refuses `approved`, and migration 012 restricts `feature_definitions.parameter_status` to `provisional` with a CHECK. Approving parameters needs a later migration that adds an immutable, attributable approval record and references it.

A changed definition needs a new version. The database rejects different content under an existing `(feature_id, version)`, and versions coexist.

| ID | Group | Summary (full formula in the registry) |
|---|---|---|
| `vie.rvol` | baseline_activity | VIE-001 RVOL: current window turnover ÷ mean of 7 aligned prior windows, via `computeBaselineV2`. No second baseline. |
| `vie.volume_dynamics` | volume_dynamics | Regime (expanding/normal/contracting/quiet), run length, single-window spike vs sustained, abrupt change, acceleration, decay after a surge |
| `vie.volume_persistence` | volume_dynamics | Sustained, recurring, isolated or repeated failed bursts over 12 windows. Unavailable windows break runs and never count as quiet. |
| `vie.trade_activity` | volume_dynamics | Turnover vs trade-count change, average trade notional, driver (turnover-led / count-led) |
| `vie.aggressor_flow` | trade_flow | Buy, sell and unknown turnover and counts; classification coverage; shares |
| `vie.volume_delta` | trade_flow | Delta, normalised delta and dominance. Suppressed below 95% coverage or 20 trades. |
| `vie.cvd_session` | trade_flow | CVD reset at 00:00 UTC. Any ineligible window in scope makes it unavailable; no gap is bridged. |
| `vie.cvd_rolling` | trade_flow | CVD over 24 trailing windows, same eligibility |
| `vie.price_activity` | price_activity | Price/activity combinations (rise or fall on high or low activity, high activity with limited progress) |
| `vie.flow_price` | price_activity | Flow/price divergence and CVD/price divergence |
| `vie.rpi_composition` | classification_diagnostics | RPI share and its shift (where the venue reports RPI) |
| `vie.block_activity` | classification_diagnostics | Block-trade share and its shift (where the venue reports it) |
| `vie.data_quality` | data_quality | Bar state, constituents, unknown-aggressor share, duplicates, integrity warning |
| `vie.xm_activity` | cross_market | Each series' own RVOL compared. Divergence = exactly one side expanding and an RVOL gap of at least 1. |
| `vie.xm_flow` | cross_market | Flow and price direction agreement |
| `vie.xm_synchronized` | cross_market | Synchronised vs isolated expansion, listing qualified and excluded series with reasons |
| `vie.xm_lead_lag` | cross_market | Lagged return correlations (diagnostic). Same pair, allowlist and data-class rules as the other cross-market features. Needs 200 or more aligned complete windows; **never claims** a lead. |

### 3.1 Observations

Each computation yields a `FeatureObservation`. Its identity and content hashes are defined as follows:

| Hash | Definition |
|---|---|
| `identityHash` | `hash({definitionHash, scopeKey, timeframe, openTimeMs})`: the calculation identity |
| `observationHash` | Hash of the full body: values, availability, reasons, inputs (exact input bar hashes), baseline policy and observation hash, data class and evidence class |

Unavailable observations always carry reasons, and their numeric values are nulled. Available values are exact decimal strings.

The `availability` vocabulary:
- `available`;
- input states: `missing_input`, `insufficient_history`, `stale_input`, `incomplete_input`, `degraded_input`, `sequence_gap`, `unverified_mapping`, `unsupported_timeframe`, `invalid_provenance`, `not_reported`;
- arithmetic and threshold states: `zero_denominator`, `below_floor`, `classification_insufficient`, `insufficient_trades`;
- cross-market states: `missing_counterpart`, `incompatible_pair`, `mixed_data_class`, `not_in_allowlist`, `insufficient_qualified_series`, `insufficient_aligned_observations`.

Data class is `fixture`, `synthetic`, `local_import`, `exchange` or `mixed`. It maps to an evidence class:

| Data class | Evidence class |
|---|---|
| `fixture`, `synthetic`, `mixed` | `fixture_not_evidence` |
| `exchange`, `local_import` | `real_data_research_not_validated` |

The database enforces this mapping.

**No future data.** `SeriesFeatureEngine.bar(t, asOf)` throws on access after `asOf`. RVOL receives only the current window and its seven aligned candidates. Tests confirm that truncating every series after `t` changes no observation or event at or before `t`.

## 4. Cross-market rules

- **Comparable pairs:**
  - spot vs perpetual: same venue and instrument;
  - venue vs venue: same product and instrument;
  - asset vs asset: same venue, product and quote asset.
  - Anything else is `incompatible_pair`.
- **No pooling.** Raw turnover is never pooled or compared across markets. Comparisons use each series' own RVOL and normalised flow.
- **Alignment.** Windows must share the same UTC open time (tolerance 0).
- **Missing counterpart is not divergence.** A missing or unavailable counterpart gives `missing_counterpart` with `divergence: false`.
- **No mixing.** Mixed data classes are refused.
- **Allowlist:** BTCUSDT, ETHUSDT, SOLUSDT. For stored data, the CLI additionally requires approved mappings. These rules apply to every cross-market feature, `vie.xm_lead_lag` included. A refused pair reads no source windows and carries a typed reason (`incompatible_pair`, `not_in_allowlist:<instrument>`, `mixed_data_class:<a>/<b>`).
- **Trade evidence.** `vie.xm_activity` and `vie.xm_synchronized` carry `minTradeCount`: the smallest trade count among the contributing series. It is null when any of them is unknown. `vie.rvol` carries its window's `tradeCount`.
- **Lead/lag provenance.** `vie.xm_lead_lag` records two input refs, one per series:
  - kind (`trade_aggregate_bars` or `candle_bars`), scope key, first and last source-window open time, and window count;
  - a hash of the exact `(openTime, return, source bar hash)` tuples read.
  - Series A is read over `[t − (lookbackWindows − 1), t]`; series B additionally reads `maxLag` earlier windows. Nothing after `t` is read.
  - Values include the aligned-window count and range (`alignedObservations`, `alignedFirstOpenTimeMs`, `alignedLastOpenTimeMs`). Provenance is identical on replay and independent of input order.

## 5. Anomaly engine

| Item | Value |
|---|---|
| Policy | `vie-anomaly-v1-proposed-1`: provisional (the only status the validator and the database accept), `use: research_only`, `notificationAllowed: false` |
| Policy hash | `f4bebe0fa9acf0ff1d0bbc9d6e050c79f06f570606ff1c95939e7ba33fadf564` |

- **Market classes (14):**
  - `isolated_volume_spike`, `persistent_volume_expansion`, `activity_drought`, `turnover_acceleration`;
  - `buy_dominant_flow`, `sell_dominant_flow`;
  - `price_volume_divergence`, `flow_price_divergence`, `cvd_price_divergence`;
  - `spot_perpetual_divergence`, `cross_venue_divergence`, `cross_asset_synchronized_activity`;
  - `unusual_rpi_composition`, `unusual_block_activity`.
- **Data-quality class (1):** `ingestion_integrity_warning`.
  - A window with an integrity warning makes the market classes ineligible: they are suppressed, never detected.
  - Data-quality problems never become market anomalies, and the database enforces class ⇔ kind.
- **Confirmation.** An isolated spike is confirmed one window later. The first window of what becomes a sustained expansion is therefore not misclassified.
- **Severity** (`low`/`medium`/`high`) and **confidence** (`limited`/`moderate`/`strong`) are **ordinal rules, not probabilities.**
  - A single window is capped at `medium` severity.
  - Fewer than 20 trades, **or trade evidence that is not reported**, caps severity at `low`. This applies to every market class. For cross-market classes the evidence is the carried `minTradeCount` (the weakest contributing series); there is no bypass.
  - Confidence: `moderate` needs 2 or more windows or corroboration; `strong` needs 3 or more windows and corroboration.
- **Identity:**
  - `idempotencyKey = hash({class, scopeKey, timeframe, startOpenTimeMs, policyHash, registryHash})`.
  - `eventId = hash({idempotencyKey, revision})`.
  - Episode start is found by walking back up to `maxEpisodeWindows` (48), so an episode's ID does not depend on where a scan begins.
  - The pair-scan lookback before the range is `policy.maxEpisodeWindows × timeframe` (`pairLookbackStartMs`), never a constant. A policy with a different cap is honoured.
  - A result includes every observation its events cite, including observations before the requested range.
- **Lifecycle** (append-only):

  | From | Allowed next states |
  |---|---|
  | (new) | `detected` |
  | `detected` | `updated`, `suppressed`, `resolved`, `retracted` |
  | `updated` | `updated`, `suppressed`, `resolved`, `retracted` |
  | `suppressed` | `updated`, `resolved`, `retracted` |
  | `resolved` | `retracted` only (a correction; no market updates) |
  | `retracted` | none (final) |

  Ineligible windows produce `suppressed`, not `resolved`.
- **Corrections.** A replay with different evidence is a conflict unless it is run with `--correction true`. A correction:
  - appends `retracted` to the active revision;
  - stores revision n+1 with `corrects_event_id`;
  - preserves the original evidence.

## 6. Persistence (migration 012)

| Object | Purpose and enforcement |
|---|---|
| `vie.feature_definitions` | Hash PK, unique `(feature_id, version)`, document ⇔ columns, no `1d`, `parameter_status` CHECK allows `provisional` only, append-only |
| `vie.feature_observations` | `observation_hash` PK, `identity_hash` UNIQUE, FK to definition. Availability vocabulary; reasons required when unavailable; data class ⇔ evidence class; baseline hash pair. Append-only. Guard trigger: definition match, unknown definition, supported timeframe. |
| `vie.anomaly_policies` | Append-only; must be `research_only` and `notificationAllowed = false`; `status` CHECK allows `provisional` only (no approval without an approval-record model) |
| `vie.anomaly_events` | Immutable detection record. Unique `(idempotency_key, revision)`; at most one non-retracted revision per key. `notification_state = 'suppressed_research_only'`; `corrects_event_id` iff revision > 1. No delete. The projection (`current_state`, `last_seq`) changes only through history. A deferred trigger requires a history entry in the same transaction. |
| `vie.anomaly_event_history` | Append-only. Contiguous `seq`, `from_state` must equal the current state, legal transition, no going back in time. Maintains the projection. |
| `vie.anomaly_event_evidence` | Event → feature observation links (FK), append-only |
| `vie.anomaly_projection_mismatch(event_id)` | Reconciles projection vs history (NULL = consistent) |

Repository behaviour (`FeatureRepository`, `AnomalyRepository`):
- An identical replay is a no-op. Different content under the same identity raises `FeatureConflictError`, and the batch rolls back.
- Events are written under a per-key advisory lock, so concurrent writers are safe.
- A replay appends only new history entries.

Migrations 011 and 012 are additive. 001–010 are unchanged (zero-line diff against `ab740a0`). The owner review corrected 011 and 012 in place, before merge. No migration was layered on top. The full sequence is validated from baseline through 012: up, fixtures and direct-SQL smokes, down/up/down, then down to 001.

## 7. CLI

| Command | Network | Purpose |
|---|---|---|
| `vie:features:registry` | none | Registry, hashes, provisional parameters |
| `vie:features:compute --timeframe <tf> (--fixture stage7 \| --mapping-id <ids> --from --to) [--persist true]` | none | Compute features; print report and hashes |
| `vie:features:replay ...` | none | Recompute twice and compare with stored observations; exit 1 on any difference |
| `vie:features:report --scope-key --timeframe --from --to` | none (DB) | Stored observations |
| `vie:anomalies:scan ... [--persist true] [--correction true]` | none | Features and anomaly scan |
| `vie:anomalies:report [--scope-key] [--class]` | none (DB) | Stored events with projection check |
| `vie:anomalies:history --event-id` | none (DB) | Lifecycle history |
| `vie:stage7:readiness [--offline true]` | none | Readiness, kept separate per dimension: code, tests, mappings, rights, real data, coverage, operations, evidence, publication (`false`) |

- `--fixture stage7` runs fully offline without a database.
- Database mode reads stored aggregates for **approved** mappings only. The span is at most 31 days and must be aligned to the timeframe.
- Aggregates whose adapter versions are all `fixture*` are labelled as fixtures. Anything else is labelled `exchange` and stays *research, not validated*.

## 8. Verification (what has been shown, and what has not)

Shown, on fixtures and in tests:
- formulas, edge cases, zero vs unavailable, and coverage suppression;
- CVD reset and gaps; no-future-data; deterministic replay;
- cross-market rules; anomaly taxonomy, severity caps and lifecycle;
- idempotent identity, corrections, concurrency, replay after a PostgreSQL restart;
- DB constraints (direct-SQL smokes `test/postgres/smoke_011.sql` and `test/postgres/smoke_012.sql`; negative controls show that both smokes fail against the pre-review 011/012);
- the end-to-end CLI database path.

Reference fixture hashes:

| Run | Result hash |
|---|---|
| 1h fixture run (2,234 observations, 60 events) | `2958741b16390b63ea998aaa7d5bd52bf463bcfa31a0c67c68e7f6b0555a2f48` |
| 15m replay (8,930 observations, 63 events; recomputed twice, identical) | `f453ab5acee046d5f61ac5c9f8e81f91316bc51af3cad9a8a408bbb6bfa67859` |

These hashes changed from the first PR revision because the review fixes changed values (trade evidence on cross-market outputs, lead/lag provenance) and the policy's severity definition. Event counts are unchanged.

Test evidence for the review revision:

| Suite | Result |
|---|---|
| `npm run verify` (all unit tests, including 38 in `test/features/`) | 288 / 288 pass |
| PostgreSQL 17 integration (`test/postgres/run-integration.sh`, including restart/replay, concurrency, correction, the CLI database path) | 61 / 61 pass |
| Migration validation (`test/postgres/validate-migrations.sh`, 001 → 012 and back) | pass |

Each owner-review finding has a regression test:

| Finding | Regression test |
|---|---|
| 1. Exact OHLC extrema | `features.test.mjs` `[review 1]` |
| 2. 011 NULL loopholes | `smoke_011.sql` (21 rejections) |
| 3. Candle input validation | `features.test.mjs` `[review 3]` |
| 4. Lead/lag rules and provenance | `cross-market.test.mjs` `[review 4]` × 2 |
| 5. Cross-market trade-evidence cap | `anomaly.test.mjs` `[review 5]` |
| 6. Approval fails closed | `smoke_012.sql` (approved definition and policy rejected), `anomaly.test.mjs` `[review 6]` |
| 7. Policy-driven pair lookback | `anomaly.test.mjs` `[review 7]` |

Not shown:
- Any behaviour on real market data.
- Threshold calibration, or the statistical validity of any class.
- Lead/lag relationships.
- Live collection, operational readiness, publication.

The fixtures are constructed so that scenarios occur. Detecting them shows that the software behaves as specified, not that it detects anything in markets.

## 9. Known limitations

- **RPI and block trades.** RPI turnover is not split by aggressor side, so flow features do not separate RPI flow. Block-trade *count* is not recorded, only turnover.
- **Approximate statistics.** Lead/lag returns and correlations use double precision (diagnostic, 6 decimal places). The source bars they read are identified exactly by hash. All other arithmetic is exact decimal.
- **No approval path.** Parameters and policies cannot be approved until an approval-evidence model (an immutable, attributable record) is designed and migrated.
- **Finding 7's test** checks the lookback helper directly and runs a 60-window policy end to end. The fixtures have no pair episode longer than 48 windows, so no fixture event exercises the difference between the old constant and the policy value.
- **Thresholds and allowlist.** All thresholds and the anomaly policy are provisional and need an owner decision. The cross-market allowlist is fixed to BTC/ETH/SOL USDT.
- **External blockers.**
  - No trade source is rights-approved for collection, and no real data has been collected.
  - Regional connectivity and live-feed validation remain open (issue #3).
  - Publication and notification are disabled.
