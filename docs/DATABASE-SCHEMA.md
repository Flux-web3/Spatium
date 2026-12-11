# SPATIUM — VIE PostgreSQL Schema & Persistence Contract

**Product:** SPATIUM is an independent crypto-only market-intelligence and signal product. VIE is its Volume Intelligence Engine. The only supported asset classes are crypto Spot and linear perpetual markets; FX, metals, commodities, equities and other non-crypto markets are out of scope. SPATIUM is separate from FortaFlow.


**Status (7 December 2026):** Migrations 001–012 are integrated into `main` through PRs #7, #10, #11, #14, #15, #16, #17 and #20. Stage 7 PR #20 merged as `955d9f832984a9815daa946d7ead610dd9ad07b4`; PR-head CI [47503975744](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47503975744) passed. Post-merge `main` CI [47715785951](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47715785951) passed on merge commit `955d9f8`. No production database exists and nothing is deployed.

## Scope

This schema supports SPATIUM's independent, private crypto VIE only. No non-crypto instrument adapters, exchange orders, positions, account balances, withdrawals, trading keys or execution tables are included.

## Migrations

- Up: `001_initial`, `002_rpi_reporting`, `003_ingestion_runtime`, `004_research_engine`, `005_portfolio_reporting`, `006_market_data_qualification`, `007_operational_durability`, `008_signal_lifecycle_integrity`, `009_baseline_policy_framework`, `010_s05_research_experiments`, `011_trade_flow_breakdown`, `012_vie_feature_store` (`db/migrations/*.up.sql`)
- Down: reverse order (lossy; disposable databases only)
- Application runner: `node apps/worker/dist/admin.js migrate` (advisory lock, one transaction per migration, SHA-256 checksums recorded and verified); the worker validates versions/checksums at startup and never migrates implicitly
- Smoke fixtures: `test/postgres/smoke.sql`, `smoke_003.sql`, `smoke_005.sql`, `smoke_006.sql`, `smoke_007.sql`, `smoke_008.sql`, `smoke_009.sql`, `smoke_010.sql`, `smoke_011.sql` and `smoke_012.sql`; runner `test/postgres/validate-migrations.sh`
- Integration tests: `test/integration/*.integration.mjs` (ingestion, lifecycle integrity, baseline/research readiness, forward shadow, portfolio and research CLI) via `test/postgres/run-integration.sh`
- Namespace: `vie`

The initial down migration drops the entire VIE schema. It is suitable for the disposable CI database only. Do not apply it to a data-bearing environment without a separately approved backup and rollback plan.

## Table model

| Table | Role |
|---|---|
| schema_migrations | Applied migration versions |
| instruments | Canonical asset pairs |
| provider_entitlements | Provider, venue, product, dataset, channel, purpose and territory rights records |
| venue_instrument_mappings | Versioned venue symbol, product, source quantity unit and contract multiplier |
| ingestion_checkpoints | Per-mapping stream position and recovery state |
| market_aggregates_1m | Provenance-, quality- and RPI-classification-aware one-minute market observations |
| baseline_snapshots | Seven-calendar-day arithmetic-mean snapshots with sample count and policy version |
| strategy_definitions | Stable strategy identity and lifecycle |
| strategy_versions | Immutable strategy rule/parameter versions |
| evidence_snapshots | Immutable evidence and source references |
| signals | Current informational signal projection |
| signal_events | Append-only signal lifecycle |
| notification_outbox | Durable Telegram/WhatsApp message intent and retry lease |
| notification_attempts | Append-only provider delivery outcomes |
| watchlists / watchlist_members | Private watchlists tied to exact venue mappings |
| owner_preferences | Private alert/settings JSON |
| audit_events | Append-only configuration and governance history |

## Important constraints

### Exact numeric representation

Financial and market quantities use PostgreSQL NUMERIC. No FLOAT, REAL or DOUBLE PRECISION fields are used for prices/quantities/turnover. The application must preserve decimal strings and use deterministic decimal arithmetic.

### Venue and contract semantics

Every mapping preserves venue, product and instrument identity. Source quantity is typed as base-asset units or contracts. A verified contracts mapping requires a positive contract-size conversion to base-asset units. No multiplier is inferred from a ticker symbol. For Bybit linear products, the source volume unit must be confirmed against current instrument metadata and the official kline base-volume/quote-turnover semantics before a mapping is marked verified.

### Rights gate

A provider entitlement marked approved must have a terms version, rights evidence URI and review timestamp. API reachability alone cannot create an approved entitlement. Migration 006 makes the gate granular and evidence-based (see below).

### Market aggregate quality

A valid aggregate must be complete, fresh, sequence-gap-free and explicitly have 100% coverage. The database distinguishes measured zero from unavailable NULL. Aggregate rows are unique per mapping and one-minute window.

### RPI classification

Migration 002 adds:
- `rpi_classification_status`: `not_reported`, `partial` or `complete`.
- `rpi_quote_turnover`: source-classified RPI quote turnover.
- `non_rpi_quote_turnover`: source-classified non-RPI quote turnover.
- `rpi_unclassified_quote_turnover`: quote turnover whose RPI status was unavailable.

For `partial` and `complete` rows, all three values are required and their exact NUMERIC sum must equal total `quote_turnover`. A `complete` row must have zero unclassified turnover; a `partial` row must have positive unclassified turnover. `not_reported` requires all three amounts to remain NULL. Existing or candle-derived observations are not silently relabelled as zero RPI.

### Baselines

The schema fixes lookback to seven calendar days and statistic to arithmetic_mean. It requires minimum eligible sample count and alignment-policy version to be supplied. It does not select the unresolved sample minimum, intraday alignment, partial-window or seasonality policy.

A ready baseline needs sufficient samples and a non-null mean. Insufficient baselines must have a null mean. A numerical baseline of zero is permitted; downstream RVOL must guard division by zero.

### Immutable records

Triggers reject UPDATE/DELETE on strategy versions, signal events, notification attempts, baseline snapshots, evidence snapshots and audit events. Current projections such as signal state and outbox delivery state remain mutable with corresponding event/history rows.

### Notification outbox

Signal and notification intent should be inserted in the same transaction by the future service. Outbox idempotency key is unique; processing messages carry a lease token and expiry; attempts are appended to notification_attempts.

## CI validation

GitHub Actions launches a disposable PostgreSQL 17 container and:
1. Applies migration 001 and migration 002.
2. Inserts valid fixture records.
3. Tests rights-evidence and contract-size gates.
4. Tests duplicate aggregate protection and valid-coverage requirements.
5. Tests complete and partial RPI breakdown arithmetic and rejects inconsistent sums.
6. Tests insufficient-sample/ready baseline invariants and zero baseline support.
7. Tests signal/evidence/outbox relationships.
8. Tests append-only triggers.
9. Runs migration 002 down, then migration 001 down and checks that the schema is removed.

A successful smoke run proves the migrations and listed constraints work on the CI PostgreSQL version. It does not prove production deployment, backup/restore or application transaction handling.

## Migration 003: ingestion runtime

- `schema_migrations.checksum` (SHA-256 of the applied file).
- `instrument_metadata_snapshots`: append-only exchange metadata (candidate JSON with exact decimal strings, fingerprint, status, endpoint, fetch time).
- `venue_instrument_mappings`: `lifecycle_state` (8 states) consistent with legacy `mapping_status`; retained tick size, quantity step/min/max/max-market, minimum notional/order amount, base/quote precision, contract type, exchange status; quantity-unit evidence; entitlement link and review time; approval/activation/suspension records; metadata check time and drift flag. `source_quantity_unit` is NULL until verified. Constraints require the evidence for each state; a trigger requires an approved, current, matching entitlement for `rights_reviewed`/`approved`/`active`. Legacy rows are demoted to `discovered` (never assumed approved).
- `ingestion_checkpoints`: `last_finalized_window_end` (minute-aligned) and `commit_count`.
- `market_aggregates_1m`: `coverage_state` (`complete` ⇔ `valid`), `covered_duration_ms`, first/last source event IDs and min event time, adapter version list, block-trade classification (same sum rules as RPI), late-event count. `unavailable` rows must have NULL trade count, prices and volumes; `trade_count` may be NULL only when unavailable; taker buy + sell must equal total quote turnover. A trigger rejects trade-derived aggregates for mappings never approved or with a different mapping version.
- `ingestion_gaps`: append-only recovered/unrecoverable gap records (idempotent unique key).

## Migration 004: research engine (VIE-005, VIE-001, VIE-004)

Simulation and research records only. No orders, accounts, balances or keys. Design rationale: [ADR-0006](DECISIONS/0006-typed-signal-lifecycle.md), [ADR-0007](DECISIONS/0007-slot-aligned-volume-baseline.md), [RESEARCH-ENGINE.md](RESEARCH-ENGINE.md).

| Object | Role and enforced invariants |
|---|---|
| `candle_series` | One series per venue × product × symbol × timeframe × source kind × purpose × provider (`exchange_rest`, `fixture`, `local_import`). Provider-scoped `local_import` series keep archives from CryptoDataDownload, Binance Vision and other sources separate. `collection_enabled` requires `exchange_rest` and an entitlement; trigger `candle_series_rights_gate` requires that entitlement to be approved, current, same venue/product and dataset `klines`. `forward_evaluation_enabled` requires collection. Disabled by default. |
| `timeframe_interval()` | Immutable timeframe → interval helper. |
| `market_candles` | Final OHLCV candles. Trigger validates UTC-grid alignment, `close_time = open_time + timeframe` and `close_time ≤ fetched_at` (no incomplete candles); CHECKs enforce positive prices, OHLC ordering and non-negative volumes. Append-only (no UPDATE/DELETE). Unique per series and open time. |
| `candle_conflicts` | Append-only evidence of a provider value that differs from the stored candle; the stored candle is never overwritten. |
| `volume_baseline_observations` | VIE-001 slot-aligned observations: raw volume, baseline mean, sample count, required samples, RVOL, robust median/MAD, outlier/excluded slots, status and policy version. CHECKs: RVOL is present only for `ready` rows, and `warmup`/`insufficient_sample` rows have no mean and fewer than the required samples. The zero-baseline guard is in the calculator (`zero_baseline` status). |
| `research_runs` | Run manifest: engine/lifecycle versions, strategy version, config hash, data snapshot, cost/fill models, funding status, window, manifest hash. |
| `strategy_evaluations` | Append-only per-candle evaluation (status, score, components, decision). A CHECK ties decisions to the evaluation status: a skipped evaluation (stale, unavailable, invalid, not ready) can carry only a non-decision outcome such as `data_stale`, never `no_signal` or `enter`; `enter` requires an `evaluated` row with a `signal_id`. Unique per run, series, config hash and source candle. |
| `signals` (extended) | New state `exited`; `mapping_id` nullable (a signal references a mapping or a candle series); `record_class` `forward_shadow`/`backtest` (backtest ⇔ `research_run_id`); issuance fields (source candle, config hash, data snapshot, quantity, entry deadline, lifecycle version) and projection fields (current stop, closed/remaining quantity, last sequence, terminal reason). Trigger `signals_protect_issuance` rejects issuance changes and DELETE, allows projection changes only together with sequence + 1, and freezes terminal rows. |
| `signal_events` (extended) | `sequence_no`, `event_key` (both unique per signal), typed payload CHECK per event type and to-state; trigger `signal_events_sequence_gate` requires sequence = last + 1 and rejects events after a terminal state. Still append-only. |
| `signal_effective_stop` (view) | Current stop derived from the initial stop and `stop_adjusted` events. |
| `signal_simulation_runs` / `signal_simulation_legs` | Append-only per-signal shadow ledger revisions and legs (entry, partial, final). CHECKs: quantity conservation per status; Spot funding must be `not_applicable` with no funding amount and no leverage; funding amounts only when funding is `available`; net figures and fees require a cost model; MFE ≥ 0 and MAE ≤ 0. |

**Down migration (lossy):** drops the new tables, view and functions, deletes typed and non-mapping signals and their events, and restores the 003 signal constraints. It is validated by `validate-migrations.sh` (004 up over 001–003 data → down → up → down). Do not apply it to a data-bearing database without an approved backup.

## Migration 005: benchmark portfolio, reports and publication (VIE-004)

Merged into `main` via PR #11 on 2 December 2026; not deployed. Design: [VIE-004-PORTFOLIO-REPORTING.md](VIE-004-PORTFOLIO-REPORTING.md), [ADR-0008](DECISIONS/0008-constrained-benchmark-portfolio.md), [ADR-0009](DECISIONS/0009-read-only-publication-layer.md).

| Object | Role and enforced invariants |
|---|---|
| `signal_simulation_runs` (+`content_hash`, `net_completeness`) | vie-shadow-sim-v2. Net results only when complete (`NOT VALID` CHECKs leave v1 rows untouched); perpetual net requires available funding |
| `signal_events` (+CHECK) | Optional `stop_hit.reference_price` (gap through the stop): positive, below the stop, ≥ the fill |
| `benchmark_policies` | Immutable versions (append-only). Test-only ⇒ `test_fixture`; approved ⇔ approver + time; document must match its keys; 25x and leverage outside 1–10 refused |
| `portfolio_runs` | One immutable run per key. Trigger: official runs need an official policy, completed official runs need an approved one, test runs need a test-only policy, policy hash must match. Supersession needs a reason |
| `portfolio_candidates` | Every candidate's decision; typed rejection reasons; admitted ⇔ position |
| `portfolio_positions` | Final position state per run. CHECKs: filled ≤ requested, closed + remaining = filled, closed ⇔ remaining 0; Spot has no leverage/margin/funding; perpetual leverage 1–10 with margin and liquidation price |
| `portfolio_events` | Append-only typed events; trigger enforces contiguous sequence and non-decreasing time; idempotency key unique per run |
| `portfolio_ledger` | Append-only accounting rows; trigger enforces running cash/reserved balances from the starting capital; CHECKs tie margin and funding cash flows together |
| `portfolio_valuations` | Marked equity, exposure and margin per valuation time |
| `vie.portfolio_reconciliation(run)` | Seven SQL checks (accounting identity, running balance, realized vs summary/positions, admissions, exit quantities, open-position margin); run inside the write transaction |
| `report_snapshots` | Immutable revisions per report key with input/content hashes; trigger: a revision supersedes the latest; revision > 1 needs a reason; labelled SHADOW / SIMULATED |
| `report_jobs` | Durable scheduling state (status, attempts, last error, lease owner/expiry, last snapshot) |
| `viewer_access_grants` | SHA-256 token hashes only; expiring; revocable once; never deleted or edited |
| `publication_runs` | Append-only audit of every publication (mode, as-of, source snapshots, counts, content hash, operator) |
| schema `vie_pub` | `published_signals`, `published_snapshots`, `published_methodology` (append-only, exact-key allowlist CHECKs, production ⇒ exchange data and official policy only), `current_publication` pointer, views `v_signals`, `v_snapshots`, `v_methodology`, `v_status`, function `viewer_token_valid()` |
| role `vie_publication_reader` | NOLOGIN; `USAGE` on `vie_pub`, `SELECT` on the four views, `EXECUTE` on the token check. Nothing in `vie`, no writes. Created only when the migration user has CREATEROLE (otherwise skipped with a notice; see OPERATIONS.md) |

**Down migration (lossy):** drops every portfolio, report, job, grant and publication object and the v2 simulation columns; drops the role only if nothing depends on it. Disposable databases only. Resetting a test database now needs `DROP SCHEMA vie_pub CASCADE` as well as `vie`.

## Migration 006: market-data rights and real-data qualification

Merged into `main` via PR #14 on 2 December 2026; no source is approved and no real data is collected. Design: [ADR-0010](DECISIONS/0010-market-data-rights-and-real-data-qualification.md), [MARKET-DATA-RIGHTS-REGISTER.md](MARKET-DATA-RIGHTS-REGISTER.md), [REAL-DATA-QUALIFICATION.md](REAL-DATA-QUALIFICATION.md).

| Object | Purpose |
|---|---|
| `operating_profiles`, `current_territory()` | Append-only record of where SPATIUM runs; entitlements must match the current territory |
| `provider_entitlements` (new columns) | Legal entity, data type, endpoint, register source, terms document/effective/retrieval dates, document SHA-256, relevant clauses, 11 permission columns (storage, retention, historical backtesting, forward research, internal signal, derived data, internal display, third-party display, redistribution, commercial use, service monitoring), territorial constraints, attribution, clarification required, written-clarification reference/date, reviewer, review due date. Statuses add `unknown`, `pending_terms_review`, `pending_written_clarification`, `owner_acceptance_required`, `restricted`, `revoked`. Purposes: `private_historical_research`, `private_forward_research`, `internal_derivation`, `internal_display`, `third_party_display`, `commercial_use` |
| constraints | `approval_evidence` (reviewer, retrieved terms, review date, storage + purpose permission); `vision_scope` (Binance Vision = archive + private historical research only, forward/third-party/redistribution/commercial `not_permitted`); channel/purpose/dataset value checks (NOT VALID: history not rewritten) |
| `entitlement_history` + triggers | Full row history of every insert/update; scope (provider…terms version) immutable; deletes refused |
| view `entitlement_register` | Adds `permission_state` (`approved_<purpose>` or the status) |
| `entitlement_refusal(...)` | The single rights decision: status, effective/expiry, review overdue, venue/product/dataset/channel/purpose/territory match, storage and purpose permission, Vision scope |
| `candle_series.purpose` | `private_historical_research` or `private_forward_research`; identity includes purpose and provider; provider-tagged archive series require matching entitlement provider; forward evaluation only on forward series; archive imports historical-only |
| `series_collection_refusal(series, mode, at)` | Collector gate before the first request |
| trigger `market_candles_rights_gate` | Every candle write re-checks rights (revocation/expiry stop writes immediately); fixtures exempt |
| `series_publication_refusal(series)` | Fixtures, archive imports and Vision provenance never publishable; otherwise needs an approved third-party-display/commercial entitlement |
| `endpoint_access_events`, `endpoint_block_reason()` | Append-only 403/418/451 block and operator clear events |
| `endpoint_qualifications` | Connectivity qualification results (append-only) |
| `candle_fetch_log` | Per-page fetch evidence (counts, invalid samples, page SHA-256) |
| `candle_backfill_checkpoints` | Resumable backfill progress per series and run key (mutable progress row) |
| `candle_coverage_reports` | Deterministic coverage reports, stored once per content hash |
| `runtime_health_samples`, `feed_quality_daily` | Forward data-quality evidence and daily reports |
| `protocol_oos_evaluations` | One-shot final out-of-sample evaluation per protocol hash and series |

**Down migration (lossy):** drops the evidence tables, history and new columns, restores the 003/004 gate functions, maps new statuses to the nearest old status, removes empty forward-duplicate series and fails loudly if a forward series holding candles would collide with the old identity.

## Migration 007: VIE-002 operational durability

Merged into `main` via PR #15 on 2 December 2026; not deployed. Design: [VIE-002-OPERATIONAL-DURABILITY.md](VIE-002-OPERATIONAL-DURABILITY.md), [ADR-0011](DECISIONS/0011-transactional-outbox-and-telegram-delivery.md), [ADR-0012](DECISIONS/0012-retention-backup-encryption-and-restore-verification.md).

| Object | Purpose |
|---|---|
| `notification_outbox` (extended) | Typed states (pending … cancelled), source kind (signal event/issuance, system alert, test), strategy, record class, data quality/class, provenance, policy version, rendered text + SHA-256, payload SHA-256, lease owner, suppression/failure/uncertainty/resolution fields. Checks: lease consistency, production never non-exchange data, suppressed needs a reason. Intent immutable after enqueue; deletes only inside an authorised retention run. |
| `notification_transitions` | Allowed transitions (append-only), enforced by `guard_notification_outbox` |
| `notification_state_events` | Append-only history of every state change (actor, reason, lease) |
| `notification_attempts` (extended) | Attempt sequence (unique), worker, lease token/expiry, start/end, HTTP status, safe error class, retry-after, `delivery_uncertain`, adapter |
| `operational_alert_state` / `operational_alert_events` | Durable alert deduplication; transition / emitted / suppressed / recovery events (append-only) |
| `retention_policies`, `retention_holds`, `retention_runs`, `retention_actions` | Versioned immutable policies, holds, plan/dry-run/apply runs (apply needs authorization), append-only actions |
| `reject_mutation_unless_retention()` | Governed tables (health samples, fetch log, endpoint qualifications, notification attempts/state history) allow DELETE only inside an applying run whose plan lists the table |
| `entitlement_refusal` (replaced) | Also refuses collection when `retention_permission` is not `permitted` (`retention_basis_not_established`) |
| `backup_jobs` | Durable backup jobs; partial unique index allows one running job |
| `backup_manifests`, `restore_tests` | Append-only manifests (key reference only) and restore-test reports |

**Down migration (lossy):** restores the 006 rights function and 001 outbox shape; drops alert, retention, backup and restore tables; maps new states back; removes outbox rows 001 cannot represent (system alerts/tests).

## Migration 008: VIE-005 signal lifecycle integrity

Merged into `main` via PR #16 (`0b42d32`) on 2 December 2026; not deployed. Design: [VIE-005-LIFECYCLE-INTEGRITY.md](VIE-005-LIFECYCLE-INTEGRITY.md), [ADR-0006](DECISIONS/0006-typed-signal-lifecycle.md) (amendment).

| Object | Purpose |
|---|---|
| `signals.issuance_fingerprint`, `issuance_fingerprint_version` | SHA-256 of the canonical issuance + persistence context (`vie-issuance-fingerprint-v1`). Both set or both NULL (`signals_fingerprint_versioned`). NULL only for pre-008 rows until a replay proves equivalence. |
| `protect_signal_issuance()` (replaced) | Same immutable issuance tuple as 004; the fingerprint is immutable once set; a NULL→value fingerprint update that leaves the projection untouched is the only projection-neutral update allowed. |
| `signal_history_state(signal, before_sequence)` | Rebuilds state, effective stop, closed/remaining quantity, last sequence/time, last stop source candle, adjusted flag and terminal reason from the ordered typed events. |
| `signal_event_violation(event)` | Validates one typed event against that history: contiguity, terminal, from-state, timestamp order, legal transition, entry/expiry deadlines, stop-adjustment rules, partial/final quantities, stop price and kind, fill bounds. |
| `enforce_signal_event_sequence()` (replaced; trigger `signal_events_sequence_gate`) | 004 checks plus `signal_event_violation`; rejects with `Signal lifecycle event rejected: <reason>` (SQLSTATE 23514). |
| `signal_projection_mismatch(signal)` | Compares the projection (sequence, state, current stop, quantities, reconciliation, terminal reason) with the history. |
| `signals_projection_integrity`, `signal_events_projection_integrity` | `DEFERRABLE INITIALLY DEFERRED` constraint triggers: every signal touched in a transaction must reconcile at COMMIT. An event without its projection update, a projection change without an event or a wrong projected value fails the transaction. |

**Up over existing data:** validates every existing typed event and projection and aborts the migration on any violation; nothing is rewritten and no fingerprint is backfilled. **Down (disposable databases):** restores the 004 functions and drops the new functions, triggers and fingerprint columns; signal and event rows are kept.

## Migration 009: VIE-001 baseline policy framework

Merged into `main` via PR #17 (`ab740a0`) on 2 December 2026; not deployed. Design: [VIE-001-BASELINE-POLICY.md](VIE-001-BASELINE-POLICY.md), [ADR-0007](DECISIONS/0007-slot-aligned-volume-baseline.md) (amendment).

| Object | Purpose |
|---|---|
| `baseline_policies` | Append-only registry of hashed policy documents (`vie-baseline-policy-v2`), one hash per version. CHECKs: the statistic stays `arithmetic_mean` and the lookback 7 days; document fields match the columns; `approved` ⇔ approval record; a research control is never approved; production candidates use same-UTC-slot alignment. |
| `volume_baseline_observations` (extended) | Adds `policy_hash` (FK), `volume_provenance`, `status_reason`, `candidate_count`, `input_hash`, `observation_hash` and `engine_version`; new statuses (`current_incomplete`, `current_maintenance`, `current_unverified_mapping`). Hashed rows are all-or-nothing. |
| `guard_baseline_observation()` | New rows must reference a registered policy whose version, provisional flag, measure (volume field), provenance and minimum samples match. Unhashed inserts are refused, so v1 persistence is retired. |
| `volume_baseline_observations_append_only` | Rows are immutable (UPDATE/DELETE refused). |

**Up:** existing v1 rows stay unchanged and unhashed; no newer policy is attached to them. **Down (disposable databases):** removes the hashed rows and the registry; legacy rows are kept.

## Migration 010: S05 research experiment registry

Merged into `main` via PR #17 (`ab740a0`) on 2 December 2026; not deployed. Design: [S05-RESEARCH-READINESS.md](S05-RESEARCH-READINESS.md).

| Object | Purpose |
|---|---|
| `research_experiments` | Append-only, pre-registered manifests (`vie-s05-experiment-v1`), unique manifest hash. CHECKs: no `rvol` feature unless `volume_enhanced_variant`; a volume variant cannot reuse `s05-v1`; `selectionUsesOutOfSample` must be false. |
| `research_experiment_results` | Append-only results, contiguous `run_seq`. Fixture or synthetic data ⇔ `fixture_not_evidence`. A completed result needs a data snapshot hash. A `final_oos` experiment accepts at most one completed result (`guard_experiment_result`), alongside the existing `protocol_oos_evaluations`. |

**Down (disposable databases):** drops both tables.

## Migration 011: exact aggressor breakdown

Merged via PR #20 on 7 December 2026 (`955d9f8`); not deployed. Adds exact buy, sell and unknown quote-turnover and trade-count components plus duplicate-event counts to one-minute trade-derived aggregates. Its two-valued database constraint enforces non-NULL components, exact turnover/count reconciliation, complete-versus-partial semantics and legacy taker-column consistency. A zero-turnover unknown trade remains unknown. Pre-011 rows retain a NULL classification status and are never inferred to contain zero flow.

## Migration 012: VIE-006 feature and anomaly store

Merged via PR #20 on 7 December 2026 (`955d9f8`); not deployed. Adds immutable, hashed feature definitions; append-only, content-addressed feature observations; provisional-only anomaly policies; immutable anomaly detection records; append-only lifecycle history; trigger-maintained state projections; and evidence references linking events to their supporting observations.

The registry contains 17 feature definitions. The anomaly taxonomy has 14 market classes plus a separate data-quality class. Notification state is constrained to `suppressed_research_only`. Approved policies and definitions are rejected until a verifiable, immutable approval-evidence model exists. All Stage 7 thresholds remain provisional.

Migration validation 001–012, direct-SQL enforcement smokes and PostgreSQL 17 integration/restart tests passed on PR head `8c5d996` in CI [47503975744](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47503975744). The separate post-merge `main` workflow [47715785951](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47715785951) passed.

## Planned migration 013: VIE-007 product schema (Stage 10; not written or applied)

Stage 8 adds no migration. Stage 10 is planned to add:
- a `vie_app` schema: `users`, `telegram_identities` (unique Telegram user id), `user_roles`, `sessions` (SHA-256 token hash only), `entitlement_grants`, `subscriptions`, `payment_orders` and `payment_events` (unique provider charge id, append-only), `notification_preferences` and `telegram_updates` (unique `update_id`);
- `user_id` on `vie.watchlists`;
- an append-only trigger on `vie.audit_events`;
- a relaxed `vie.notification_outbox` CHECK so system messages can exist without a signal reference;
- a minimal-grant product-writer role confined to `vie_app`.

See [VIE-007 product architecture](VIE-007-PRODUCT-ARCHITECTURE.md#4-data-contracts-and-database-plan).

## Migration 016: live market scan (Stage 13)

`vie.scan_settings` (one row, owner-editable), `vie.scan_venues` (per venue and product: switch, rate limits, back-off, health),
`vie.scan_markets` (universe), `vie.scan_bars` (closed 5-minute bars, pruned; rights re-checked per insert), `vie.scan_requests`
(in-flight `pg_net` requests), `vie.scan_log`, `vie.volume_surge_events` (append-only), `vie.scan_engine_runs`, and
`vie_app.market_alerts` (queue read by the web service). Daily candles go to the existing `vie.market_candles` under per-market
`private_forward_research` series. `vie.series_publication_refusal` also accepts a separately approved third-party-display
entitlement for exactly the same source. The web service sees only `vie_app.v_scan_*`, `v_volume_surges`, `v_engine_status` and the
SECURITY DEFINER controls `scan_set_venue_enabled`, `scan_update_settings` and `scan_start_forward` (database clock only, set once).
NOLOGIN role `vie_engine` for the forward-shadow engine. Backups keep the structure of `vie.scan_bars` and `vie.scan_requests` but
not their rows. Details: [VIE-010](VIE-010-LIVE-MARKET-SCANNING.md).

## Migration 017: owner-risk operational decision (Stage 14)

Migration 017 adds an append-only `vie.owner_risk_acceptance_events` record for the owner's scoped operational decision.
It keeps provider entitlement status and permission evidence unchanged. The exact live test scope is:
- Binance and Bybit public REST Spot/linear-perpetual `klines`: `private_forward_research` collection and separate `third_party_display` for derived alerts and SHADOW/SIMULATED signals.
- Binance and Bybit public REST `ticker_24h`: `internal_derivation` only, to rank/select the top-30 USDT universe. Raw ticker payloads are not republished.

The scanner requires both its kline and ticker scopes before dispatching a venue ticker request. The product role reads
`vie_app.v_scan_venue_risk`; Stage14 revokes its read grant on `vie_app.v_scan_markets` so ticker-derived quote volume,
last price and rank stay internal. Public surge payloads omit ticker-derived quote volume and rank. The product role cannot read
`vie.owner_risk_acceptance_events` or execute the underlying risk helpers.
Rollback restores the kline-only scanner functions and removes the active risk helpers/view, but retains the immutable owner-risk
event history and pending entitlement rows. Provider rights remain pending/not-assessed; owner acceptance is not provider approval.
See [VIE-010](VIE-010-LIVE-MARKET-SCANNING.md) and the [rights register](MARKET-DATA-RIGHTS-REGISTER.md).

## Still outstanding

- VIE-001 owner decision on baseline parameters (implementation uses provisional, versioned values; issue #1). The legacy `baseline_snapshots` table is unused by the current slot-aligned implementation.
- Approved retention periods (the engine and a draft policy exist; every period is an open owner/provider decision).
- A production backup destination, KMS and production backup image; a managed-provider restore test (local restore tests pass).
- Production database provisioning and private network/security verification.
- Telegram activation: the outbox claim/send/retry service and typed send-only adapter are implemented and tested, but delivery is disabled; no token/recipient is configured and no message has been sent.

See [VIE-002](https://github.com/Flux-web3/VIE-MAVI/issues/2).


## Historical funding data (migration 038)

- `vie.funding_series`: one immutable venue/product/symbol/provider identity with an optional one-time entitlement binding.
- `vie.funding_rates`: append-only timestamped signed rates, source reference and SHA-256 payload hash; writes require `funding_history · public_rest` entitlement for private historical research.
- `vie.funding_rate_conflicts`: append-only evidence when a provider redelivers a different rate for an existing funding timestamp.
- Funding is stored separately from candles and is never represented as zero when unavailable. Symbol-specific cadence and actual coverage must be qualified before strategy backtests consume the rates.
- Migration 037 distinguishes Bybit trade-archive candle imports (`trades · archive_download`) from Binance/CryptoDataDownload candle archives (`klines · archive_download`).


## Migration 039: Bybit funding interval metadata rights

- Adds the separate `instrument_metadata` dataset value to `provider_entitlements`; it is not interchangeable with `funding_history`.
- Bybit historical funding backfill and replay must preflight both exact scopes for the current operating territory. The current instrument metadata snapshot must come from the Bybit linear instruments-info endpoint and be no more than seven days old.
- Funding interval qualification consumes the stored `fundingIntervalMinutes` and `launchTimeMs` candidate fields. It does not infer historical interval history from current metadata.
- Migration 039 down refuses while `instrument_metadata` entitlement records exist; rights evidence must not be silently deleted to make a downgrade succeed.


## Migration 040: entitlement-bound funding interval metadata

- `vie.funding_instrument_metadata_snapshots` stores one append-only Bybit linear symbol snapshot with the current `fundingInterval` in minutes, `launchTime` in milliseconds, exact instruments-info URL, SHA-256 of the JSON-serialized response payload, fetch timestamp and Y11 entitlement ID.
- The insert trigger checks the Bybit provider and current `instrument_metadata · public_rest · private_historical_research` rights at write time; source URL is constrained to the selected symbol. Generic mapping metadata snapshots cannot be used as funding-cadence evidence.
- Historical funding backfills/replays require the snapshot entitlement ID to match the latest exact-scope Y11 entitlement for the current operating territory. Snapshot age is capped at seven days. The current interval is not evidence of every historical interval change.
- Migration 040 is append-only and included in retention governance as non-deletable source evidence.


## Migration 041: exchange settlement mark price in funding history

- `vie.funding_rates.mark_price` stores the positive exchange mark price associated with a funding settlement when the provider supplies it (Binance USDⓈ-M does).
- Funding-rate idempotency now compares both the signed funding rate and mark price. A changed mark price at an otherwise identical timestamp is conflict evidence, not a duplicate.
- `vie.funding_rate_conflicts` stores both existing and observed mark prices; its unique key treats NULL mark prices as equal so retries remain idempotent for Bybit rows that do not supply one.
- The research ledger uses the provider's settlement mark price when present. Only a provider that does not supply a mark price may fall back to the candle-price approximation; the report remains marked as approximate.


## Migration 041: exchange settlement mark price

- `vie.funding_rates.mark_price` retains the positive source mark price associated with each funding settlement; it is nullable for Bybit because its funding-history response does not supply one.
- Binance funding qualification requires every selected settlement to have a positive `markPrice`. The replay ledger uses it directly; the candle-price fallback remains for sources that do not provide settlement mark price and is approximate.
- Idempotency compares both `rate` and `mark_price`. A re-delivery that changes only mark price creates immutable conflict evidence containing both old/new rates and mark prices.
- The expanded conflict identity uses `UNIQUE NULLS NOT DISTINCT` so repeated Bybit conflicts with NULL mark-price fields remain idempotent.
- The migration down script refuses while mark-price values have been stored to prevent evidence loss.
