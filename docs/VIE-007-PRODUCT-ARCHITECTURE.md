# VIE-007 — SPATIUM product architecture (Telegram bot, Mini App, shared backend)

**Status:** proposed (Stage 8 specification; Stage 10 implementation). Nothing in this document is implemented, deployed or activated.
**Contract:** [`config/spatium-product-contract.v1.json`](../config/spatium-product-contract.v1.json), version `2026-12-07.3`, status `proposed`, approval `null`.
**Decision record:** [ADR 0013](DECISIONS/0013-telegram-product-architecture.md) · **Security:** [VIE-007 security and access](VIE-007-SECURITY-AND-ACCESS.md) · **Tracking:** [issue #23](https://github.com/Flux-web3/VIE-MAVI/issues/23)

The contract file is authoritative for every enumerable item: roles, tiers, features, flags, endpoints, schemas, bot commands, notifications, screens, components and acceptance criteria. This document explains the structure and rules; it does not restate every field. `validateProductContract` enforces the invariants, and `vie:release:readiness` reports the contract's hash and approval state.

## 1. Scope and boundaries

In scope: an informational crypto market-intelligence product for crypto Spot and linear perpetuals. It covers:
- SPATIUM-generated signals and their lifecycle;
- evidence-backed hypothetical (shadow) performance and period reports;
- market overview, watchlists, preferences and access/subscription state.

Out of scope at every stage (enforced by `scope.excluded` in the contract):
- private exchange-account connections and API keys;
- personal position synchronization;
- order execution and withdrawals;
- non-crypto instruments and prediction markets;
- performance claims without accepted Stage 9 evidence.

"Trade monitoring" means monitoring SPATIUM-generated signals and their hypothetical outcomes, never a user's trades.

## 2. Services (no new service apps)

```
Telegram clients ──(Bot API updates, HTTPS webhook)──▶ publication app  /telegram/webhook ──▶ vie_app.telegram_updates (dedupe)
        │                                                                                      │
        └──(Mini App, same origin)──▶ publication app  /app/* static, /api/app/v1/* ◀── session ┘
                                                    │  /api/v1/* (existing viewer API, unchanged)
                                                    ▼
                                    PostgreSQL 17: vie (domain), vie_pub (read models), vie_app (product state)
                                                    ▲
worker (existing): research, performance, reports ──┤
          bot update processor (new, Stage 10) ─────┤  reads vie_app.telegram_updates, writes replies via outbox
          delivery worker (existing) ───────────────┘  vie.notification_outbox ──▶ Telegram sendMessage (paced)
```

| Runtime | Role | Changes in Stage 10 |
|---|---|---|
| `apps/publication` | Product API and Mini App host | Adds `/api/app/v1` session endpoints, `/telegram/webhook` ingress, and Mini App static assets on the same origin. Keeps `/api/v1` (viewer-grant API) unchanged. Product writes use a separate minimal-grant role confined to `vie_app`; publication reads stay on the read-only `vie_publication_reader` role. |
| `apps/worker` | Domain processing and outbound delivery | Adds a bot update processor (commands, callbacks, payment updates) that consumes stored updates. All outbound messages go through the existing transactional outbox and delivery worker. No component sends directly. |
| `packages/product` (new) | Pure logic shared by both runtimes | initData verification, identity mapping, entitlement evaluator, subscription state machine, payment-provider interface. No I/O. |
| PostgreSQL | Single source of truth | New `vie_app` schema (migration 013, Stage 10). The existing `vie` and `vie_pub` stay authoritative for signals, lifecycle, performance and reports. |

**Single source of truth.** Signals, lifecycle events, performance and reports are produced once, by the existing research, performance and reporting services, into `vie`/`vie_pub`. The bot and Mini App only read projections. Neither runtime may import research, ledger or performance computation modules, and an architecture test asserts this (`AC-BOT-04`). A bot message, the Mini App detail and the stored signal must agree field for field (`AC-DATA-01`). Figures in the Mini App must equal `report_snapshots` decimal strings (`AC-DATA-02`).

## 3. API

Base path `/api/app/v1`, JSON only. The contract lists 32 endpoints with their auth class, roles, feature, rate-limit class, request/response schema and audit flag. Rules enforced by the validator:

- Only `GET /health` is unauthenticated. Only `POST /session` accepts raw Telegram `initData`. Every other endpoint needs a session.
- Admin endpoints are never open to `user` and are always audited. Admin mutations (grant, revoke, suspend, reinstate) need `session_step_up`, meaning a fresh Telegram authentication of at most 300 s, and the `admin` or `owner` role.
- Every mutating endpoint is audited. Watchlist and preference writes are user-scoped. Cross-user writes must be impossible (`AC-API-03`).
- Unknown or duplicate query parameters are rejected with 400 (`AC-API-01`). Errors use one envelope (`Error`: a stable `error` code such as `unauthorized`, `forbidden_feature`, `payments_disabled` or `rate_limited`, plus `requestId`) with no stack traces or internals.
- Decimal values are strings (exact decimal, as in the existing publication API). Times are ISO-8601 UTC. Hypothetical performance always carries the shadow/simulated disclosure (`ReportSnapshot.disclosure`).
- `/telegram/webhook` sits outside the app API. It is authenticated by the `X-Telegram-Bot-Api-Secret-Token` header and deduplicated on `update_id`.

Endpoint groups: session and identity; market (overview, instruments); signals (list, detail, lifecycle); performance (summary, breakdown); reports (list, by kind and label); methodology; watchlists; preferences; access (state, plans, invoices); admin (users, grants, suspension, audit, delivery).

## 4. Data contracts and database plan

Response schemas are declared in `schemas` in the contract, for example `Session`, `Me`, `SignalSummary`, `SignalDetail`, `LifecycleTimeline`, `PerformanceSummary`, `ReportSnapshot`, `AccessState`, `PlanList`, `InvoiceLink`, `Grant` and `AuditPage`. Signal fields map to existing domain types:
- lifecycle states: `qualified`, `active`, `stopped`, `exited`, `expired`, `invalidated`, `cancelled`;
- event types: `entry_filled`, `stop_adjusted`, `partial_exit`, `stop_hit`, `rule_exit`, `expired`, `invalidated`, `cancelled`;
- period kinds: `daily`, `iso_week`, `month`, `quarter`, `year`.

**Planned migration 013 (Stage 10; not written or applied in Stage 8).** New `vie_app` schema:

| Table | Purpose | Key constraints |
|---|---|---|
| `users` | SPATIUM account | status `active`/`suspended`; created from a validated identity only |
| `telegram_identities` | Telegram user id → user | unique `telegram_user_id`; concurrent first logins create one user (`AC-AUTH-04`) |
| `user_roles` | role assignments | roles from the contract; admin and owner changes audited |
| `sessions` | opaque sessions | stores SHA-256 of the token only; idle and absolute expiry; revoked on suspension |
| `entitlement_grants` | admin grants | start/end, reason, granted_by; revocation is a new row, never an update |
| `subscriptions` | paid access state | state machine from the contract; transitions validated in SQL and in `packages/product` |
| `payment_orders`, `payment_events` | provider-agnostic payments | unique `(provider, provider_charge_id)`; append-only events; payload hash |
| `notification_preferences` | per-user alert opt-in by notification type | default off for marketing-like types |
| `telegram_updates` | webhook inbox | unique `update_id`; processed_at; payload hash; bounded retention |

Changes to existing tables, all additive:
- `vie.watchlists` gains `user_id`;
- `vie.audit_events` becomes append-only (trigger, as on other evidence tables);
- the `vie.notification_outbox` CHECK is relaxed so system messages (access, payment, report) can exist without a signal reference;
- recipients are resolved from the database at send time, never from configuration.

Restore verification must include every new table (`AC-OPS-01`).

## 5. Telegram bot

- **Ingress:** webhook only (no long polling in production). Secret-token check, body-size limit, store-then-ack. Processing is asynchronous and exactly-once in effect: `update_id` is unique and handlers are idempotent (`AC-BOT-01`, `AC-BOT-02`).
- **Onboarding:** `/start` shows the disclaimer and asks for consent. Consent covers informational signals only, shadow/simulated performance and not financial advice. No signal content is shown before consent (`AC-BOT-03`). Deep-link payloads (`startapp`) are parameters, never credentials.
- **Identity:** the Telegram user id from a validated update or initData maps to exactly one SPATIUM user. Bots are rejected.
- **Commands (12):** `/start`, `/help`, `/signals`, `/market`, `/report`, `/watchlist`, `/settings`, `/plan`, `/stop`, `/terms`, `/support`, `/paysupport`. The last three are required by Telegram for payments. Each command is gated by the same feature evaluator as the API.
- **Alerts:** 15 notification types, covering signal confirmation, entry, modification, partial exit, invalidation, expiry, stop, exit and resolution; report publication; access granted, expiring and ended; payment received and refunded.
  - Each alert is created in the same transaction as its domain event, through the outbox.
  - Each carries a dedupe key that includes the recipient, so retries never duplicate (`AC-NOT-01`).
  - Before send, the alert is checked against preferences and current entitlement (`AC-NOT-03`).
- **Pacing:** at most 1 message/s per chat, 20/min per group and about 30/s overall. Honour `retry_after` on 429, then dead-letter after bounded retries (`AC-NOT-04`). Priorities: critical, high, medium, summary.
- **Launch:** menu button, main Mini App, `startapp` direct links into specific screens, and inline buttons (`AC-BOT-05`).

## 6. Mini App

- **Stack (owner decision, recommended in ADR 0013):** TypeScript, esbuild and Preact, with SVG charts. It is served same-origin by the publication app under a strict CSP (`AC-SEC-03`). The existing inline-string dashboard does not scale to 12 screens.
- **Shell:** Telegram WebApp SDK, theme parameters (light and dark), safe areas and content safe areas, viewport and fullscreen, BackButton, routing. The raw `initData` string is sent once to `POST /session`. The session token is kept in memory only.
- **Screens (12):**
  - onboarding, home/dashboard, market overview;
  - signal explorer (active and history, filterable), signal detail (entry zone, stop-loss, targets, invalidation, status, supporting rationale and evidence), lifecycle timeline;
  - performance analytics with charts and strategy breakdowns;
  - reports (daily, weekly, monthly, quarterly, yearly);
  - watchlists, settings, profile/access/subscription, methodology;
  - role-gated admin.
- **States:** every screen implements loading, ready, empty, error and offline (`AC-UI-04`).
- **Quality bars:**
  - WCAG 2.2 AA contrast, with no content under Telegram or system controls (`AC-UI-02`);
  - at most 150 KB gzip initial JS and under 2.5 s time to interactive on mid-tier Android (`AC-UI-03`);
  - critical journeys pass on iOS, Android, Desktop and Web, current and previous major versions (`AC-UI-01`).

## 7. Access, tiers and subscriptions (summary)

- **Tiers:** `free` and `pro`.
  - `free` is the default for every active user and gives delayed active signals, history, reports and settings. **The product functions without payments.**
  - `pro` is paid, or granted by an admin, and adds real-time active signals, lifecycle alerts and breakdowns.
- **Features:** 16 features, each default-deny. Each requires `product.enabled` plus its own flags. Signal and market features additionally require publication rights for the underlying data.
- **Flags:** all 8 flags default to `false`. Each names the owner authorization it needs: deployment, publication, Telegram delivery or payments (`payments.enabled` and `commercial.automation.enabled`).

**Proposed commercial terms (Telegram Stars, XTR; status `proposed`, authorization `null`):**

| Plan | Monthly rate | Charged | Delivery | Access | Renewal | Telegram acceptance |
|---|---:|---:|---|---|---|---|
| Monthly | 3,000 | 3,000 | native recurring subscription (`subscription_period` 2,592,000 s) | 30 days | Telegram, every 30 days | within documented limits (recurring price ≤ 10,000) |
| Quarterly | 2,500 | 7,500 upfront | one-time invoice | 3 UTC calendar months | manual | within documented limits |
| Annual | 2,000 | 24,000 upfront | one-time invoice | 12 UTC calendar months | manual | **unverified** until a successful test in Telegram's test environment; withheld from sale until then. Not split into several payments |

**Introductory offers (monthly plan only, one final route per Telegram user, no stacking, no repeat):**
- *Trial route:* a 14-day `pro` trial grant, then 25% off the first month: **2,250 Stars**.
- *No-trial route:* waive the trial for 50% off the first month: **1,500 Stars**.
- The discounted first month is a **one-time invoice** granting 30 days, because a recurring Stars subscription cannot change price between periods. Continuing afterwards needs a **second purchase**: the separate 3,000 Stars recurring monthly subscription. This is disclosed before the invoice is created.

**Trial:** a time-limited entitlement grant with explicit states (`eligible`, `active`, `expired`, `waived`, `revoked`, `ineligible`). Expiry is half-open with no grace period. Eligibility is one-time: no transition ever returns a user to `eligible`. **Automatic activation is disabled** (`automaticActivation: false`) and needs `commercial.automation.enabled`, which defaults to `false` and requires the payments authorization.

Proposed terms are not authorized functionality. `validateProductContract` checks them in exact integer arithmetic (AC-COM-01..07), and the reference rules in `apps/worker/src/readiness/commercial.ts` refuse every trial, offer and invoice operation with `commercial_terms_not_authorized` while the terms are proposed.

Full rules, eligibility, the subscription state machine and payment design are in [VIE-007 security and access](VIE-007-SECURITY-AND-ACCESS.md).

## 8. User flows

1. **First launch.** The user opens the bot (`/start`) or the menu button. The disclaimer and consent are shown. The Mini App posts raw initData to `/session`. The server verifies it, creates or links the user and issues a session. Home loads with the free tier.
2. **Signal alert.** The research service issues a signal. The outbox rows for entitled, opted-in recipients are created in the same transaction. The delivery worker sends them, paced. A deep link opens signal detail.
3. **Lifecycle.** Entry, stop adjustment, partial exit, stop, exit, expiry or invalidation each produce an outbox row (deduplicated per recipient). The Mini App timeline reads the same lifecycle rows.
4. **Reports.** A period closes. The report snapshot is published (when the publication flag is authorized). The bot sends a summary alert. The Mini App shows the same decimal figures.
5. **Admin grant.** An admin performs a step-up (fresh initData within 300 s) and posts a grant with an end date and reason. An audit row is written in the same transaction. The user is notified through the outbox.
6. **Upgrade (only after payments are authorized).** `/plan` creates an XTR invoice. Telegram sends a pre-checkout query; the server answers within 10 s after re-validating the order. `successful_payment` arrives. The order is matched by charge id, idempotently. The subscription becomes `active` with an audit row and a notification. While payments are disabled, no invoice is created and pre-checkout is declined (`AC-PAY-02`).
7. **Suspension.** An admin suspends a user with step-up. Sessions are revoked in the same transaction, and later requests get 401/403 (`AC-AUTH-06`).

## 9. Test strategy (Stage 10)

| Layer | What | Evidence |
|---|---|---|
| Unit (`packages/product`) | initData tamper corpus (≥ 200 cases), freshness and skew; entitlement matrix (role × tier × flag × state); subscription transitions; payment idempotency | `AC-AUTH-01/02`, `AC-ACC-01/03`, `AC-PAY-01/04` |
| API contract | every contract endpoint: 401 without session, 403 without feature, 400 on unknown parameters, schema conformance of responses | `AC-AUTH-05`, `AC-ACC-02`, `AC-API-01` |
| PostgreSQL 17 integration | migration 013 up/down, direct-SQL enforcement, concurrency (first login, duplicate payments, replayed updates), restart safety, restore summary | `AC-AUTH-04`, `AC-BOT-01`, `AC-OPS-01` |
| Bot | update corpus including malformed and replayed updates; command gating; outbox dedupe under injected failures | `AC-BOT-02`, `AC-NOT-01/03` |
| Mini App | component states, accessibility checks, bundle budget, Playwright journeys in Telegram-like light, dark and fullscreen viewports | `AC-UI-02/03/04` |
| Device matrix | real clients: iOS, Android, Desktop, Web | `AC-UI-01`, `AC-BOT-05` |
| Security | secret scan, headers/CSP check, rate-limit tests, independent review | `AC-SEC-01..04` |
| Architecture | import-boundary test: no research, ledger or performance logic in bot or Mini App | `AC-BOT-04` |

## 10. Stage 10 acceptance

Stage 10 is accepted when all of the following hold:
- every contract component has its declared modules and tests on disk;
- all 39 `AC-*` criteria are met with recorded evidence;
- gates 7 and 8 of `vie:release:readiness` reach `operationally_verified` on database evidence.

Release additionally needs every other gate green and the owner authorizations listed in [release readiness](VIE-007-RELEASE-READINESS.md).
