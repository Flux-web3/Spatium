# VIE-009 — Stage 10 security review (engineering self-review)

**Date:** 8 December 2026 · **Scope:** `packages/product`, `apps/product`, `apps/miniapp`, migration 013 · **Reviewer:** engineering (AI-assisted) · **Owner sign-off:** outstanding

This is an internal design-and-code review against the Stage 8 design ([VIE-007 security and access](VIE-007-SECURITY-AND-ACCESS.md)) and the contract's `AC-*` criteria. It is **not** an independent audit or penetration test, and it covers a system that has not been deployed. Findings marked *fixed* were corrected on this branch, with tests.

## 1. Assets and trust boundaries

| Asset | Where | Protection |
|---|---|---|
| Bot token | Runtime secret (`SPATIUM_BOT_TOKEN_FILE`) | Never logged, returned or persisted; Bot API errors pass through `redact()`; the internal-error logger strips token patterns; repository secret guard |
| Webhook secret | Runtime secret | Constant-time comparison of `X-Telegram-Bot-Api-Secret-Token` |
| Session tokens | Mini App memory; SHA-256 hash in `vie_app.sessions` | 32 random bytes; idle 1 h, absolute 12 h; revoked on logout and suspension |
| Entitlements, payments, audit | `vie_app` | Role grants, append-only and guard triggers, row locks, unique charge ids |
| Research and ingestion data | `vie`, `vie_pub` | Product role has no `vie` grant; read-only on four `vie_pub` views |

Untrusted inputs: every HTTP request, every Telegram update (even with a valid secret, its content is user-controlled), `initData` before validation, `start_param`, and all Mini App client state.

## 2. Controls reviewed

| Area | Control | Evidence |
|---|---|---|
| Mini App auth | Server-side HMAC validation of raw `initData` (official procedure), constant-time compare, 300 s freshness, 30 s future skew, 4 KB cap, duplicate-key and malformed-hash refusal; `initDataUnsafe` never read | `test/product/init-data.test.mjs` (tamper corpus, P-INIT-05 static check), PI02, E5 |
| Sessions | Opaque random tokens, hash at rest, idle/absolute expiry, logout, suspension revokes sessions in the same transaction | PI02 |
| Step-up | Admin mutations need `initData` signed within 5 min | PI03, E7 |
| Authorization | Contract-driven default-deny router (unknown path 404, unknown method 405); role + feature + consent checks in the service; no cross-user object access | PI08, PI10, entitlement matrix units |
| Input validation | Strict JSON (unknown fields, wrong types, duplicate query parameters and unexpected bodies are 400), 16 KB API and 64 KB webhook body limits | PI09, validation units |
| Rate limiting | Fixed window per class: auth 10/min per IP + Telegram user, read 120, write 30, admin 30 per user, webhook 1,200 global; `Retry-After` | PI11 |
| Webhook | Secret header, store-then-ack, `update_id` idempotency, async processing with retries, group chats ignored, malformed input fails safely | PI12, PI13, bot fuzz units |
| Payments | Stars only (`XTR`, one price, empty provider token); server-generated order payload; pre-checkout re-validates order state, expiry, amount, currency, payer and offer eligibility; grant only on an exact `successful_payment` match, under an order row lock, with a unique charge id; refunds revoke grants; append-only `payment_events` | PI04, PI04b, PI05 (1,000 replays → one grant), PI06, PI07 |
| Commercial integrity | Intro route final, trial eligibility cannot be restored, first-month purchase cannot be undone (DB triggers); recurring plans refused in code | `smoke_013.sql`, PI04, commercial-terms units |
| Audit | Append-only `audit_log` for consent, roles, flags, grants, payments, refunds and suspensions; the product role cannot UPDATE it | `smoke_013.sql`, PI03, PI07 |
| HTTP headers | API: `default-src 'none'`, `frame-ancestors 'none'`, HSTS, nosniff, `no-store`, `no-referrer`. Mini App: `script-src 'self' https://telegram.org`, `style-src 'self'`, `connect-src 'self'`, `frame-ancestors` Telegram Web only | PI08, E8 |
| Client | No `innerHTML`/`eval`, no inline styles or scripts, session in memory only, no third-party requests except Telegram's WebApp script, deep links are navigation only | M12, E5, E8 |
| Static hosting | Bundle loaded once into an allowlisted map; no request-derived filesystem path | `server.ts` review, E8 |
| Notifications | Outbox with dedupe per user and object, preferences re-checked at send, blocked users skipped, `retry_after` honoured | PI14, PI15 |
| Scope | No exchange private endpoints, order execution, withdrawals or non-crypto markets; HMAC use confined to `init-data.ts` | `test/worker/scope-and-secrets.test.mjs` |

## 3. Findings

| # | Severity | Finding | Status |
|---|---|---|---|
| F1 | High | Two introductory first-month invoices opened before either was paid could both pass pre-checkout. The second `successful_payment` then hit the "one paid first month" unique index, so its update failed on every retry: the user was charged with no grant, no flag and no refund path. | **Fixed:** a new intro invoice supersedes earlier unpaid ones; pre-checkout re-checks offer eligibility; a duplicate charge that still arrives is flagged, grants nothing and is refunded automatically (failure is audited for operator follow-up). Index narrowed to fulfilled (`paid`) orders. Test PI04b. |
| F2 | Medium | A charged but mismatched payment (flagged) did not keep its `telegram_payment_charge_id` on the order, and the operator CLI could refund only `paid` orders, so such charges could not be refunded through the product. | **Fixed:** the charge id and `paid_at` are stored on flagged orders; `refund` accepts flagged orders. Test PI04b. |
| F3 | Medium | The rate limiter is in process memory: limits multiply with replicas and reset on restart. | Open: run one instance, or add a shared limiter before scaling. |
| F4 | Medium | `SPATIUM_TRUST_PROXY=true` makes the auth rate-limit key use `X-Forwarded-For`; behind an untrusted or misconfigured proxy a client can rotate that header. | Open (deployment): enable only behind a proxy that overwrites the header. |
| F5 | Low | Telegram test-environment behaviour of Stars invoices, pre-checkout timing (10 s) and refunds is assumed from the Bot API reference, not observed. | Open: release step 4 in [VIE-009](VIE-009-SPATIUM-PRODUCT.md). |
| F6 | Low | Telegram user data (`first_name`, `username`, language) is stored for display and support. There is no retention period or deletion job for `vie_app` yet. | Open: owner decision with the retention policy ([VIE-002](VIE-002-OPERATIONAL-DURABILITY.md)). |
| F7 | Info | `initData` is replayable within its 300 s window to mint a session for the same user. This is inherent to Telegram's design; the short window and per-client auth rate limit bound it. | Accepted. |
| F8 | Info | The Mini App loads `https://telegram.org/js/telegram-web-app.js` without Subresource Integrity, because Telegram updates it in place. | Accepted (Telegram-recommended loading); CSP limits script origins to self and telegram.org. |

## 4. Not covered

- External penetration test, automated dependency vulnerability scanning (not in CI today), and threat modelling with the owner.
- Infrastructure (TLS termination, proxy, database network policy, secret store, backups of `vie_app` in a managed environment): nothing is deployed.
- Device matrix and Telegram client differences (iOS, Android, Desktop, Web).

## 5. Sign-off

| Role | Decision | Date |
|---|---|---|
| Engineering | Controls implemented and tested as listed; F1 and F2 fixed; F3–F6 open | 8 December 2026 |
| Owner | **Outstanding** | — |
