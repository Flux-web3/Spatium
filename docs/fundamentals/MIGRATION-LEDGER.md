# CFIE source-to-target ledger (Synodos PR #10 → SPATIUM)

- **Source:** Synodos branch `feat/crypto-fundamental-event-foundation`, head `1edfd341d3ae6f6829c02281378900b2c8100a4b` (single squashed commit).
- **Target:** VIE-MAVI branch `feat/crypto-fundamental-intelligence`. Tracking: issue #71. ADR: [0016](../DECISIONS/0016-crypto-fundamental-intelligence-engine.md).
- **Disposition:**
  - **Ported**: same semantics, renamed.
  - **Adapted**: semantics kept, changed to fit SPATIUM.
  - **Merged**: folded into another target.
  - **Replaced**: SPATIUM already has an equivalent.
  - **Deferred**: needs an owner decision.
  - **Rejected**: not brought over.
- **Naming:** the Synodos prefix `intel_*` becomes `vie.fi_*`. The product reads the `vie_app.v_fi_*` views.

## Migrations

| Synodos | Content | SPATIUM | Disposition / change |
|---|---|---|---|
| 0017 `crypto_fundamental_event_foundation` | sources, rights, observations, events, versions, event–observation lineage, assets, aliases, links, link evidence | **041** | Adapted. Insert guard refuses `enabled=true`. Rights checked at `clock_timestamp()` (no backdating). `recorded_at` stamped by the database. Data-class / source-class compatibility enforced. Views with read-time display gating. Roles `vie_engine` / `vie_product_app` replace `apply_app_grants`. |
| 0018 `fundamental_event_ingestion_jobs` | `jobs` partial index for ingestion | **041** `vie.fi_ingestion_runs` | Replaced. SPATIUM has no generic jobs queue. Bounded, audited runs, single-flight per source (unique partial index); finished runs are immutable. |
| 0019 `public_official_fundamental_sources` | seeds BLS, Fed, USGS | **041** | Adapted. BLS and Fed seeded **disabled with no rights** (MACRO_OFFICIAL). USGS **rejected** (hazard feed, no crypto relevance). |
| 0020 `fundamental_derived_display_rights` | `can_display_derived` | **041** | Merged into `vie.fi_source_rights`, with CHECK dependencies. |
| 0021 `asset_alias_retirements` | alias retirements | **041** | Ported (`vie.fi_asset_alias_retirements`, append-only). |
| 0022 `fundamental_event_studies` | asset↔instrument crosswalk, study runs and results | **042** | Adapted. The crosswalk targets the existing `vie.scan_markets.market_id`, not a new instrument table. Relationship must match `product_type`. `base_asset` must match the symbol or an active alias. Timeframes limited to 5m/15m/1h. VENUE_API studies need a passing market-data entitlement. |
| 0023 `event_study_execution` | unique run fingerprint | **042** | Merged (`study_fingerprint UNIQUE`). |
| 0024 `crosswalk_retirement_and_event_snapshot` | crosswalk retirements, insert locks | **041/042** | Ported. Advisory locks on version and crosswalk inserts; `vie.fi_market_crosswalks_at(market, at, known_at)`. |
| 0025 `vie_surge_fundamental_attribution` | surge attribution rows read across apps | **042** `vie.fi_surge_investigations` (+ `_events`) | Adapted. FK to native `vie.volume_surge_events`. Causality and direction pinned by CHECK. Window must equal the surge's. Exactly one verified crosswalk asset at move start, known by as-of. Evidence timestamps re-derived in the guard. |
| 0026 `forecast_research_evaluation` | forecast research runs and metrics | **043** | Adapted. Strict time order including `labels_available_through ≤ evaluated_at`. `NOT_RELEASED` pinned. Eligibility gate enforced in SQL. Adds `NO_SKILL_OVER_BASELINE`. No product grant. |

## Source modules

| Synodos file (lines) | SPATIUM target | Disposition |
|---|---|---|
| `apps/api/src/intel/fundamentalEvents.ts` (886) | `packages/fundamentals/src/{common,rights,observations,events,assets}.ts` | Adapted. Pure functions; DB writes move to the persistence repository. Rights refusal codes mirror the SQL. |
| `apps/api/src/intel/fundamentalAttribution.ts` (518) | `packages/fundamentals/src/attribution.ts` | Adapted. **Fix:** strict as-of filtering of versions, links and evidence (the source used the latest version whatever the as-of). A newer retraction known by as-of dominates. Missing rights mean refusal. |
| `apps/api/src/intel/vieSurgeAttribution.ts` (503) | `attribution.ts` + `apps/worker` investigation command | Adapted to SPATIUM-native surges. |
| `apps/api/src/intel/eventStudy.ts` (164), `eventStudyResearch.ts` (133) | `packages/fundamentals/src/event-study.ts` | Adapted. Bars keyed by close time; abstain on gaps; controls match venue and product type. |
| `apps/api/src/intel/eventStudyExecution.ts` (684) | `FundamentalsRepository.runEventStudy` + worker `fi:event-studies` | Adapted. Reads `vie.market_candles` exchange series only; DERIVE rights per source; scanner entitlement; FIRST_SEEN anchor; ≥20 controls or abstain. |
| `apps/api/src/intel/forecastResearch.ts` (426) | `packages/fundamentals/src/forecast.ts` | Adapted. Label-availability look-ahead check; always NOT_RELEASED. |
| `apps/api/src/intel/publicOfficialAdapters.ts` (465) | `packages/fundamentals/src/official-feeds.ts` | Adapted. Fetching needs an `IngestPermit` that only an approved, enabled rights version can produce. No redirects, 15 s timeout, 2 MB cap, DOCTYPE/ENTITY refused, future-dated items skipped. USGS removed. |
| `apps/api/src/intel/eventIngestion.ts` (280), `jobs.ts`, `pipeline.ts`, `processing.ts`, `worker.ts` | worker `fi:ingest` (bounded, owner-invoked) | Replaced. No background queue on Render Free. |
| `apps/api/src/intel/fundamentalRoutes.ts` (342), `eventStudyRoutes.ts` (77), `app.ts` wiring | `apps/product` contract endpoints | Adapted. Contract-driven, read-only, `vie_app` views only, `not_provisioned` when the migrations are absent. Event-study routes are **deferred** (research data has no product surface). |
| `apps/api/src/admin/fundamentalAssetCli.ts`, `fundamentalAliasRetireCli.ts`, `fundamentalScanCli.ts` | `apps/worker` admin `fi:*` commands | Adapted. |
| `apps/web/src/app/(app)/fundamentals/page.tsx` (422), `components/AppShell.tsx` | Mini App Fundamentals view | Adapted. SPATIUM's UI is the Telegram Mini App, not Next.js. |
| `apps/api/test/fundamental-events.test.ts` (1286), `event-study.integration.test.ts`, `test/env.ts` | `test/fundamentals/*.test.mjs`, `test/postgres/smoke_041..043.sql` | Re-written against SPATIUM APIs and schema (not copied). |
| `docs/fundamental-intelligence-build{1..11}.md` | this ledger, ADR 0016, RUNBOOK, RELEASE-GATES | Summarised. The source docs stay in Synodos as history. |
| `README.md`, `apps/api/build.mjs`, `apps/api/package.json` | root `package.json` workspace entry | Replaced. |

## Explicitly not brought over

- Any LLM or model call. The `MODEL` purpose exists in the rights model, but no model code ships.
- Licensed news or aggregator adapters. None is approved.
- Any alerting path. Telegram changes need owner approval.
- Any dependency on Synodos or FortaFlow at runtime.

## Inventory (as of the Build C commit)

| Disposition | Items |
|---|---|
| **Ported** (logic kept, re-expressed in SPATIUM style) | rights model (13 flags, purpose refusals); observation validation and stripping of unlicensed text; canonical event key and versioning; dedup; classification; event-study metrics; control matching; forecast metrics (Brier, log loss, ECE, BSS, AUC) |
| **Adapted** (changed to fit SPATIUM or fixed) | asset identity → crosswalk to `vie.scan_markets` (no second registry); surge attribution → native `vie.volume_surge_events` with strict as-of; official adapters → permit-gated fetch, USGS removed; routes → contract endpoints over `vie_app` views; web page → Mini App screen; CLIs → `fi:*` admin commands; job queue → bounded `vie.fi_ingestion_runs` |
| **Deferred** (owner decision) | enabling BLS/Fed (no rights recorded); any licensed news provider; MODEL/LLM processing; fundamentals alerts (Telegram change); exports; scheduling; event-study and forecast product surfaces |
| **Rejected** | USGS hazard feed; Synodos jobs/worker; Next.js UI; cross-app `vie_surge_*` reads; any runtime dependency on Synodos |

Synodos PR #10 is untouched and remains the historical record of the original implementation.
