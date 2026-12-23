# SPATIUM implementation status

**Snapshot:** 9 December 2026  
**Repository:** [Flux-web3/VIE-MAVI](https://github.com/Flux-web3/VIE-MAVI)  
**Stage 7 integration commit:** `955d9f832984a9815daa946d7ead610dd9ad07b4` (PR #20 merge)  
**Phase 6 implementation commit:** `ab740a075e82b2fa780cf3effc9d438f2d73078d`  
**Stage 7 PR:** [#20](https://github.com/Flux-web3/VIE-MAVI/pull/20) — merged; PR-head CI [47503975744](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47503975744) passed  
**Post-merge `main` CI:** [run 47715785951](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47715785951) — passed on merge commit `955d9f8`  
**Stage 8 merge commit:** `4309d3c` (PR #24); post-merge `main` CI [47794715010](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47794715010) passed

SPATIUM is an independent crypto-only market-intelligence and informational-signal product. VIE is its Volume Intelligence Engine. Supported markets are crypto Spot and linear perpetuals only. SPATIUM is separate from FortaFlow. Repository and package identifiers containing `VIE-MAVI` remain for technical compatibility.

## Current product and release audit — 9 December 2026

- **Open implementation:** PR [#36](https://github.com/Flux-web3/VIE-MAVI/pull/36), branch `feat/spatium-user-experience-release-blockers`. The implementation includes migrations 019–025 and remains pending final CI/release verification.
- **Market catalogue:** the read-only production eligibility query returned 111 scanner instruments. The product catalogue is metadata-only and must not expose prices, turnover or candle values.
- **Volume alerts:** same-pair alert context is now threaded across 30m/1h/4h events over four hours (daily extends to 24 hours), scoped to the recipient and retaining separate venue multiples. Migration 025 adds its lookup index. Production currently has four enabled alert profiles (30m, 1h, 4h, 1d); the legacy 5m rule is already disabled. Current production lookbacks remain 3, 3, 14 and 90 days respectively. No saved user preference contains a sub-30m target. Migration 024 changes the ranges/defaults to 7–14 days (30m/1h), 14–30 days (4h), and 30–180 days (daily), with defaults 7/14/30/90. Migration 024 keeps exactly 5× in SURGE, classifies strictly above 5× through 15× as HIGH, and strictly above 15× as CRITICAL. Critical grouped alerts use the critical outbox lane and bypass quiet hours.
- **Cross-exchange delivery:** PR #36 groups matching events by normalized symbol, product type, interval and completed UTC window. Each venue's metrics remain separate, user filters are applied per venue, and one shared per-user cooldown/budget governs the logical alert.
- **Historical data and storage:** current production has 533,940 closed 5m source bars across 121 markets, occupying 72 MB; the current total database is 105 MB. Migration 024 expands 5m retention from 16 to 34 days to support the 30-day 4h average. Linear estimate is approximately 153 MB for `scan_bars` and 186 MB total database, below the 500 MB Free quota; monitor actual size after migration. The 1d series already retains 400 days for the 90-day default and 180-day supported maximum.
- **Production schema:** read-only query of `vie.schema_migrations` confirms migrations 001–018 applied. Migrations 019–025 remain pending; no migration from PR #36 has been applied to production. Migration 024 is the sole migration-024 file in the branch and includes the baseline-horizon and additive critical-severity changes.
- **Production runtime:** the active Render Free service `spatium-mbym` is still on Stage 14 commit `1a88f16276155f098f4907cdcae673f68ae45120`, configured to deploy `main` after checks pass. PR #36 is not deployed.
- **Security posture:** Supabase's table inventory reports RLS disabled on internal schemas. Direct privilege checks confirm `anon`, `authenticated` and `service_role` have no USAGE on `vie`, `vie_app` or `vie_pub`, and no SELECT on sampled internal tables/views. This is not currently a demonstrated Data API exposure, but internal RLS remains a defense-in-depth improvement that needs designed least-privilege policies, not a blanket toggle.
- **Release boundary:** production migration/deployment is still pending final CI and ordered release process. No production schema or Render deployment has been changed by this PR work.

## Current repository state

The functional engineering stack was integrated into `main` on 2 December 2026 using normal merge commits, in dependency order:

| PR | Deliverable | Merge commit | CI evidence |
|---|---|---|---|
| [#7](https://github.com/Flux-web3/VIE-MAVI/pull/7) | Read-only ingestion, continuity, aggregation and PostgreSQL persistence | `6844a46a1c551ebf21d3864ed9ab3986864c151d` | [46742542727](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46742542727) — success |
| [#10](https://github.com/Flux-web3/VIE-MAVI/pull/10) | Research engine, typed signal lifecycle, baseline foundation, S05 candidate and replay | `001e3c2a7c9ed0b76e2fa4fc0e49fecc0b20c6c2` | [46742983637](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46742983637) — success |
| [#11](https://github.com/Flux-web3/VIE-MAVI/pull/11) | Constrained portfolio, period reports and read-only publication layer | `f0ee2b273a7d913ab10bfb9492c27fee7621ea3d` | [46742991975](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46742991975) — success |
| [#14](https://github.com/Flux-web3/VIE-MAVI/pull/14) | Granular market-data rights and real-data qualification gates | `ce080bfa39219157d4cf509d583662647a31a233` | [46748073812](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46748073812) — success |
| [#15](https://github.com/Flux-web3/VIE-MAVI/pull/15) | Transactional outbox, disabled Telegram adapter, retention governance, encrypted backups and restore verification | `be1ac1e4c306f756c48a6b1b2c3057df7820d913` | [46831416491](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46831416491) — success |
| [#16](https://github.com/Flux-web3/VIE-MAVI/pull/16) | VIE-005 lifecycle integrity, complete issuance fingerprint, series identity and migration 008 enforcement | `0b42d32ba26de442e53857108196db2ae706c95f` | PR CI [46835617968](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46835617968) — success |
| [#17](https://github.com/Flux-web3/VIE-MAVI/pull/17) | VIE-001 hashed baseline policy framework and S05 research readiness; migrations 009–010 | `ab740a075e82b2fa780cf3effc9d438f2d73078d` | Integrated-main CI [46882704375](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46882704375) — success |
| [#20](https://github.com/Flux-web3/VIE-MAVI/pull/20) | VIE-006 Stage 7: volume/flow features, cross-market diagnostics and anomaly engine; migrations 011–012 | `955d9f832984a9815daa946d7ead610dd9ad07b4` | PR-head CI [47503975744](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47503975744) — success; post-merge CI [47715785951](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47715785951) passed |
| [#24](https://github.com/Flux-web3/VIE-MAVI/pull/24) | VIE-007 Stage 8: product contract (proposed commercial terms), architecture, security design, `vie:release:readiness` | `4309d3c` | PR CI [47793561478](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47793561478) — success; post-merge CI [47794715010](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47794715010) passed |

Phase 6 `main` passed integrated CI [46882704375](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46882704375) on `ab740a0`, covering migrations 001–010. Stage 7 PR head `8c5d996` passed CI [47503975744](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47503975744), including 291/291 unit tests, migrations 001–012, PostgreSQL 17 integration (61/61), safe-mode/container checks and disabled publication. The merge commit is `955d9f8`; its push-triggered `main` CI [47715785951](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47715785951) passed on merge commit `955d9f8`.

### Phase 5, Phase 6 and Stage 7 follow-up PRs — merged

PR [#16](https://github.com/Flux-web3/VIE-MAVI/pull/16) integrated the VIE-005 lifecycle-integrity extension and migration 008. PR [#17](https://github.com/Flux-web3/VIE-MAVI/pull/17) integrated the VIE-001 hashed baseline-policy framework, S05 experiment registry and migrations 009–010. Their merge commits and CI evidence are recorded in the table above. PRs #16, #17 and #20 are closed as merged; none is deployed. PR #20 adds VIE-006 volume intelligence and migrations 011–012. Its registry has 17 definitions; the anomaly engine has 14 market classes and a separate data-quality class. All thresholds remain provisional. Lead/lag remains diagnostic-only; no real-market or statistical conclusion has been established.

**Merged does not mean deployed or activated.** The stack is now in `main`, but it is not deployed or operationally active. No real market data has been collected, no exchange source is approved, and no Telegram message has been sent.

### Stage 13 — Live market scanning, volume-surge alerts, forward-shadow S05 signals

PR #31 is merged as `b7d5a92`; migration 016 is applied to production and the Supabase scanner cron is active every 30 seconds. The
production audit on 9 December found **zero** instruments, candles, surge events, alerts, signals or S05 engine runs. The scanner
was intentionally refusing collection because the provider-entitlement register was empty. The Render health endpoint is healthy,
and the Supabase `telegram-webhook` Edge Function is active; real Telegram bot updates and ordinary bot replies have been stored
and processed, but no market-alert message has been sent because no market alert exists.

Migration 017 is implemented on branch `feat/017-owner-risk-acceptance-public-access` and is undergoing its final CI verification.
It records the owner's Nigeria (`NG`) operating territory and an explicit, append-only, revocable operational-risk decision for
Binance and Bybit public REST Spot and linear-perpetual klines, plus four separate `ticker_24h/internal_derivation` scopes
for the 24-hour ticker endpoints used only to rank the top-30 market universe. The decision covers `private_forward_research`
kline collection, `third_party_display` derived-public publication, and ticker `internal_derivation` only. The scanner requires
both kline collection and ticker derivation before requesting venue data. It enables the requested production test scope
without changing provider records: Binance remains `pending_terms_review`; Bybit remains `pending_written_clarification`;
provider permission fields remain `not_assessed`. This is not provider approval or a licence; written clarification continues
in parallel and does not block the owner's test instruction.

The migration and expanded smoke have been executed against the live schema inside a rolled-back transaction: all four
venue/product combinations resolve kline collection, ticker derivation and public display; exchange-backed Binance and Bybit
series are publishable; the real 3× surge detector queues a public alert; public S05 lifecycle is routed through publication
fan-out once; public surge payloads omit ticker-derived 24-hour volume and rank; the product role cannot read the raw scanner
market view; and display, ticker derivation and kline collection revocations are independent. Full up/down/reapply/smoke/down
also passed in a rolled-back transaction. Rollback preserves append-only owner-risk history while removing the active helpers.
The product role can read only the scoped risk-status view, not the raw scanner market view, risk helper or audit table. This is schema-level verification
only; it is not a production deployment.

The Stage 14 scanner retains the top-30 USDT market universe per venue/product and closed 5-minute/daily source candles.
The intended public volume-alert profiles start at 30 minutes (30m, 1h, 4h and 1d); 5-minute candles remain source inputs,
not a user-facing alert interval. PR #36 adds metadata-only catalogue access, personal delivery controls and grouped
cross-exchange notifications while preserving venue-specific metrics. Its migrations 019–023 remain pending production.
S05 remains SHADOW / SIMULATED. It still requires the isolated engine login secret and forward start after daily history is present.
No order execution is implemented. Production data, alert sends, S05 runs and Telegram delivery still require direct runtime verification.

All public-facing product features are available equally to Free registrants: real-time active signals (zero delay), analytics
breakdowns, reports, watchlists, volume-surge alerts and signal-lifecycle alerts. Payments, Stars invoices, subscriptions,
trials, coupons/redemption and billing remain disabled.
### Stage 12 — Admin website, promotion coupons, publication unlocked, payments hidden

On branch `ccr-ede86787-r7nszy`; **implemented and tested locally; not yet deployed** (needs migration 015 and the owner sign-in setup in [ADMIN-PANEL.md](ADMIN-PANEL.md)). Owner instructions (8 December 2026): admin panel on a separate website with Telegram or GitHub sign-in; coupon codes for promotions with editable limits and dates; publication unlocked; payments removed from the UI until commercially approved.

- **Admin website at `/admin`** on the same Render Free service, removed from the Mini App: server-rendered pages with no JavaScript, Telegram OpenID Connect or linked-GitHub sign-in (OAuth code flow with PKCE, browser-bound state), hashed session tokens (30 min idle, 8 h absolute), CSRF token plus Origin check, fresh sign-in (30 min) for every change, support/admin/owner roles, full audit. `link-github` in the `spatium-admin` workflow links the owner's GitHub account without depending on Telegram sign-in.
- **Coupon codes for promotions** (migration 015): each code has a promotion, Pro days per person, an optional limit on how many people can redeem it, a usable-from and usable-until window and a note. Terms can be edited (future redemptions only; never below the redemptions made), codes paused and resumed, and sent to a user through the bot. Codes are never deleted or renamed (enforced by the database). Redemption is once per person, safe under concurrency, and limited to 10 unknown codes per user per hour. Users redeem in the Mini App (Account) or with `/redeem`.
- **Publication unlocked** (`SPATIUM_PUBLICATION_RIGHTS_APPROVED=true`); each publication flag is still switched on separately by the owner.
- **Payments hidden** while commercial release is locked: no prices, plans, trials, payment history or `/paysupport` in the Mini App or bot. The payment code stays in the backend, locked.

Evidence (local, this branch): unit and static suite 472/472 on Node 26; PostgreSQL 17 integration 109/109 across all suites, including admin website AW01–AW08 and AW05b (sign-in, sessions, CSRF, roles, coupons racing for a limit, editing, pausing, sending); migrations 001–015 up, smoke, down and re-apply; Mini App browser E2E 8/8. Not verified: Telegram's OpenID sign-in against the real provider (GitHub sign-in is the fallback), and the deployed site.

### Stage 11 — SPATIUM on free hosting (Render Free + Supabase Free)

Follow-up to PR #27; merged to `main` and deployed on Render Free and Supabase Free. The owner confirmed the bot working through Telegram on 8 December 2026. Owner budget rule: Supabase Free and Render Free only, with no paid plan, add-on or uptime ping. Delivers ([FREE-TIER-DEPLOYMENT.md](FREE-TIER-DEPLOYMENT.md)):

- migration 014: hashed webhook-secret intake with a 15-minute rotation grace, `request_wake` (pg_net, debounced), `due_work`, the `wake_if_work_due` backstop, `retention_prune`, and a single `service_role`-only Data API function;
- Supabase Edge Function `telegram-webhook` (store before acknowledge, 503 on failure so Telegram retries) and `deploy/supabase/platform.sql` (pg_net, pg_cron: backstop every minute, hourly retention, cron-history cleanup);
- edge intake mode in the runtime and the operator CLI: `webhook-set` generates the secret, stores only its hash and the wake URL, and rolls back on failure; new `queue` command;
- `.github/workflows/spatium-admin.yml` replaces Render Shell for every operator command (manual dispatch, protected environment, least-privilege role, validated inputs);
- `render.yaml` on `plan: free`, deploying only after checks pass and only when runtime files change.

Evidence: unit and static suite 462/462, including P-FREE-01..06 and the free-plan runtime config; PostgreSQL 17 product integration 34/34, including PI28–PI33 (intake, handler against the real database, sleep and wake with lease recovery, no-pg_net fallback, scheduled retention, shell-free webhook-set).

### Stage 10 — VIE-009 SPATIUM product: Telegram bot, Mini App, shared backend (merged as `159eb77` in PR #27)

Branch `feat/vie-009-spatium-product`; **implemented and tested locally and in CI; not deployed, not released, no Telegram message sent and no payment taken.** Delivers ([VIE-009](VIE-009-SPATIUM-PRODUCT.md), [ADR 0015](DECISIONS/0015-spatium-product-runtime.md), [security review](VIE-009-SECURITY-REVIEW.md)):

- `packages/product` (core), `apps/product` (runtime: Mini App API, webhook, background loops, operator CLI) and `apps/miniapp` (12 screens, SPATIUM design system, 29.4 KB gzip JS);
- migration 013: `vie_app` schema and `vie_product_app` role (no grant on `vie`);
- server-side `initData` validation (HMAC + freshness; `initDataUnsafe` never used), hashed sessions, step-up for admin mutations, default-deny contract router, rate limits, append-only audit and payment events;
- Telegram Stars one-time invoices (quarterly 7,500; introductory 2,250/1,500 first month) enabled by owner instruction; the 3,000 monthly recurring subscription is refused in code; the annual 24,000 invoice is withheld (unverified).

Production hardening (2026-12-08):
- Supabase production database (`spatium-prod`), with migrations, the login role and an on-demand encrypted backup with a restore test (no schedule) run from GitHub Actions; verify-full TLS with the pinned Supabase CA.
- Render blueprint with one instance (moved to the free plan in Stage 11).
- Release locks: payments are off until a commercial release is authorized, and publication is off until rights are approved.
- Only production-mode (exchange) publications are displayed.
- Retention and `erase-user`; runtime role guard; singleton lock; trusted-proxy hops; `/myid`, `bootstrap-owner` and the webhook CLI.

**Not yet deployed:** owner steps are in [TELEGRAM-SETUP.md](TELEGRAM-SETUP.md).

Evidence: product units 32/32, Mini App components 12/12, PostgreSQL 17 product integration 17/17 (including 1,000 payment replays → one grant and the duplicate-offer race), migration 013 direct-SQL smoke, browser E2E 8/8 (real Chromium against the real server). Release readiness stays **NOT_READY**. Blockers: [VIE-009 §9](VIE-009-SPATIUM-PRODUCT.md#9-outstanding-blockers-and-evidence-gaps). Production hardening adds runtime-config 5/5, release locks 2/2 and product integration 28/28 (PI17–PI27).

### Stage 9 — VIE-008 historical data qualification and research validation (merged)

PR #26, **merged as `831d744`** (merge commit; PR CI [47859406838](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47859406838) passed); **not deployed**. Delivers the offline, fail-closed qualification pipeline and `vie:history:qualify` ([VIE-008](VIE-008-HISTORICAL-QUALIFICATION.md), [ADR 0014](DECISIONS/0014-historical-qualification-evidence-model.md)) with proposed acceptance thresholds and 27 unit tests. Pre-merge remediation: an acceptance object can no longer qualify a report (it must bind the exact evidence hash and no trusted verifier exists); separate price, VIE-001 volume and VIE-006 trade-derived inputs; runtime validation of manifests, rows, registers and thresholds; final OOS execution disabled in code. **Qualification status: NOT qualified.** No real data was collected and no provider contacted; the synthetic fixtures are `fixture_only`/`blocked` (a defective fixture is `rejected`), and the row-less real-archive declaration is `blocked` by rights (#3), mapping, proposed thresholds, provisional VIE-001 (#1) and VIE-006 policies and unapproved costs (#6), with every research dimension `evidence_missing`.

### Stage 8 — VIE-007 product architecture and release readiness (merged)

Merged as `4309d3c` (PR #24); **not deployed** (tracking [issue #23](https://github.com/Flux-web3/VIE-MAVI/issues/23)). Stage 8 delivers specifications and checks, not the product:

- the machine-readable product contract `config/spatium-product-contract.v1.json` (status `proposed`, no approval). It covers 5 roles, 2 tiers, 16 default-deny features, 8 flags defaulting to `false`, 32 endpoints, 12 bot commands, 15 notification types, 12 screens, 27 Stage 10 components and 46 acceptance criteria (version `2026-12-07.3`). It includes **proposed, unauthorized** commercial terms: Stars pricing, two mutually exclusive introductory routes, a one-time discounted first month and a 14-day trial grant with automatic activation disabled. The annual 24,000 Stars invoice is unverified until tested in Telegram's test environment;
- [product architecture](VIE-007-PRODUCT-ARCHITECTURE.md), [security and access](VIE-007-SECURITY-AND-ACCESS.md), [ADR 0013](DECISIONS/0013-telegram-product-architecture.md) and the [10-stage roadmap](ROADMAP.md);
- the nine-gate, read-only `vie:release:readiness` command ([release readiness](VIE-007-RELEASE-READINESS.md)): 41 readiness and 38 commercial-terms unit tests and 5 PostgreSQL 17 integration tests, passing locally.

Its verdict at Stage 8 was **NOT_READY (0/9 gates green)**. At that point the Telegram bot, Mini App, identity, entitlements, subscriptions and payments were specified only; they are implemented in Stage 10 (above). Payments remain disabled and are not required for the product to function.

## Functional implementation status

| Component | Implemented in main | Automated verification | Live / operational state | Approval state |
|---|---|---|---|---|
| Read-only trade ingestion and aggregation | yes | unit, PostgreSQL integration, mocked streams and safe-mode CI | no live feed or deployment | venue mappings and data rights not approved |
| OHLCV candle storage and collector | yes | fixtures, PostgreSQL integration, mocked HTTP | no real history ingested | klines entitlements remain unapproved |
| VIE-005 typed signal lifecycle | yes | domain reducer and PostgreSQL lifecycle tests | no production operation | issue #8 remains open for owner review |
| VIE-005 lifecycle integrity (fingerprint, series identity, DB enforcement; migration 008) | yes (PR #16, `0b42d32`) | unit, migration smoke 001–008, PostgreSQL 17 integration incl. direct-SQL enforcement, concurrency and restart | no production operation | owner review outstanding |
| VIE-001 seven-day volume baseline | yes, provisional policy parameters | deterministic baseline tests and PostgreSQL persistence | not evaluated against real market history | issue #1 remains open; no provisional setting is owner-approved |
| VIE-001 policy framework (hashed policies/observations, options matrix, sensitivity harness; migration 009) | yes (PR #17, `ab740a0`) | 16 unit cases, migration smoke, PostgreSQL integration/restart; integrated-main CI passed | fixtures only; no qualified real history | proposed configuration only; every unresolved choice is an owner decision |
| VIE-S05 Donchian ensemble | yes, research candidate | deterministic fixtures, replay and walk-forward tests | no real history evaluation or forward operation | not approved; no profitability claim |
| S05 research readiness (experiment matrix, diagnostics, readiness; migration 010) | yes (PR #17, `ab740a0`) | 18 unit cases, migration smoke, PostgreSQL integration/restart; integrated-main CI passed | fixtures only (labelled not evidence); no eligible real series | not approved; no performance conclusion possible |
| VIE-006 Stage 7 (17 feature definitions, cross-market layer, 14 market + 1 data-quality anomaly classes; migrations 011–012) | yes (PR #20, `955d9f8`) | 291/291 unit tests; migrations 001–012; PostgreSQL 17 integration 61/61; replay, concurrency, restart, direct-SQL and container checks; PR CI passed | deterministic fixtures only; no real data, live operation or deployment | every threshold/policy provisional; no approval-evidence model; issue #3 gates remain |
| VIE-004 per-signal ledger, portfolio and reports | yes | unit and PostgreSQL integration tests | no production publication or live data | canonical benchmark policy and owner values remain unapproved |
| Read-only publication service/dashboard | yes | API, authorization and container-disabled checks | disabled by default; not deployed | hosting, viewer access and publication decisions remain open |
| Real-data rights/qualification framework | yes | rights-gate, migration and offline qualification tests | collection and qualification remain gated | no provider source approved |
| Transactional notification outbox | yes | PostgreSQL atomicity, concurrency, retries and restart tests | not deployed | operations thresholds remain open |
| Telegram send-only adapter | yes; disabled by default | mocked HTTP and fail-closed tests | no token/recipient configured; no real messages sent | activation and notification strategy approval outstanding |
| Retention governance | yes | plan, dry-run, hold and deletion-gate tests | no retention deletion enabled | all retention periods remain unapproved |
| Encrypted backup and restore framework | yes | local encrypted backup/restore and PostgreSQL restart tests; scheduled GitHub Actions production backup plus isolated restore test | workflow is enabled; the latest production backup gate failed schema-status because 017/018 checksum metadata was missing; both hashes are now reconciled against the exact applied SQL, but a fresh encrypted backup and restore test is still pending | verify artifact retention, key custody and restore evidence before release |
| VIE-007 product contract and architecture (Stage 8) | specification only (contract, docs, ADR 0013) | contract validator: 22 unit cases including 20 mutations | nothing implemented, deployed or activated | contract `proposed`; owner approval outstanding (#23) |
| VIE-007 unified release readiness (`vie:release:readiness`) | yes (PR #24, `4309d3c`) | 41 unit + 5 PostgreSQL 17 integration tests, passing locally | read-only; current verdict NOT_READY | no gate is owner-approved; no approval store exists by design |
| VIE-008 historical qualification and research validation (`vie:history:qualify`) | yes (merged `831d744`) | 27 unit tests incl. 24 threshold mutations, defect injection, forged acceptance and approvals, manifest/row/register mutations, trade-aggregate defects and offline guard | offline only; fixtures and a row-less real declaration; no data collected | NOT qualified; thresholds proposed; rights, mapping, policies and costs unapproved (#1, #3, #6) |
| Telegram bot, Mini App, identity, entitlements, payments (Stage 10, VIE-009) | yes, on `feat/vie-009-spatium-product` (PR open) | 32 product units, 12 Mini App component tests, 17 PostgreSQL 17 integration tests, migration 013 smoke, 8 browser E2E | not deployed; no bot token or webhook; no message sent; no payment taken | commercial terms authorized by owner instruction (2026-12-07) except recurring (not sold) and annual (unverified); contract `2026-12-07.4` still `proposed`; security review sign-off, device matrix and Telegram test-environment evidence outstanding (#23) |

## Research and data limitations

- All S05 results to date are generated from deterministic fixtures. They are not real-market backtest results and are not evidence of profitability.
- No qualified real exchange history is stored or evaluated.
- Binance and Bybit rights are represented by explicit source-specific gates. The framework does not infer permission from API reachability or from a small intended audience.
- Binance Vision archive terms are not equivalent to live API terms; the existing archive restrictions remain documented.
- Bybit activity restrictions and unresolved written clarification remain documented in the rights register.
- Perpetual portfolio eligibility remains constrained by missing funding and venue margin/liquidation evidence. Missing costs are not treated as zero.
- The frozen S05 protocol remains research-only. No strategy has been promoted or approved.

## VIE-001 and S05

VIE-001's primary baseline remains the arithmetic mean of eligible completed observations in the preceding seven calendar days. Slot-alignment and other calculation parameters are versioned, but minimum samples, window semantics, partial-window handling, outlier/floor choices and provenance decisions remain owner decisions in [issue #1](https://github.com/Flux-web3/VIE-MAVI/issues/1).

S05 remains a long-only, price-only Donchian ensemble candidate: 1d primary and 4h research-only. The current engineering configuration is not a validated live-market parameter set. S05 does not depend on RVOL; any future volume-enhanced variant must have a separate strategy version and experiment identity.

## Operational controls

- Worker safe mode remains the default.
- Exchange collection remains disabled unless source-specific entitlement and instrument gates are satisfied.
- No private exchange credentials, account endpoints, order-write clients or live execution paths are included.
- Telegram is send-only by design, disabled by default, and no bot token or chat ID is configured.
- Retention periods remain null/unapproved; destructive retention is not enabled.
- The daily GitHub Actions production backup workflow is enabled and uses encrypted backup artifacts plus an isolated restore test. Its last schema-status blocker was the missing 017/018 checksums; those values are now reconciled against the exact applied migration SQL. A new successful backup and restore test is still required before migrations 019–025.
- Publication service remains disabled by default.
- `vie:release:readiness` is read-only (READ ONLY transaction, no network); it reports any capability enabled without owner authorization as a critical blocker.
- Payments and commercial automation (trials, offers, invoices) are not implemented and remain disabled; `SPATIUM_PAYMENTS_ENABLED` or `SPATIUM_COMMERCIAL_AUTOMATION_ENABLED` set to anything except empty or `false` is reported as enabled.
- Production uses one Render Free web service and Supabase Free database; the active Render service is on Stage 14. PR #36 is not deployed.

## Open engineering and owner decisions

| Issue | Subject | Current status |
|---|---|---|
| [#1](https://github.com/Flux-web3/VIE-MAVI/issues/1) | VIE-001 baseline policy semantics | Open; policy framework and options analysis merged via PR #17; every unresolved owner decision remains open |
| [#2](https://github.com/Flux-web3/VIE-MAVI/issues/2) | Operational durability / VIE-002 | Open; provider backup, managed restore, retention and Telegram activation remain outstanding |
| [#3](https://github.com/Flux-web3/VIE-MAVI/issues/3) | Public market-data adapters | Open; real feed and release gates remain outstanding |
| [#6](https://github.com/Flux-web3/VIE-MAVI/issues/6) | VIE-004 performance and reporting | Open; benchmark/profile approval and real-data evaluation remain outstanding |
| [#8](https://github.com/Flux-web3/VIE-MAVI/issues/8) | VIE-005 lifecycle | Open for review; core typed lifecycle merged (PR #10); integrity follow-up merged via PR #16 (`0b42d32`); open for owner review |
| [#23](https://github.com/Flux-web3/VIE-MAVI/issues/23) | VIE-007 product architecture and release readiness | Open; contract approval, Mini App toolchain, release scope, pricing, device matrix and security review are owner decisions |

PR [#9](https://github.com/Flux-web3/VIE-MAVI/pull/9) is a separate documentation-only PR based on an older main state. It remains open and non-mergeable; its still-useful requirements have been carried into the current documentation. Do not merge it blindly or let it overwrite the current implementation status.

## Migration state

Migrations **001–012 are present in `main`** after PR #20 merged as `955d9f8`. Migrations 011 (`011_trade_flow_breakdown`) and 012 (`012_vie_feature_store`) add exact aggressor-side breakdowns, a versioned feature registry and observation store, provisional-only anomaly policies, anomaly events/history/evidence and database-enforced append-only integrity. Full migration validation 001–012 and PostgreSQL 17 integration/restart tests passed on PR head `8c5d996` in CI [47503975744](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47503975744). The separate post-merge `main` workflow [47715785951](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47715785951) passed. Stages 8 and 9 add **no migration**. Stage 10 adds migration 013 (`vie_app` product schema, role `vie_product_app`) on `feat/vie-009-spatium-product`; it is validated in CI (up, down/up chain, direct-SQL smoke) and not applied to any real database. Migration down scripts are destructive and intended for disposable validation databases, not production rollback.

## Status vocabulary

- **Designed:** requirement or architecture is documented.
- **Implemented:** code exists in the repository.
- **Tested locally:** automated tests passed in a development environment.
- **Passed CI:** the named commit's GitHub Actions run passed.
- **Merged:** changes are integrated into `main`.
- **Deployed:** running in a named environment.
- **Operationally verified:** observed working against real dependencies in that environment.
- **Verified with real data:** tested against qualified, provenance-preserving real market data.
- **Statistically validated:** research conclusions survive the documented validation protocol and sufficient evidence.
- **Owner-approved:** explicit owner decision is recorded.

These statuses are independent. A merged, tested implementation is not automatically deployed, operational, statistically validated or approved.
