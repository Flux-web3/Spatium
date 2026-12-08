# VIE-009 — SPATIUM product: Telegram bot, Mini App and shared backend (Stage 10)

**Snapshot:** 8 December 2026 · **Branch:** `feat/vie-009-spatium-product` · **Contract:** `config/spatium-product-contract.v1.json` version `2026-12-07.4`, status `proposed`

> **Status: implemented and tested locally/in CI. Not deployed, not production-ready, not released.**
> No bot token or webhook is configured, nothing has been sent to Telegram, no Telegram Stars payment has been taken, and every publication flag is off. Release needs separate owner authorization ([release steps](#release-steps-owner-authorized-not-performed)).

SPATIUM stays crypto-only: Spot and linear perpetuals. The product has no MAVI, FX or prediction-market content, no private exchange access, no user trading accounts, no order execution and no withdrawals. Signals and performance shown by the product are **SHADOW-SIMULATED**: they come from the fixture-backed research engine and are not validated performance ([VIE-008](VIE-008-HISTORICAL-QUALIFICATION.md): NOT qualified).

## 1. What was built

| Part | Location | Role |
|---|---|---|
| Product core (pure + repository) | `packages/product` | `initData` validation, sessions, roles/tiers/entitlements, commercial terms, Stars payments, bot command router, notifications, request validation, rate limits, contract loader, `ProductStore` over `vie_app` |
| Product runtime | `apps/product` | HTTP server (Mini App API `/api/app/v1`, Telegram webhook, static Mini App host), background loops (update processing, delivery, fan-out, sweeper), Bot API client, operator CLI |
| Mini App | `apps/miniapp` | Dependency-free TypeScript compiled to ES modules; 12 contract screens; design system; 29.4 KB gzip JS (budget 150 KB) |
| Schema | `db/migrations/013_spatium_product.{up,down}.sql` | `vie_app` schema and `vie_product_app` role |
| Contract | `config/spatium-product-contract.v1.json` | 35 endpoints, 12 bot commands, 15 notification types, 12 screens, 27 components (all mapped to modules and tests), 46 acceptance criteria |

### Architecture

```
Telegram ──webhook (secret header)──▶ apps/product server ──store-then-ack──▶ vie_app.telegram_updates
                                            │                                     │
Mini App (Telegram WebView) ──initData──▶ /api/app/v1 ──▶ ProductService ◀── update loop (bot router, payments)
                                            │                  │
                                            │                  ├─▶ vie_app (users, sessions, grants, orders, audit, outbox state)
                                            │                  └─▶ vie_pub views (read-only: signals, snapshots, methodology, status)
                                            └─ static bundle (hashed assets, strict CSP)
delivery loop ──▶ Bot API sendMessage (only when telegram.delivery.enabled)    fan-out + sweeper loops ──▶ alert state, expiry
```

One process serves the bot and the Mini App from one `ProductService`, so both surfaces share identity, entitlements and audit. The product reads research output only through the `vie_pub` publication views; it never writes to `vie` and holds no grant on it. See [ADR 0015](DECISIONS/0015-spatium-product-runtime.md).

## 2. Authentication and sessions

- **`initData` only.** `POST /api/app/v1/session` accepts the raw `initData` string and validates it server-side with the official procedure: `secret_key = HMAC-SHA256("WebAppData", bot_token)`, data-check string of every field except `hash`, sorted and newline-joined, constant-time comparison. `initDataUnsafe` is never read anywhere (enforced by test P-INIT-05).
- **Freshness:** `auth_date` must be at most 300 s old and at most 30 s in the future. Payloads over 4 KB, duplicate keys, malformed hashes, missing or bot users are refused with a typed reason (tamper corpus in `test/product/init-data.test.mjs`).
- **Sessions:** 32 random bytes, stored as a SHA-256 hash only, 1 h idle and 12 h absolute lifetime, kept in Mini App memory only (no `localStorage`/cookies). Logout revokes the session.
- **Step-up:** admin mutations require `initData` signed within the last 5 minutes (`step_up_required` otherwise).

## 3. Authorization, tiers and entitlements

Default-deny. Each endpoint in the contract names its required role and feature; a path not in the contract is 404 and an unlisted method is 405. Roles: `user`, `support`, `admin`, `owner` (plus `anonymous` before a session). Tiers: `free`, `pro`. Pro comes only from an active entitlement grant (trial, purchase, admin or promotional), never from client input. Free users see signals after `SPATIUM_FREE_ACTIVE_DELAY_SECONDS` (default 1 h). Signal content requires accepted disclaimer consent. Suspended users are refused everywhere.

## 4. Telegram bot

Commands: `/start` (deep-link payload, disclaimer, consent, account creation when registration is open, Mini App button), `/help`, `/signals`, `/market`, `/report`, `/watchlist`, `/settings`, `/plan`, `/stop`, `/terms`, `/support`, `/paysupport`.

- Webhook: `/telegram/webhook` checks `X-Telegram-Bot-Api-Secret-Token` in constant time, caps bodies at 64 KB, stores the update idempotently by `update_id` and acknowledges; processing is asynchronous with retries.
- Alerts and lifecycle updates go through the transactional outbox with per-user dedupe (`signal_alert_state`, `report_alert_state`), quiet preferences, retry/backoff and `retry_after` handling; a user who blocks the bot is marked and no longer messaged.
- Nothing is sent unless `telegram.delivery.enabled` is on **and** a bot token is configured.

## 5. Commercial terms and Telegram Stars

Owner instruction (2026-12-07): *"Don't disable commercial. only disable subscription for now."*

| Offer | Price | Delivery | State |
|---|---|---|---|
| Monthly | 3,000 XTR / 30 days | Native recurring subscription | **Not sold**: refused in code and `subscriptions.recurring.enabled=false`; shown as "not offered at this time" |
| Quarterly | 7,500 XTR (2,500/month) | One-time invoice, 3 calendar months, manual renewal | Enabled |
| Annual | 24,000 XTR (2,000/month) | One-time invoice, 12 calendar months | **Withheld**: not verified in Telegram's test environment |
| Trial route | 14 days, then first month at 2,250 XTR (25% off) | Trial grant; discounted month is a separate one-time invoice | Enabled |
| No-trial route | First month at 1,500 XTR (50% off) | Separate one-time invoice | Enabled |

- The two introductory routes are mutually exclusive and once per Telegram user (enforced in the database by guard triggers on `commercial_state`).
- The discounted first month is a one-time 30-day purchase. It never converts automatically. The disclosure, shown before the invoice, says that continuing requires a second purchase and that the monthly subscription is not currently offered; the alternatives offered are the sellable plans (quarterly).
- Invoices use `currency: "XTR"`, one `LabeledPrice`, an empty provider token and a server-generated payload bound to a stored order (30-minute order lifetime). `pre_checkout_query` is checked against the order; goods are granted only on a `successful_payment` matching amount, currency, payload and user. `telegram_payment_charge_id` is stored for refunds. Mismatches grant nothing and are flagged.
- Refunds: the operator CLI calls `refundStarPayment`, then records the refund, revokes the purchase grant and audits it. A `refunded_payment` update is recorded the same way. `payment_events` and `audit_log` are append-only.
- No crypto checkout exists.

## 6. Mini App

Screens: onboarding, home, market, signals, signal detail (price ladder, evidence, lifecycle timeline), performance, reports (daily, weekly, monthly, quarterly, yearly), watchlists, settings, profile and access, methodology, admin (staff). Every screen has loading, ready, empty, error and offline states; locked features show a Pro notice that links to Account.

**Design system** (`apps/miniapp/static/styles.css`, `src/icons.ts`):
- Identity: the SPATIUM orbit mark (planet, tilted orbit, satellite), wordmark lock-up, indigo hero gradient.
- Two palettes (light, dark) following Telegram's colour scheme; the Telegram header and background are painted to match (`setHeaderColor`/`setBackgroundColor`, version-guarded). Every text pair meets WCAG AA 4.5:1 (checked in E2E).
- A 26-glyph inline SVG icon set (no network requests; CSP-safe), deterministic per-asset avatars, segmented tabs, switches, stat tiles, diverging performance bars.
- **Simulation is visible everywhere:** an amber hatch motif and the SHADOW-SIMULATED label mark any simulated figure.
- Motion only on route/state change and disabled under `prefers-reduced-motion`; 44 px touch targets; tab bar respects safe areas.

Security: CSP `script-src 'self' https://telegram.org; style-src 'self'` (no inline styles or scripts), no `innerHTML`/`eval`, the session token in memory only, `frame-ancestors` limited to Telegram Web.

## 7. Configuration

`SPATIUM_PRODUCT_ENABLED` must be `true` or the runtime exits with code 3. Secrets are read from `*_FILE` paths in production.

| Variable | Default | Notes |
|---|---|---|
| `SPATIUM_PRODUCT_ENABLED` | unset → refuse | Owner-authorized release only |
| `SPATIUM_PRODUCT_ENVIRONMENT` | — | `production`, `telegram_test` (Bot API `/test/` path) or `test` |
| `SPATIUM_PRODUCT_DATABASE_URL` | — | Role `vie_product_app` only |
| `VIE_DATABASE_SSL_MODE` | — | `verify-full` required in production |
| `SPATIUM_BOT_TOKEN` / `SPATIUM_BOT_TOKEN_FILE` | — | Required outside `test`; never logged (redacted from Bot API errors) |
| `SPATIUM_WEBHOOK_SECRET` / `SPATIUM_WEBHOOK_SECRET_FILE` | — | Required outside `test` |
| `SPATIUM_MINIAPP_URL` | — | `https://` only |
| `SPATIUM_MINIAPP_DIR` | — | Built bundle (`apps/miniapp/dist`) |
| `SPATIUM_PRODUCT_HOST` / `SPATIUM_PRODUCT_PORT` | `127.0.0.1` / `8090` | Bind behind a TLS proxy |
| `SPATIUM_TRUST_PROXY` | `false` | Use `X-Forwarded-For` for the auth rate-limit key only when behind a trusted proxy |
| `SPATIUM_FREE_ACTIVE_DELAY_SECONDS` | `3600` | Free-tier delay |
| `SPATIUM_PUBLICATION_RIGHTS_APPROVED` | `false` | Market-data redistribution gate |
| `SPATIUM_TERMS_URL`, `SPATIUM_SUPPORT_CONTACT`, `SPATIUM_PAYSUPPORT_CONTACT`, `SPATIUM_BOT_USERNAME` | — | Shown by `/terms`, `/support`, `/paysupport` |
| `SPATIUM_LOOP_UPDATES`, `_DELIVERY`, `_FANOUT`, `_SWEEP` | `true` | Disable individual loops |
| `SPATIUM_OPERATOR` | — | Operator identity for CLI writes (audited) |

Flags (contract defaults; overrides are stored and audited): `product.enabled`, `registration.open`, `market.publication.enabled`, `signals.publication.enabled`, `performance.publication.enabled`, `telegram.delivery.enabled` and `subscriptions.recurring.enabled` are **false**; `payments.enabled` and `commercial.automation.enabled` are **true** (owner instruction), but nothing can be bought while `product.enabled` is false and no bot token is configured.

Operator CLI (`node apps/product/dist/admin.js`): `flags`, `flag <id> on|off --reason`, `role <userId> <role> on|off`, `refund <orderId> --reason`, `delivery`, `sweep`, `fanout`.

## 8. Verification evidence

All results below are from this branch, locally and in CI on synthetic, clearly labelled fixtures. None is evidence of production behaviour.

| Suite | Command | Result |
|---|---|---|
| Product core units (initData tamper corpus, entitlement matrix, commercial, payments, bot fuzz, notifications, validation) | `node --test test/product/` | 32/32 |
| Mini App components (states, screens, accessibility, CSP static checks, JS budget) | `node --test test/miniapp/` | 12/12 |
| Scope/secret guards, readiness, commercial terms | `node --test test/worker/scope-and-secrets.test.mjs test/worker/release-readiness.test.mjs test/worker/commercial-terms.test.mjs` | pass |
| PostgreSQL 17 product integration | `VIE_INTEGRATION_FILES=test/integration/product.integration.mjs bash test/postgres/run-integration.sh` | 17/17 |
| Migration 013 direct-SQL enforcement + down/up chain | `bash test/postgres/validate-migrations.sh` | pass |
| Browser E2E (real Chromium against the real server; light/dark AA contrast, tab-bar overlap, offline, locked, payments stubbed) | `bash test/e2e/run-e2e.sh` | 8/8 |

Release readiness (`vie:release:readiness`) after this stage: `product_implementation` and `security_and_entitlements` components are `tested` (all declared files exist; acceptance thresholds are **not** proven), both gates stay blocked; `operational_durability` is `implemented` because `operations.monitoring` has no alert-drill test (AC-OPS-02). The overall verdict stays **NOT_READY**.

## 9. Outstanding blockers and evidence gaps

Deployment model (owner instruction, 2026-12-08): one **production** environment on the normal Bot API with
public registration. Hosting (owner budget rule, 2026-12-08): **free tiers only**, one Render Free web
service (`render.yaml`) and the Supabase Free project `spatium-prod`; no paid plan, add-on or uptime ping.
Telegram updates enter through a Supabase Edge Function and a database queue; the web service sleeps when
idle and is woken by the database ([FREE-TIER-DEPLOYMENT.md](FREE-TIER-DEPLOYMENT.md)). Staging returns
only with a paid plan the owner authorizes.

1. **Payments locked in production.** Production sells nothing until `SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED=true`
   (P-LOCK-01, PI26). Before authorizing, observe one owner purchase and a `refundStarPayment`; this needs
   explicit approval of that charge. The annual 24,000 XTR invoice stays withheld, and the recurring
   subscription is not sold.
2. **Publication locked.** Market-data redistribution is unapproved (#3) and VIE-008 is not qualified. Production
   shows only production-mode (exchange) publications (P-LOCK-02), so the signal, market and performance screens
   show "Nothing published yet". There is no fixture or mock data anywhere a user can see.
3. **Deployment.** Owner steps remain, in [TELEGRAM-SETUP.md](TELEGRAM-SETUP.md):
   - create the bot;
   - create the GitHub environment secrets and run the `migrate` workflow;
   - create the Render Free Blueprint (no payment method on the workspace);
   - run the `SPATIUM admin` workflow: `webhook-set`, the flags, then `bootstrap-owner` after `/myid`;
   - configure the BotFather Mini App and menu button.

   The Edge Function is deployed separately to Supabase (free, no secret needed).
4. **Operational evidence.** Still to be observed once deployed:
   - device matrix (iOS, Android, Desktop);
   - load test;
   - alert drill (AC-OPS-02);
   - the first scheduled backup and restore against Supabase;
   - Render's `X-Forwarded-For` chain.
   - the cold-start delay of the first reply after idle (expected about one minute) and the pg_net wake
     request reaching Render.
5. **Free-plan limits.** Supabase Free has no managed backups (the workflow's encrypted backups replace them),
   a 500 MB limit, and pauses after a week of inactivity. Render Free sleeps after 15 idle minutes (about one
   minute cold start), has 750 instance hours, 5 GB bandwidth and 500 build minutes a month, and no Shell.
   Order and trial expiry and publication fan-out run only while the service is awake; this is harmless
   while commercial and publication are locked, but must be scheduled in the database before either is
   released.
6. **Single instance.** Enforced by the singleton lock; scaling out needs a shared rate limiter.
7. **Sign-off.** The [security review](VIE-009-SECURITY-REVIEW.md) needs owner sign-off; there has been no
   external penetration test. The contract remains `proposed`.

## 10. Release steps

Follow [TELEGRAM-SETUP.md](TELEGRAM-SETUP.md), steps 1 to 8. Each step lists the check it must pass.
