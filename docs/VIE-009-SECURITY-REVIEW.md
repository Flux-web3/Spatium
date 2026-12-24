# VIE-009 — Stage 10 security review (engineering self-review)

**Date:** 8 December 2026 · **Scope:** `packages/product`, `apps/product`, `apps/miniapp`, migrations 013–014, `supabase/functions/telegram-webhook`, `.github/workflows/spatium-admin.yml` · **Reviewer:** engineering (AI-assisted) · **Owner sign-off:** outstanding

This is an internal design-and-code review against the Stage 8 design ([VIE-007 security and access](VIE-007-SECURITY-AND-ACCESS.md)) and the contract's `AC-*` criteria. It is **not** an independent audit or penetration test, and it covers a system that has not been deployed. Findings marked *fixed* were corrected on this branch, with tests.

## 1. Assets and trust boundaries

| Asset | Where | Protection |
|---|---|---|
| Bot token | Runtime secret (`SPATIUM_BOT_TOKEN_FILE`) | Never logged, returned or persisted; Bot API errors pass through `redact()`; the internal-error logger strips token patterns; repository secret guard |
| Webhook secret | Held only by Telegram; SHA-256 hash in `vie_app.runtime_settings` | Generated per `webhook-set`, never output; hash compared in the database (edge intake). Direct intake (non-free deployments) still uses a runtime secret with constant-time comparison |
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
| Owner bootstrap | One-time, operator-only, under a transaction advisory lock; existing active account only; `/start` and client input never grant roles; refusals audited | PI18 (24 concurrent attempts → 1 owner) |
| Webhook setup | Local URL/port/secret validation before any Telegram call; `getMe` must match `--confirm` and `SPATIUM_BOT_USERNAME`; pending updates kept; production needs a release authorization; token and secret redacted | PI20 |
| Database identity | Runtime refuses a superuser, a role with `vie` access or a non-member of `vie_product_app`; login role created from a SCRAM verifier only; verify-full TLS to Supabase with a pinned CA; Supabase API roles checked to have no access to SPATIUM schemas | PI24, P-CFG-04, `spatium-production-database.yml` |
| Scope | No exchange private endpoints, order execution, withdrawals or non-crypto markets; HMAC use confined to `init-data.ts` and the SCRAM verifier in `login-role.ts` | `test/worker/scope-and-secrets.test.mjs` |

## 3. Findings

| # | Severity | Finding | Status |
|---|---|---|---|
| F1 | High | Two introductory first-month invoices opened before either was paid could both pass pre-checkout. The second `successful_payment` then hit the "one paid first month" unique index, so its update failed on every retry: the user was charged with no grant, no flag and no refund path. | **Fixed:** a new intro invoice supersedes earlier unpaid ones; pre-checkout re-checks offer eligibility; a duplicate charge that still arrives is flagged, grants nothing and is refunded automatically (failure is audited for operator follow-up). Index narrowed to fulfilled (`paid`) orders. Test PI04b. |
| F2 | Medium | A charged but mismatched payment (flagged) did not keep its `telegram_payment_charge_id` on the order, and the operator CLI could refund only `paid` orders, so such charges could not be refunded through the product. | **Fixed:** the charge id and `paid_at` are stored on flagged orders; `refund` accepts flagged orders. Test PI04b. |
| F3 | Medium | The rate limiter is in process memory: limits multiply with replicas and reset on restart. | **Mitigated:** the runtime takes a session advisory lock (`vie_app.product_runtime`) before starting its loops; a second instance waits 3 min, then exits (PI25). `render.yaml` pins one instance. A shared limiter is still needed before scaling out. |
| F4 | Medium | `SPATIUM_TRUST_PROXY=true` took the **leftmost** `X-Forwarded-For` entry, which any client can set, so the per-client auth limit could be evaded by rotating it. | **Fixed:** the client is taken `SPATIUM_TRUST_PROXY_HOPS` entries from the right (default 1), the address appended by the trusted proxy (PI27). Render's actual header chain still has to be confirmed after deployment. |
| F5 | Low | Telegram Stars invoices, pre-checkout timing (10 s) and refunds are assumed from the Bot API reference, not observed. | Open, contained: production locks payments, trials and billing off in code until `SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED=true` (P-LOCK-01, PI26). Before authorizing, one owner purchase and refund must be observed. |
| F6 | Low | Telegram user data had no retention period or deletion path. | **Fixed:** the sweep deletes processed updates after 14 d, idle or revoked sessions after 7 d, and finished outbox messages after 30 d (PI23). The operator `erase-user` removes personal data, suspends the account and keeps only pseudonymous ids for payment and audit records (PI22). |
| F7 | Info | `initData` is replayable within its 300 s window to mint a session for the same user. This is inherent to Telegram's design; the short window and per-client auth rate limit bound it. | Accepted. |
| F9 | High | A deployed runtime would have displayed any publication in `vie_pub`, including `test_demo` fixture publications, labelled `fixture`. | **Fixed:** staging and production read only `production`-mode publications (`ProductionPublicationsOnly`); the database already restricts production mode to exchange data. Anything else reads as nothing published (P-LOCK-02). |
| F10 | Medium | Payments and commercial automation default on, so a production deployment would have sold from its first start. | **Fixed:** production locks commercial flags until the owner authorizes a commercial release, and publication flags until rights are approved. The CLI refuses to turn them on, and preflight reports them (PI26). |
| F11 | High | Free-tier intake (migration 014): with no webhook hash stored (before the first `webhook-set`), `NOT (hash = NULL OR …)` evaluated to NULL, and the function accepted any well-formed secret. | **Fixed before release:** each comparison is wrapped in `COALESCE(…, false)`, so the check fails closed. PI28 asserts that an empty settings table rejects every secret. |
| F12 | Medium | Moving webhook intake to a public Supabase Edge Function (`verify_jwt = false`) exposes a new internet-facing endpoint and gives a Supabase API role database access for the first time. | **Mitigated:** the function rejects a missing or malformed secret (32–256 URL-safe characters) before any database call, and bounds the body to 64 KB. Its key can execute only `public.spatium_telegram_intake`, which compares SHA-256 hashes and validates the update. `anon` and `authenticated` cannot execute it, and the `migrate` workflow fails if any API role can use `vie`, `vie_app` or `vie_pub` (P-FREE-01/04, PI28, PI29). There is no per-IP limit at the function: Supabase Free's 500K-invocation quota bounds abuse, and exceeding it restricts service rather than charging. |
| F13 | Medium | The webhook secret had been a Render-generated value visible in the dashboard and needed in two places. | **Fixed:** `webhook-set` generates a new 256-bit secret for each registration, gives it only to Telegram and stores only its hash. The previous hash stays valid for 15 minutes, and a failed `setWebhook` restores it (PI33). The secret never appears in output, logs or audit detail. |
| F14 | Low | The database now makes outbound HTTP requests (pg_net) to the stored wake URL. A tampered setting could make it call other hosts (SSRF). | **Mitigated:** a check constraint limits `wake_url` to `https://<host>[:port]/api/app/v1/health`. The request is a bodiless `GET` with no credentials. Only the product role and the database owner can update the setting, and every change is audited. |
| F15 | Medium | Operator commands moved from a server shell to GitHub Actions. Workflow inputs could inject shell commands, and run logs are readable by repository collaborators. | **Mitigated:** manual dispatch only, from `main`, in environment `spatium-production`, after an approval that `production-gate.mjs` verifies ([production access](release/PRODUCTION-ACCESS.md)); `contents: read`; inputs reach scripts only as environment variables and are validated by regular expressions before use (P-FREE-06). The workflow uses the least-privilege `spatium_app` role, never the owner. **Residual:** `user` prints one user's details into the run log; keep the repository private and its collaborators trusted. |
| F16 | High | Stage 12 adds a public admin website (`/admin`) that can change roles, access and feature switches. | **Mitigated:** sign-in only through Telegram OpenID Connect (ID token verified against Telegram's keys, issuer, audience, expiry) or a GitHub account already linked to a staff user; OAuth code flow with PKCE and single-use, browser-bound state; `__Host-` HttpOnly Secure SameSite=Lax cookie, only its SHA-256 stored; 30 min idle and 8 h absolute lifetime; role re-checked on every request; changes need a sign-in from the last 30 minutes, a per-session CSRF token and a matching `Origin`; no JavaScript and `default-src 'none'` CSP; every change audited (AW01–AW04, AW07, ADM-OIDC-01..04). **Open:** Telegram's OpenID endpoint is verified only at the first real sign-in. |
| F17 | Medium | Sending a coupon to `@username` used the user search, which matches usernames with `ILIKE`, where `_` (common in usernames) is a wildcard. A code could have gone to a different user. | **Fixed before release:** results are filtered to an exact user id, Telegram id or case-insensitive username; more than one match is refused (AW05b). |
| F18 | Low | The coupon guessing limit counted every refusal, including legitimate ones (used up, already redeemed), so a user who lost a race had fewer guesses and could be locked out sooner. | **Fixed:** only unknown codes count toward the 10-per-hour limit (AW05). |
| F19 | Low | A coupon code is a bearer value: anyone who has it can redeem it. | Accepted, bounded: one redemption per person, an optional limit and end date, pause at any time, every redemption audited and individually revocable. Codes grant time-limited Pro access only, never money or payment discounts. |
| F20 | Low | Admin sign-in rate limiting (10 per minute per address) relies on the client address from F4 and on process memory (F3). | Accepted with F3/F4: one instance, proxy hop count configured. |
| F8 | Info | The Mini App loads `https://telegram.org/js/telegram-web-app.js` without Subresource Integrity, because Telegram updates it in place. | Accepted (Telegram-recommended loading); CSP limits script origins to self and telegram.org. |

## 4. Not covered

- External penetration test, automated dependency vulnerability scanning (not in CI today), and threat modelling with the owner.
- Infrastructure as deployed: the Edge Function on Supabase's runtime, pg_net wake requests reaching Render, Render's proxy header chain, Supabase network restrictions (none set on the Free plan), and the first real backup and restore run. Configuration is reviewed; behaviour is not yet observed.
- Device matrix and Telegram client differences (iOS, Android, Desktop, Web).

## 5. Sign-off

| Role | Decision | Date |
|---|---|---|
| Engineering | Controls implemented and tested as listed; F1, F2, F11, F13, F17 and F18 fixed; F3, F5, F12, F14, F15 and F16 mitigated or open | 8 December 2026 |
| Owner | **Outstanding** | — |
