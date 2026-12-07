# SPATIUM master roadmap

**Snapshot:** 7 December 2026 · **Owner:** project owner (final decision-maker) · **Scope:** crypto Spot and linear perpetuals only

SPATIUM is delivered in ten stages. A stage being *complete* means its engineering deliverable is merged with CI evidence. It does **not** mean that anything is deployed, collecting real data, approved by the owner or publishing to users. Those are separate gates. `vie:release:readiness` evaluates them ([VIE-007 release readiness](VIE-007-RELEASE-READINESS.md)).

| Stage | Work item | Deliverable | Status |
|---|---|---|---|
| 1–6 | Foundation through VIE-005/VIE-001/S05 | Crypto-only boundary and persistence (ADR 0001–0005); read-only ingestion (PR #7); research engine, typed lifecycle, S05 candidate (PR #10); VIE-004 portfolio, reports, read-only publication (PR #11); market-data rights and qualification (PR #14); VIE-002 outbox, disabled Telegram adapter, retention, encrypted backup/restore (PR #15); VIE-005 lifecycle integrity (PR #16); VIE-001 policy framework and S05 readiness (PR #17). Per-PR history: [implementation status](IMPLEMENTATION-STATUS.md) | complete |
| 7 | VIE-006 | Volume intelligence, cross-market diagnostics, research-only anomaly engine (PR #20) | complete |
| **8** | **VIE-007** | **Product architecture, security and access design, product contract, unified release-readiness command** | **in review (this stage)** |
| 9 | VIE-008 | Historical data qualification and research validation | not started; blocked by owner decisions |
| 10 | VIE-009 | Complete SPATIUM product delivery: Telegram bot, Mini App, shared backend, access and subscriptions | not started; specified in Stage 8 |

## Stage 8 — VIE-007 Product architecture and release readiness

Delivers specifications and checks, not the product:

- the machine-readable product contract: [`config/spatium-product-contract.v1.json`](../config/spatium-product-contract.v1.json) (status `proposed`);
- [product architecture](VIE-007-PRODUCT-ARCHITECTURE.md);
- [security and access design](VIE-007-SECURITY-AND-ACCESS.md);
- [ADR 0013](DECISIONS/0013-telegram-product-architecture.md);
- the nine-gate, fail-closed `vie:release:readiness` command and its tests.

The full bot and Mini App are explicitly **not** implemented in Stage 8. Tracking: [issue #23](https://github.com/Flux-web3/VIE-MAVI/issues/23).

## Stage 9 — VIE-008 Historical data qualification and research validation

**Goal:** turn the frozen S05 protocol and the VIE-001/VIE-006 policies into accepted evidence on real, rights-cleared exchange history.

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
- an attributable acceptance record of the results.

## Stage 10 — VIE-009 Complete SPATIUM product delivery

**Goal:** the Telegram bot, Mini App, shared backend, access control and subscription system, built against the Stage 8 contract.

**Commercial terms to implement (disabled until owner authorization):** monthly 3,000 Stars; quarterly 2,500 Stars/month billed 7,500 upfront for 3 months; annual 2,000 Stars/month billed 24,000 upfront for 12 months. New users receive either a 14-day trial followed by 25% off their first monthly purchase (2,250 Stars), or may waive the trial for 50% off their first monthly purchase (1,500 Stars). Offers are mutually exclusive, non-stackable and monthly-plan-only. Telegram recurring billing is 30-day only; quarterly/yearly plans use one-time invoices and manual renewal.

**Exit:** gates 7 and 8 at `operationally_verified`, with every acceptance criterion `AC-*` in the contract met, including trial, promotion, pricing, invoice and entitlement tests.

**Release:** requires all nine gates green on real database evidence, and owner authorization of deployment, Telegram delivery and publication. Payments are optional and stay disabled until separately authorized.

## Cross-stage rules

- No invented approvals, no performance claims from fixtures, no real-data qualification without evidence.
- No private exchange-account connections, position synchronization, order execution or withdrawals at any stage.
- Each stage opens a PR; owner review decides merges of stage deliverables.
