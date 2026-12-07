# ADR-0013: Telegram product architecture, access control and release readiness

**Status:** Proposed (Stage 8, VIE-007). The architecture and contract await owner approval on [issue #23](https://github.com/Flux-web3/VIE-MAVI/issues/23). The release-readiness command is implemented.
**Date:** 2026-12-07

## Context
Stage 10 must deliver a complete Telegram bot and Mini App over the existing engine without duplicating research, signal or performance logic. It must also add identity, access tiers and optional payments.

The existing system already has:
- a read-only publication app (`/api/v1`, viewer grants, rate limiting, read-only `vie_pub` and `vie_publication_reader`);
- a transactional outbox with a disabled, send-only Telegram adapter;
- rights and qualification gates;
- durability controls.

Real-data qualification and several owner decisions (#1, #2, #3, #6, #8) remain open.

## Decision
1. **Two runtimes plus PostgreSQL; no new service app.**
   - The publication app becomes the product API and Mini App host. It adds `/api/app/v1`, `/telegram/webhook` and same-origin static assets. `/api/v1` is kept unchanged.
   - The worker adds a bot update processor.
   - Outbound Telegram messages go only through the existing outbox and delivery worker.
2. **New pure package `packages/product`** for initData verification, identity, the entitlement evaluator, the subscription state machine and the payment-provider interface. The bot and Mini App must not import research, ledger or performance computation (architecture test).
3. **New `vie_app` schema (migration 013, Stage 10).**
   - Product writes use a separate minimal-grant role confined to `vie_app`. Publication reads stay on the read-only role.
   - `vie.audit_events` becomes append-only.
   - The outbox CHECK is relaxed for system messages.
   - Recipients resolve from the database.
4. **Authentication.**
   - Only raw `initData` is accepted, validated server-side with the WebAppData HMAC (300 s freshness, 30 s skew, non-bot user).
   - `initDataUnsafe` is never trusted.
   - Sessions are opaque 256-bit tokens, stored hashed and held in client memory.
   - Admin mutations need a fresh step-up.
5. **Access.**
   - The free tier is the default, so the product works without payments. `pro` comes from a paid subscription or an admin grant.
   - All features are default-deny behind flags that default to `false`. Signal and market features also need publication rights.
6. **Payments.**
   - A provider abstraction with Telegram Stars as the only in-Telegram option (Telegram requires Stars for digital goods) and a test-only fake provider.
   - Disabled until the owner authorizes them.
   - Proposed XTR pricing: 3,000/month (native 30-day recurring); 7,500 quarterly (2,500/month) and 24,000 annually (2,000/month) as one-time invoices with manual renewal.
   - The annual 24,000 Stars invoice is **unverified** until tested in Telegram's test environment and is withheld from sale until then; it is never split.
   - Intro offers: a 14-day trial then 25% off the first month (2,250), OR waive the trial for 50% off (1,500). One final route per Telegram user, monthly-only, no stacking, no repeat.
   - The discounted first month is a one-time invoice; continuing needs a separate 3,000 Stars recurring subscription (a second purchase), disclosed before the invoice.
   - The trial is a time-limited entitlement grant with explicit states and one-time eligibility. Automatic activation stays disabled behind `commercial.automation.enabled` until the owner authorizes commercial activation.
   - The terms are `proposed`; the validator and reference rules keep them distinct from authorized functionality.
   - Idempotent on provider charge id; every event audited.
7. **Machine-readable contract.** `config/spatium-product-contract.v1.json` is the single specification of roles, tiers, features, flags, endpoints, schemas, commands, notifications, screens, components and acceptance criteria. `validateProductContract` enforces its invariants.
8. **Unified readiness.**
   - `vie:release:readiness` evaluates nine fail-closed gates, read-only.
   - An approval counts only with an attributable record. No approval store is built in Stage 8, so real evaluations stay NOT_READY by design.
9. **Mini App toolchain (owner decision; recommended):** TypeScript + esbuild + Preact with SVG charts and a strict CSP. Rationale:
   - the inline-string dashboard does not scale to 12 stateful screens;
   - Preact keeps initial JS within the 150 KB budget;
   - esbuild adds one small build dependency instead of a framework toolchain.
   - Alternative: plain TypeScript with no framework (smaller, but slower to build 12 screens and harder to test).

## Consequences
- **Positive:** one source of truth; no duplicated business logic; the existing durability, rights and publication controls are reused; every Stage 10 deliverable has measurable acceptance criteria and a readiness gate.
- **Trade-offs:**
  - The publication app gains write paths, but these are confined to `vie_app` under a separate role.
  - Stars is the only in-Telegram payment option.
  - Until an attributable approval store exists, readiness cannot turn green. This is the intended behaviour, not a defect.
- **Not decided here:**
  - device matrix;
  - hosting;
  - security reviewer;
  - approval-record storage;
  - release scope.

  These are tracked on issue #23.
