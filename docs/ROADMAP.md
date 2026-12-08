# SPATIUM master roadmap

**Snapshot:** 8 December 2026 · **Owner:** project owner (final decision-maker) · **Scope:** crypto Spot and linear perpetuals only

SPATIUM is delivered in ten stages. A stage being *complete* means its engineering deliverable is merged with CI evidence. It does **not** mean that anything is deployed, collecting real data, approved by the owner or publishing to users. Those are separate gates. `vie:release:readiness` evaluates them ([VIE-007 release readiness](VIE-007-RELEASE-READINESS.md)).

| Stage | Work item | Deliverable | Status |
|---|---|---|---|
| 1–6 | Foundation through VIE-005/VIE-001/S05 | Crypto-only boundary and persistence (ADR 0001–0005); read-only ingestion (PR #7); research engine, typed lifecycle, S05 candidate (PR #10); VIE-004 portfolio, reports, read-only publication (PR #11); market-data rights and qualification (PR #14); VIE-002 outbox, disabled Telegram adapter, retention, encrypted backup/restore (PR #15); VIE-005 lifecycle integrity (PR #16); VIE-001 policy framework and S05 readiness (PR #17). Per-PR history: [implementation status](IMPLEMENTATION-STATUS.md) | complete |
| 7 | VIE-006 | Volume intelligence, cross-market diagnostics, research-only anomaly engine (PR #20) | complete |
| 8 | VIE-007 | Product architecture, security and access design, product contract, unified release-readiness command (PR #24, merged `4309d3c`) | complete |
| 9 | VIE-008 | Historical data qualification and research validation: offline pipeline, proposed thresholds, `vie:history:qualify` (PR #26, merged `831d744`) | pipeline complete; NOT qualified — real-data qualification blocked by owner decisions |
| **10** | **VIE-009** | **Complete SPATIUM product delivery: Telegram bot, Mini App, shared backend, access and subscriptions** ([VIE-009](VIE-009-SPATIUM-PRODUCT.md)) | **implemented and tested on `feat/vie-009-spatium-product` (PR open); not deployed, not released** |

## Stage 8 — VIE-007 Product architecture and release readiness

Delivers specifications and checks, not the product:

- the machine-readable product contract: [`config/spatium-product-contract.v1.json`](../config/spatium-product-contract.v1.json) (status `proposed`);
- [product architecture](VIE-007-PRODUCT-ARCHITECTURE.md);
- [security and access design](VIE-007-SECURITY-AND-ACCESS.md);
- [ADR 0013](DECISIONS/0013-telegram-product-architecture.md);
- the nine-gate, fail-closed `vie:release:readiness` command and its tests.

The full bot and Mini App are explicitly **not** implemented in Stage 8. Tracking: [issue #23](https://github.com/Flux-web3/VIE-MAVI/issues/23). Merged as `4309d3c` (PR #24); post-merge `main` CI [47794715010](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47794715010) passed.

## Stage 9 — VIE-008 Historical data qualification and research validation

**Goal:** turn the frozen S05 protocol and the VIE-001/VIE-006 policies into accepted evidence on real, rights-cleared exchange history.

**Delivered in this stage (engineering only):** the offline, fail-closed qualification pipeline and `vie:history:qualify` command ([VIE-008](VIE-008-HISTORICAL-QUALIFICATION.md), [ADR 0014](DECISIONS/0014-historical-qualification-evidence-model.md)): evidence-class separation, dataset completeness/continuity/integrity/timestamp/mapping/rights/provenance checks, cost/funding/margin/liquidation assessment, frozen-protocol enforcement with reproducibility and a one-shot OOS that is disabled pending owner authorization, robustness/regime/overfitting gates, VIE-001/VIE-006 validation on separately supplied volume and trade-derived datasets, runtime validation of every external input, evidence-hash-bound acceptance that cannot qualify without a trusted verifier, hashed reports and proposed acceptance thresholds (`config/vie008-qualification-thresholds.proposed.v1.json`). Current result on every input: **not qualified** (fixtures `fixture_only`/`blocked`, defective fixture `rejected`, row-less real declaration `blocked`). No data was collected and no provider was contacted. Merged as `831d744` (PR #26, merge commit); PR CI [47859406838](https://github.com/Flux-web3/VIE-MAVI/actions/runs/47859406838) passed on head `9e4640b`.

**Prerequisites (owner decisions):**
- rights approvals and an operating territory ([#3](https://github.com/Flux-web3/VIE-MAVI/issues/3));
- approved instrument mappings;
- approved VIE-001 window semantics ([#1](https://github.com/Flux-web3/VIE-MAVI/issues/1));
- approved VIE-006 thresholds;
- approved spot and perpetual cost sources (fees, funding, margin tiers, liquidation semantics, mark/index prices) ([#6](https://github.com/Flux-web3/VIE-MAVI/issues/6)).

**Exit:** `research_validation` gate `qualified`, which requires:
- coverage on exchange-class data;
- one-shot out-of-sample evaluations under the frozen protocol hash;
- every cost item approved;
- approved Stage 9 acceptance thresholds and VIE-001 policy;
- authorization to enable the one-shot final OOS;
- a trusted verification mechanism for an attributable acceptance bound to the evidence hash.

## Stage 10 — VIE-009 Complete SPATIUM product delivery

**Goal:** the Telegram bot, Mini App, shared backend, access control and subscription system, built against the Stage 8 contract.

**Delivered (branch `feat/vie-009-spatium-product`):** bot with 12 commands, webhook and notification delivery; Mini App with 12 screens and the SPATIUM design system; shared backend with `initData` authentication, sessions, roles, entitlements, audit, rate limits and Stars payments; migration 013 (`vie_app`); [ADR 0015](DECISIONS/0015-spatium-product-runtime.md); [security review](VIE-009-SECURITY-REVIEW.md). Contract `2026-12-07.4` maps all 27 components to modules and tests.

**Commercial terms (owner instruction 2026-12-07: "Don't disable commercial. only disable subscription for now."):**
- quarterly 7,500 Stars one-time invoice for 3 months, manual renewal: **enabled**;
- introductory routes, once per Telegram user and mutually exclusive: 14-day trial then 2,250 Stars (25% off) first month, or 1,500 Stars (50% off) without the trial; each first month is a one-time invoice that does not convert: **enabled**;
- monthly 3,000 Stars native 30-day recurring subscription: **not sold** (refused in code; `subscriptions.recurring.enabled=false`);
- annual 24,000 Stars one-time invoice: **withheld** until verified in Telegram's test environment.

**Exit:** gates 7 and 8 at `operationally_verified`, with every acceptance criterion `AC-*` in the contract met, including `AC-COM-01..07` (trial eligibility, mutually exclusive offers, exact discounts, invoice totals, recurring price/period limits, entitlement expiry and disclosure).

**Release:** requires all nine gates green on real database evidence, and owner authorization of deployment, Telegram delivery and publication. `payments.enabled` is on by owner instruction, but no payment can be taken until the product is enabled, deployed and connected to a bot.

## Stage 12 — Admin website and promotion coupons

**Goal:** run SPATIUM from a separate admin website rather than the Mini App, and give users Pro access through promotion codes while payments stay unreleased.

**Delivered:** `/admin` with Telegram or linked-GitHub sign-in; users, roles, grants, feature switches, system state and the audit log; promotion coupon codes with editable limits, dates and Pro days, pause/resume and send-to-user; publication unlocked; payments hidden from the UI. See [ADMIN-PANEL.md](ADMIN-PANEL.md).

**Exit:** migration 015 applied in production, the owner signed in on the deployed site, a code created and redeemed by a real Telegram account.

## Cross-stage rules

- No invented approvals, no performance claims from fixtures, no real-data qualification without evidence.
- No private exchange-account connections, position synchronization, order execution or withdrawals at any stage.
- Each stage opens a PR; owner review decides merges of stage deliverables.
