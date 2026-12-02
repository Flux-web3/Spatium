# VIE-004: constrained benchmark portfolio, period reports and read-only publication

**Status (1 December 2026):** implemented and tested locally on branch `feat/vie-v004-portfolio-reporting-v1` (stacked on PR #10, itself stacked on PR #7). **Not merged, not deployed, not run on real market data, no owner-approved benchmark policy, publication service disabled.** Every result in this repository comes from deterministic synthetic fixtures. Nothing here is a track record, a validated strategy or a live service.

Decision records: [ADR-0008 benchmark portfolio](DECISIONS/0008-constrained-benchmark-portfolio.md), [ADR-0009 publication layer](DECISIONS/0009-read-only-publication-layer.md). Upstream: [RESEARCH-ENGINE.md](RESEARCH-ENGINE.md).

```
forward-shadow signals (typed lifecycle) ─┬─▶ per-signal independent ledger (vie-shadow-sim-v2)          ─┐
candles (provenance-classed)  ────────────┤                                                              ├─▶ UTC period report snapshots ─▶ sanitized publication (vie_pub) ─▶ read-only API + dashboard
benchmark policy (immutable version) ─────┴─▶ constrained benchmark portfolio (vie-portfolio-engine-v1) ─┘      (immutable revisions,          (allowlisted fields,          (viewer grants, GET only,
                                                                                                                 durable jobs + leases)         reader role)                  disabled by default)
```

| Component | Location |
|---|---|
| Policy contract, execution/cost profile, margin tiers, leverage | `packages/performance/src/{policy,execution,margin}.ts` |
| Portfolio engine, outcome statistics | `packages/performance/src/{engine,stats}.ts` |
| UTC periods, report builder | `packages/performance/src/{periods,reports}.ts` |
| Publication projection (allowlist) | `packages/performance/src/publication.ts` |
| Schema | `db/migrations/005_portfolio_reporting.{up,down}.sql` |
| Repositories (policies, runs, snapshots, jobs, viewer grants, publication) | `packages/persistence/src/performance-repository.ts` |
| Report service, scheduler pass, publication build | `apps/worker/src/performance-service.ts` |
| Operator commands | `apps/worker/src/admin.ts` (`policy:*`, `reports:*`, `portfolio:reconcile`, `publication:build`, `viewer:*`) |
| Read-only API + dashboard | `apps/publication/src/` |

## 1. Two views, never merged

1. **Per-signal independent ledger** — each signal alone, normalised quantity, under its simulation's cost model. Answers "what did this signal do".
2. **Constrained benchmark portfolio** — all eligible signals compete for one finite pool of virtual capital, margin, slots and exposure under one immutable policy version. Answers "what would the bot have done with finite capital".

Reports and the dashboard always show them side by side with their own units (fractions of entry notional vs. policy currency). The portfolio reprices fills from each signal's reference prices with the policy's execution profile; it never modifies a signal or its per-signal simulation.

## 2. Benchmark policy (`vie-benchmark-policy-v1`)

Immutable, versioned, hashed. Owner values are nullable and **none has a default**: `currency`, `startingCapital`, `sizing` (`fixed_fractional_risk` | `fixed_notional_fraction`), `quantityScale`, `maxConcurrentPositions`, `maxGrossExposureFraction`, `maxNetExposureFraction`, `maxRiskFractionPerPosition`, scoped `exposureLimits` (venue/product/symbol), `compounding`, `execution` (cost profile), `effectiveFromMs`. Fixed rules: admission ordering `vie-admission-order-v1`, perpetual leverage `"10"` (1–10 allowed, **25x unconfigurable**), perpetuals require venue margin tiers and available funding.

| Purpose / status | Runnable | Notes |
|---|---|---|
| `official` / `draft`, `awaiting_owner_approval` | no → `not_configured` | Canonical draft `vie-benchmark@draft-1` has every owner value null |
| `official` / `approved` (+ approver, time, all values) | yes, official mode | Approval = registering a new immutable version; nothing is edited in place |
| `test_only` / `test_fixture` | yes, **test mode only** | Never approvable, refused by official mode (code + DB trigger), refused by production publication (code + DB CHECK) |

An unapproved or incomplete policy produces **no monetary rows**: candidates are recorded as `policy_not_approved` in the funnel and the report shows `not_configured`. Normalised per-signal metrics remain available.

## 3. Portfolio engine (`vie-portfolio-engine-v1`)

- **Ordering** (`vie-admission-order-v1`): by event time; at equal timestamps funding accrues first, then exits (releasing capacity), then not-filled records, then admissions by (signal issue time, signal id). Valuation marks at candle closes come last. Row order, object iteration and worker scheduling never matter; duplicate deliveries count once.
- **Sizing:** capital basis = starting capital (non-compounding) or starting capital + realized net (compounding). Fixed-fractional risk sizes on (entry fill − initial stop); quantity is rounded down to `quantityScale`.
- **Admission checks, in order** (first failure is the typed reason): `unsupported_instrument`, `data_ineligible`, `costs_unavailable`, `funding_unavailable`, `risk_limit`, `no_fill_liquidity`, `position_size_below_minimum`, `liquidation_check_unavailable`, `leverage_exceeds_tier`, `liquidation_before_stop`, `concurrency_limit`, `gross_exposure_limit`, `net_exposure_limit`, `scope_exposure_limit`, `insufficient_capital` (Spot) / `margin_unavailable` (perpetual). A capacity failure that would have passed against the state before same-timestamp admissions becomes `same_timestamp_capacity_conflict` (with the underlying limit). `policy_not_approved` applies when the policy is not runnable.
- **Exposure** is measured at entry-fill cost basis of the remaining quantity; long-only, so net = gross.
- **Partial fills:** `candle_volume_participation_v1` caps the filled quantity at a declared share of the fill candle's base volume (approximate); the unfilled remainder is cancelled. `none_full_fill_assumed` is labelled as such.
- **Exits** follow the signal's legs: partial exits keep the signal's exit fraction (rounded down), the final exit closes the remainder. Stops, rule exits and partial exits are separate event types.
- **Spot:** cash pays notional + fee; no leverage, margin or funding (funding inputs for a Spot series are ignored).
- **Perpetual:** cash pays fee and reserves initial margin = notional / leverage (ceil, 40 dp); margin is released pro rata on exits. Funding is charged on the open quantity at the candle open of each funding time. Leverage never multiplies P&L.
- **Accounting identity**, asserted after every ledger row and again in SQL: `start + realizedNet = cash + reservedMargin + spotCostBasis + openEntryFees + openFunding`. Marked equity = start + realized net + unrealized net (unrealized excludes not-yet-incurred exit costs).
- **Events** (append-only, contiguous sequence, non-decreasing time): `candidate_admitted|rejected|not_filled`, `position_opened`, `entry_partially_filled|entry_completed`, `costs_allocated`, `margin_reserved|released`, `position_partially_exited|stopped|exited_rule|closed`, `funding_payment|funding_unavailable`, `mark_to_market`, `replay_revision`. Each carries a stable id, idempotency key, sequence, time, position/signal reference and provenance.
- **Replay:** same inputs + policy ⇒ byte-identical result (`resultHash`), including after a database reload.

### Leverage, margin and liquidation

- 10x default for linear perpetuals; 25x is disabled and cannot be configured (validator, DB CHECK on the policy document, DB CHECK on positions).
- Margin tiers (`vie-margin-v1`) are typed (venue, symbol, settlement asset, brackets, max leverage, maintenance rate and amount, source kind, effective time, liquidation model). Only `isolated_linear_long_v1` is implemented, and only for a table that declares it: `liq = (Q·E − M − A) / (Q·(1 − mmr))`, fees excluded, candle close as a mark-price approximation.
- **No authoritative tier source is integrated.** Binance USDⓈ-M leverage brackets (`GET /fapi/v1/leverageBracket`) are a signed USER_DATA endpoint (excluded: no credentials; the HTTP client refuses the path). Bybit's public risk-limit endpoint (`GET /v5/market/risk-limit`) is pending the Bybit API-terms clarification: only an offline exact validator (`parseBybitRiskLimits`) exists, and `marginTableFromRiskTiers` refuses until rights, liquidation formula, position mode, bracket basis and effective date are evidenced. See [`config/cost-and-margin-source-register.v1.json`](../config/cost-and-margin-source-register.v1.json). Every perpetual is therefore `liquidation_check_unavailable` and ineligible for the portfolio. Test fixtures use clearly labelled `test_fixture` tables.

### Execution and cost profile (`vie-execution-profile-v1`)

Per-venue/product maker/taker fee schedule with references, half-spread, slippage, latency, `next-open-v1` candle fill model (always `approximate: true`), market impact `not_modelled_no_depth_data`, partial-fill model. Any unknown fee/spread/slippage ⇒ no cost model for that venue/product ⇒ the portfolio rejects (`costs_unavailable`) and the per-signal view is gross-only. A later depth-aware profile can be added under a new version without changing stored results.

## 4. Per-signal ledger changes (vie-shadow-sim-v2)

Defects fixed from PR #10 (each with a regression test):
- **Missing funding was treated as zero for perpetual net P&L.** Net is now `null` with `netCompleteness = funding_missing` (`realizedNetExcludingFundingPnl` is a labelled diagnostic, never net).
- **Gap through a stop:** the stop event recorded the stop as the execution reference, so a gapped stop either crashed the ledger (with costs) or overstated gross P&L. `stop_hit` now carries an optional `referencePrice` (only when it differs from the stop; old histories are unchanged).
- **Profit factor and expectancy** were computed on gross returns when costs were missing; they are now net-only, with labelled `grossExpectancy`/`grossProfitFactor`.
- **Walk-forward's gross objective** selected on net expectancy; it now uses gross expectancy.
- **Simulation persistence** silently accepted a different simulation under an existing key; it now compares a content hash and refuses conflicts.

## 5. Period reports (`vie-reports-v1`)

- **Periods (`vie-utc-periods-v1`):** UTC day `YYYY-MM-DD`, ISO week `YYYY-Www` (Monday–Sunday, ISO week-year), month `YYYY-MM`, quarter `YYYY-Qn`, year `YYYY`; half-open `[start, end)`.
- **Cutoff:** min(period end, as-of). Complete periods include events strictly before the end (an event at a boundary belongs to exactly one period); partial periods include events at the cutoff instant and are labelled `partial`. Opening equity comes from the same exclusive-cutoff valuation the previous period closes with, so adjacent periods chain exactly.
- **Funnel:** qualified, pending entry, triggered, missed (entry not executable), no-fill, expired, invalidated, cancelled, open at cutoff, closed in period, suppressed/rejected evaluations by status, portfolio partial fills and capacity/policy skips. `observations` and `developing` are `null` with an explicit "not produced by current strategies" note; no state is conflated with another.
- **Independent metrics (`vie-metrics-v2`):** wins/losses/breakeven, win rate (completed only), averages, net expectancy and profit factor (net-only), gross equivalents, return sums, cumulative-return drawdown, streaks incl. current, average R, MFE/MAE (per signal), holding time, exit reasons, fee/spread/slippage/funding as fractions of notional, realized vs unrealized, net completeness counts, sample adequacy (`no_sample`, `statistically_insufficient` < 30, `small_sample` < 100).
- **Portfolio metrics (`vie-outcomes-v1`):** opening/closing equity, period return, realized gross/net, unrealized at cutoff, fees/spread/slippage/funding, margin reserved/released, exposure, admissions and rejections by reason, outcome statistics (net-based), drawdown/peak/trough within the period, equity curve, sample adequacy — or `not_configured` with the missing values.
- **Snapshots** are immutable rows keyed by `scope|kind|label|policy@version`; the same inputs return the existing revision; changed inputs create revision n+1 that supersedes the latest, with a reason (`period_progressed_new_data`, `inputs_changed_correction` or an operator reason). The portfolio run behind each report is stored and reconciled.
- **Scheduler:** jobs are derived from the calendar (every completed period of every kind since the first signal), so missed periods are caught up automatically. A cluster-wide advisory lock stops concurrent schedulers; job leases survive crashes (expired leases are reclaimed); failures are recorded with the error and retried on later passes up to an attempt limit (never in a tight loop). Disabled unless `VIE_REPORTS_ENABLED=true` or run by command.

## 6. Publication and dashboard

- **Projection (`vie-publication-v1`):** only forward-shadow bot signals and forward-shadow report snapshots, built field by field from explicit allowlists (`PUBLISHED_SIGNAL_FIELDS`, `PUBLISHED_SNAPSHOT_FIELDS`), verified in code and by a DB CHECK (`vie.jsonb_has_exact_keys`). Public ids are one-way hashes; no internal ids, users, accounts, balances, fills, settings, journals or credentials exist in the model.
- **Data class (fail closed):** `exchange` only for an `exchange_rest` series whose every stored candle came from an official kline endpoint; otherwise `synthetic` or `local_import`. **Production mode refuses anything but exchange data and any test-only policy** (code + DB CHECK). Since migration 006, production publication also requires `vie.series_publication_refusal` to be NULL for every series behind a published signal: an approved `third_party_display` (or `commercial_use`) entitlement; private-research approvals, archive imports and Binance Vision provenance never qualify. Today every series is refused (no such approval exists). `test_demo` labels every record "TEST / SYNTHETIC DATA".
- **Database:** sanitized tables live in schema `vie_pub`; the `vie_publication_reader` role has only `USAGE` on `vie_pub`, `SELECT` on four views (current publication only) and `EXECUTE` on the token-check function. It cannot read schema `vie` or write anything (tested). Publication runs are audited in `vie.publication_runs`; publishing identical content is a no-op.
- **API (`apps/publication`):** GET/HEAD only; `/api/v1/{overview, reports, reports/:kind/:label, signals, signals/:id, methodology, data-quality, health}`; strict parameter allowlists and patterns, page size ≤ 100, keyset cursors, rate limit per client, CSP and other security headers, generic errors, no CORS. Every other path is 404 and every other method 405.
- **Authentication:** viewer grants (`vie.viewer_access_grants`) store only SHA-256 token hashes, expire, and are revocable once (never deleted or edited). A missing authenticator denies everything. The static test token is refused in production.
- **Dashboard:** static, framework-free, read-only; prominent "SHADOW / SIMULATED — NOT LIVE TRADING PERFORMANCE" banner; overview, reports (period bars, equity curve, funnel, both views, versions, limitations), signals (filters, pagination), data quality, methodology. Gross-only, not-configured, insufficient-sample, partial and test/synthetic states are labelled. Values are rendered with DOM text APIs only.
- **Disabled by default:** the service refuses to start without `VIE_PUBLICATION_ENABLED=true`; production requires `verify-full` TLS to the database. No service is deployed (ADR-0009).

## 7. VIE-004 acceptance checklist (signal-performance spec §8)

| # | Criterion | Status |
|---|---|---|
| 1 | Immutable signal record and full append-only lifecycle with reason codes | **Complete** (PR #10 + funnel; observations/developing not produced by S05) |
| 2 | Every eligible triggered signal evaluated regardless of users | **Complete** (no user layer exists; inclusion has no user input) |
| 3 | Skipping cannot remove a signal or change its result | **Complete by construction**; no user layer to test against yet |
| 4 | Deterministic replay | **Complete** (portfolio, reports, publication; verified after DB reload) |
| 5 | Duplicates/revisions cannot duplicate simulated trades | **Complete** |
| 6 | Independent and constrained portfolio reported separately | **Complete** (portfolio monetary output needs an approved policy) |
| 7 | Cost, fill, partial-fill, funding, leverage, margin, gap assumptions stored; unknown ≠ zero | **Complete** for stored assumptions; **blocked** for real fee schedules and funding history |
| 8 | 10x default; 25x only after approval; Spot never leveraged | **Complete** (25x unconfigurable) |
| 9 | Risk, margin, exposure, liquidation checks before admission; unsupported semantics fail closed | **Partial**: implemented and fail-closed; **blocked** on authoritative venue tiers, so perpetuals are ineligible |
| 10 | Daily/weekly/monthly/quarterly/yearly reports reconcile; realized vs unrealized | **Complete** (synthetic data) |
| 11 | Deterministic metric definitions, denominators, samples | **Complete** |
| 12 | Shared read-only dashboard with every eligible signal, SHADOW / SIMULATED | **Implemented, not deployed**; hosting/access decision pending (ADR-0009) |
| 13 | No user data in the shared dashboard | **Complete** (allowlists, reader role, negative tests); privacy review of a deployed instance pending |
| 14 | No trading credential, private endpoint, order path | **Complete** |
| 15 | Corrections append-only with versions preserved | **Complete** |

Owner decisions still required: benchmark currency, starting capital, sizing, concurrency/exposure limits, compounding, quantity scale and effective date; approved fee schedules and cost assumptions per venue/product; a rights-cleared funding-history source; an authoritative margin-tier source; the 25x calibration policy (if ever); publication hosting, viewer access policy and whether an unauthenticated URL is ever allowed.

## 8. Test traceability (required cases)

Unit: `test/performance/portfolio.test.mjs` (P), `test/performance/reports.test.mjs` (R), `test/publication/server.test.mjs` (S). Integration (PostgreSQL 17): `test/integration/performance.integration.mjs` (I). Smoke: `test/postgres/smoke_005.sql` (M).

| # | Case | Tests |
|---|---|---|
| 1 | Profile validation | P "benchmark policy validation"; M |
| 2 | Unapproved profile → no official monetary report | P "unapproved or incomplete official profile"; I "benchmark policies…"; I "owner approval flow" |
| 3 | Test-only profile never production-active | P "test-only profile can never become approved"; I (DB trigger); M; R/S production refusal |
| 4 | Chronological processing | P "processed chronologically" |
| 5 | Same-timestamp ordering | P "same-timestamp candidates" |
| 6 | Concurrency limit | P "concurrent-position limit" |
| 7 | Insufficient capital | P "insufficient capital" |
| 8 | Gross exposure | P "gross-exposure limit" |
| 9 | Net exposure | P "net-exposure limit" |
| 10 | Duplicate idempotency | P "duplicate signal delivery"; I "portfolio runs … idempotent" |
| 11 | Rejected stay in funnel | P "rejected and unfilled candidates" |
| 12 | Partial fills | P "partial fills are bounded" |
| 13 | Partial exits | P "partial exits scale" |
| 14 | Quantity conservation | P "partial exits scale…"; I (DB CHECK + reconciliation) |
| 15 | Reserved margin reconciliation | P "perpetual margin is reserved"; I (`portfolio_reconciliation`) |
| 16 | Released margin reconciliation | P "perpetual margin … fully released" |
| 17 | Open-position mark-to-market | P "open positions are marked" |
| 18 | Replay identical | P "replay … byte-for-byte"; I end-to-end restart |
| 19 | Spot no perpetual leverage | P "Spot positions get no leverage" |
| 20 | Spot no funding | P same; DB CHECKs |
| 21 | 10x default | P "perpetual margin is reserved at 10x" |
| 22 | 25x refused | P "25x can never be assigned"; M |
| 23 | Leverage never multiplies P&L | P "leverage changes margin, never fixed-notional P&L" |
| 24 | Unsupported tiers → ineligible | P "perpetuals without venue margin tiers…" |
| 25 | Missing funding ≠ zero | P same; `test/research/s05-replay.test.mjs` "perpetual funding is never fabricated" |
| 26 | Missing costs → no complete net | P "missing fee, spread or slippage" |
| 27 | Gross-only labelled | P same; R "profit factor and expectancy need complete net results" |
| 28 | Candle fills approximate | P "candle-only fills are always labelled approximate" |
| 29 | Gaps and same-bar policy | P "a gap through the stop fills at the worse open" |
| 30 | UTC daily | R "daily periods" |
| 31 | ISO weeks | R "ISO weeks" |
| 32 | Month/quarter/year | R "month, quarter and year boundaries" |
| 33 | Snapshot idempotency | R "report snapshots are idempotent"; I "report snapshots…" |
| 34 | Corrections → new revision | I "report snapshots: … new revisions with lineage" |
| 35 | Totals reconcile to ledgers | R "period reports reconcile to the ledgers"; I reconciliation |
| 36 | Realized vs unrealized | R same; P "open positions are marked" |
| 37 | Open never in win-rate denominators | R same; P same |
| 38 | Breakeven breaks streaks | R "breakeven ends winning and losing streaks" |
| 39 | PF/expectancy need valid net | R "profit factor and expectancy need complete net results" |
| 40 | Insufficient samples labelled | R "insufficient samples are labelled" |
| 41 | Missing costs → no artificial net | R same as 39 |
| 42 | Views separate | R "independent and benchmark-portfolio views stay separate" |
| 43 | All eligible signals published | R "publication includes every eligible bot signal"; I end-to-end (paged API) |
| 44 | Non-followed included | R same; I end-to-end |
| 45 | User records excluded | R "exactly the allowlisted fields"; I end-to-end (no ids/private fields) |
| 46 | Allowlist enforced | R same; M (`jsonb_has_exact_keys`) |
| 47 | Reader role cannot read private tables | I "publication role reads only…" |
| 48 | Reader role cannot write | I same |
| 49 | Unauthorized denied | S "unauthorized viewers are denied"; I end-to-end |
| 50 | Expired/revoked denied | I end-to-end; M; I CLI revoke |
| 51 | No admin endpoint | S "no administrative … endpoint" |
| 52 | No order/position/exchange endpoint | S same |
| 53 | Injection / unbounded queries | S "viewer input is validated" |
| 54 | SHADOW / SIMULATED labels | R "published results are labelled"; S; I end-to-end |
| 55 | Synthetic never in production | R same; I publication + CLI refusal; M |
| E2E | Candles → signals → simulation → portfolio → reports → publication → API → dashboard, identical after restart | I "end-to-end …"; dashboard rendered with Playwright in light/dark against the API (manual visual check, not an automated test) |

## 8a. Durability (VIE-002)

Portfolio runs, ledgers, valuations, report snapshots and publication projections are protected retention classes (never deleted by the retention engine), are included in every encrypted backup, and are reconciled after restore (SQL portfolio reconciliation and report content-hash recomputation; publication-reader isolation is re-checked). Notification delivery outcomes cannot change portfolio or report state (tested). See [VIE-002-OPERATIONAL-DURABILITY.md](VIE-002-OPERATIONAL-DURABILITY.md).

## 9. Limitations

- Synthetic data only; no exchange history, entitlement, fee schedule, funding history or margin tiers are available, so no real track record or perpetual portfolio exposure exists.
- Candle fills are approximate; no depth, queue position or market impact.
- Exposure uses entry-cost basis; the engine is long-only (S05).
- Reports recompute from all stored signals each pass (fine at current scale; not optimised for years of minute data).
- The dashboard is untested with assistive technology beyond semantic markup and keyboard row activation.
