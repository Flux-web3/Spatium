# ADR 0016 — Crypto Fundamental Intelligence Engine (CFIE) in SPATIUM

- Status: **Accepted for implementation, not released.** Migrations 042–044 are not applied to production; no provider is enabled.
- Date: 2026-12-12
- Tracking: VIE-MAVI issue #71. Source: Synodos PR #10, branch `feat/crypto-fundamental-event-foundation`, head `1edfd341d3ae6f6829c02281378900b2c8100a4b` (Builds 1–11, migrations 0017–0026). That PR stays in Synodos as history.
- Ledger: [`docs/fundamentals/MIGRATION-LEDGER.md`](../fundamentals/MIGRATION-LEDGER.md)

## Context

The engine was built in Synodos by mistake; it belongs in SPATIUM, the crypto market-intelligence product. The owner asked for it to be ported and adapted rather than rebuilt. This is an owner-approved exception to the "no Synodos imports" rule, and it covers only this engine. Synodos stays focused on prediction markets.

SPATIUM already provides several pieces the Synodos code had to build for itself:
- a market registry (`vie.scan_markets`);
- per-dataset market-data entitlements (`vie.entitlement_refusal`, `vie.market_alert_audience`);
- an append-only surge stream (`vie.volume_surge_events`);
- a product API driven by a contract;
- a Telegram Mini App;
- the Render Free runtime constraints.

## Decision

1. **A separate package with no dependencies, plus SQL as the source of truth.**
   - `packages/fundamentals` holds pure, deterministic logic (rights, observations, events, assets, classification, dedup, attribution, event studies, forecast evaluation, official-feed parsers). It does no I/O except one fetch that needs a permit.
   - Postgres triggers in migrations 042–044 enforce every invariant again, so a caller that skips the library still cannot break them.
2. **One identity model, not a second market registry.**
   - `vie.fi_assets` is a network- and contract-level identity (for example `ethereum:0x…`). It never duplicates `vie.scan_markets`.
   - The bridge is `vie.fi_asset_market_crosswalk`: reviewer-verified, time-bounded and retirable.
   - Its guard requires the market's `base_asset` to equal the asset symbol or an active ticker, exchange-symbol or legacy alias.
   - Ticker collisions resolve to `AMBIGUOUS` and are never resolved automatically.
3. **Rights are checked independently for each purpose.**
   - `vie.fi_source_rights` stores 13 flags in append-only versions. `vie.fi_source_rights_refusal(source, purpose, at)` decides each purpose on its own: INGEST, STORE_HEADLINE, STORE_EXCERPT, DERIVE, MODEL, DISPLAY_TITLE, DISPLAY_EXCERPT, DISPLAY_DERIVED, ALERT, EXPORT, HISTORY, REPLAY.
   - Sources are inserted disabled. Enabling one requires a current APPROVED rights version and a named actor.
   - Public availability, a successful fetch, owner risk acceptance or an existing credential never grant rights.
   - Rights are checked at the database clock (`clock_timestamp()`), so a caller cannot backdate past a revocation.
4. **Provenance and time.**
   - Observations are immutable and keep `event_occurred_at`, `published_at`, `source_updated_at`, `first_seen_at`, `ingested_at` and the database-stamped `recorded_at` separate.
   - Event versions and asset links carry their own database-stamped `recorded_at`.
   - Attribution sees only what was recorded by its as-of time.
5. **Surge context is never causality.**
   - `vie.fi_surge_investigations` pins `causality = 'NOT_ESTABLISHED'` and `directional_impact = 'NOT_INFERRED'` with CHECK constraints.
   - Timing is one of four states: `SCANNER_KNOWN_BEFORE_MOVE`, `PUBLISHED_PRE_MOVE_NOT_READY` (published before the move but not ingested, normalised and linked before it), `PUBLISHED_AFTER_MOVE`, or `UNKNOWN`.
   - The guard re-derives `version_recorded_at` and `link_recorded_at` from the evidence, so a caller cannot claim earlier knowledge.
   - Investigations run only after market-data rights, source rights and crosswalk checks pass.
6. **Forecasts are separate from signals.**
   - `vie.fi_forecast_research_*` is research storage only: `release_status = 'NOT_RELEASED'` is a CHECK.
   - `REVIEW_ELIGIBLE_NOT_RELEASED` is refused unless all of these hold: VENUE_API data, at least 100 samples, 20 positives, 20 negatives, 30 independent clusters, ECE ≤ 0.05 and positive Brier skill.
   - There is no product grant, so a forecast cannot reach users.
7. **Event studies use only stored SPATIUM intervals.**
   - Allowed intervals are 5m, 15m and 1h. Bars are never filled or interpolated; incomplete or non-contiguous windows abstain.
   - Controls must share venue and product type, so Spot and perpetuals are never pooled.
   - Studies on venue data require a passing `klines/public_rest/private_forward_research` entitlement.
   - Studies are descriptive, never signals. No trade decision uses 4h or above. S05 is untouched.
8. **Product exposure goes only through gated views.**
   - `vie_app.v_fi_events`, `v_fi_event_assets`, `v_fi_source_coverage` and `v_fi_surge_explanations` re-apply the display gate when read. They hide synthetic and unlicensed items and expose `hidden_event_count` and refusal reasons rather than inventing coverage.
   - `vie_product_app` can read only these views.
9. **Runtime stays within Render Free.**
   - The Synodos job queue and worker are replaced by `vie.fi_ingestion_runs`: bounded, single-flight per source, run by the owner from the admin CLI, and audited.
   - Nothing schedules itself unless the owner enables it explicitly.
   - There is no paid worker or cron, and no keep-alive.
10. **Two rights regimes, deliberately different.**
   - *Market data* (candles, surges) reuses the scanner's existing decision, `vie.scan_entitlement(venue, product, 'private_forward_research', at)`. That decision already includes the owner risk acceptance recorded by migrations 017/026 for Binance and Bybit klines. CFIE adds no new market-data collection and no new acceptance.
   - *Fundamental content* (news, schedules, filings) never accepts risk acceptance. Only an APPROVED `vie.fi_source_rights` version with the specific purpose flag counts.
11. **SECURITY DEFINER on the two rights functions (reviewed exception).**
   - `vie.fi_source_rights_refusal` and `vie.fi_event_version_display_refusal` are called inside the `vie_app` views. As SECURITY INVOKER they failed for `vie_product_app`, which (correctly) cannot read `vie.*` tables.
   - Both are now SECURITY DEFINER with `search_path = pg_catalog, pg_temp` (the `vie.market_alert_audience` / `vie.scan_entitlement` precedent). Both are read-only and return only a refusal code.
   - EXECUTE is revoked from PUBLIC and granted only to `vie_engine` and `vie_product_app`.
   - The alternative was granting the product role SELECT on rights and observation tables. That would widen its access to raw engine data, so it was rejected.
   - These two are the only SECURITY DEFINER functions CFIE adds.
   - **Necessity verified (13 Dec 2026).** On PG17 with 001–044 applied, switching both to SECURITY INVOKER makes `SELECT … FROM vie_app.v_fi_source_coverage` as `vie_product_app` fail with `permission denied for schema vie`. The same read succeeds as shipped.
   - **Boundary.** `vie_product_app` has no USAGE on schema `vie`, so it cannot call either function directly. It reaches them only through the `vie_app` views, so there is no direct rights-lookup surface.
   - `smoke_042.sql` asserts the boundary:
     - exactly two `fi_` DEFINER functions;
     - STABLE, returning text;
     - pinned search_path;
     - owned by the migration role;
     - no PUBLIC, `anon` or `authenticated` EXECUTE;
     - no product USAGE on `vie`.
   - `smoke_043.sql` reads every view as `vie_product_app`.
12. **Execution model.** Every CFIE job (`fi:ingest`, `fi:investigate-surges`, `fi:event-studies`, `fi:forecast-evaluate`, `fi:fail-stale-runs`) is a bounded, owner-invoked admin CLI command. Scheduling any of them on Render Free (inside the existing web service's wake cycle, or Supabase `pg_cron` calling SQL only) is an **owner decision**. No schedule is added by this work.
13. **No fundamentals alerts in this release.** The ALERT right is modelled, but nothing is wired to Telegram. Wiring it would be a material notification change and needs owner approval.

## Rejected and deferred

- **Rejected:** the USGS hazard feed (not crypto-relevant), the Synodos jobs/worker queue, Next.js web pages (SPATIUM's UI is the Telegram Mini App), and direct `vie_surge_*` cross-app reads (replaced by native `vie.volume_surge_events`).
- **Deferred until the owner approves rights:**
  - enabling the BLS and Fed feeds (seeded disabled with no rights);
  - any licensed news or aggregator provider;
  - LLM/model processing (the MODEL purpose exists; no model code ships);
  - alerts and exports.

## Consequences

- A production database at 039 needs 040, then 042–044, applied by the owner after the release gates in [`docs/fundamentals/RELEASE-GATES.md`](../fundamentals/RELEASE-GATES.md) pass.
- Until a source is approved and enabled, the product shows honest empty coverage with refusal reasons. That is the expected state.
- The engine adds no network egress until the owner records rights and enables a source.

## Implementation status (branch `feat/crypto-fundamental-intelligence`)

| Build | Content | Evidence |
|---|---|---|
| A | Migrations 042–044, `packages/fundamentals`, ledger, this ADR | `validate-migrations.sh` (up, smoke, down, re-apply, smoke through 044); 34 unit tests |
| B | Persistence repository; bounded official-feed ingestion; `fi:*` CLI; surge handoff; read API (4 endpoints, 2 features, 1 flag); Mini App `/fundamentals` | Integration FI01–FI05, PI34; `test/product/fundamentals-api.test.mjs`; Mini App M01/M05/M-FI |
| C | Event-study runner; forecast-research persistence | Integration FI06 (VALID study, ≥20 controls, DERIVE refusal, idempotent), FI07 (NOT_RELEASED, leakage refused) |
| D | [`RUNBOOK.md`](../fundamentals/RUNBOOK.md), [`RELEASE-GATES.md`](../fundamentals/RELEASE-GATES.md), ledger inventory | — |

All of these are verified only locally (Node 26, PostgreSQL 17 in Docker). Nothing is deployed, no production migration is applied and no provider is enabled.
