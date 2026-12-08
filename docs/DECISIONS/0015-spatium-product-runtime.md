# ADR 0015 — SPATIUM product runtime, `vie_app` schema and dependency-free Mini App (Stage 10, VIE-009)

**Status:** accepted (engineering); release not authorized · **Date:** 8 December 2026

## Context

Stage 10 must deliver the Telegram bot, the Mini App and a shared backend against the Stage 8 contract ([ADR 0013](0013-telegram-product-architecture.md)). The constraints:

- one identity and entitlement model for both surfaces;
- the research system (`vie`) must not become reachable from user-facing code;
- payments must be idempotent, auditable and refundable, and nothing may be granted without a verified `successful_payment`;
- the Mini App runs inside Telegram's WebView on low-end phones and must hold a strict CSP;
- the repository avoids new third-party runtime dependencies.

## Decision

1. **Separate runtime `apps/product`** (HTTP server and background loops) on a pure core `packages/product`. The worker (`apps/worker`) keeps ingestion and research; the product never imports it.
2. **Own schema `vie_app` and role `vie_product_app`** (migration 013). The role has SELECT/INSERT/UPDATE on `vie_app`, DELETE only on sessions, watchlists, processed Telegram updates and user roles, and SELECT on four `vie_pub` views. It has no grant on `vie`. Integrity lives in the database too: append-only triggers on `audit_log` and `payment_events`, and guard triggers on `entitlement_grants` and `commercial_state` (route is final, trial eligibility cannot return).
3. **Store-then-acknowledge webhook.** Updates are persisted by `update_id` before the 200 and processed by a loop. Retries and restarts cannot double-process; outgoing messages use the existing transactional outbox pattern ([ADR 0011](0011-transactional-outbox-and-telegram-delivery.md)).
4. **Server-side authority.** `initData` is validated by HMAC and freshness on the server; the session token is opaque and hashed at rest; the client never decides tier, role or price.
5. **Dependency-free Mini App.** TypeScript compiled by `tsc` to ES modules, with a ~100-line virtual DOM, a hash router and a small asset script that writes content-hashed files and enforces a 150 KB gzip budget. Styling is a single token-based stylesheet (light and dark palettes, AA contrast) with inline SVG icons, so the CSP needs no `unsafe-inline` and no third-party origin except `telegram.org` for the WebApp script.
6. **No recurring subscription in this build.** Per the owner's instruction, the 30-day Stars subscription is refused in code (order creation throws, `pre_checkout_query` is declined, and a recurring `successful_payment` is flagged and grants nothing) and `subscriptions.recurring.enabled` is `false`. Enabling it later needs code, tests and the flag. One-time invoices (quarterly, introductory first month) are enabled.

## Consequences

- The product can be deployed, scaled and rolled back independently of ingestion; the database enforces the separation even if application code is wrong.
- Rate limiting is in-process: one instance only until a shared limiter is added.
- No framework means no framework CVEs or supply-chain updates, but UI primitives (router, rendering, focus handling) are maintained in-repo and covered by component and browser E2E tests.
- Payments cannot be fully verified without Telegram's test environment; that evidence remains an owner-authorized release step.

## Alternatives considered

- **Extend `apps/worker` with HTTP and bot handling:** rejected; it would put user-facing code in a process with `vie` write access.
- **React/Vue + a bundler for the Mini App:** rejected; larger bundles, dependency churn, and CSP friction for no product benefit at this screen count.
- **Telegram long polling instead of a webhook:** acceptable for development, but the webhook with a secret token fits a stateless deployment and is what the contract specifies.
