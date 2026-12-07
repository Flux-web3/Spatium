# VIE-007 — Security, authentication, access control and payments design

**Status:** proposed (Stage 8 design; Stage 10 implementation). Payments, billing and subscription sales are **disabled** and must stay disabled until the owner authorizes them. The product must work without payments.
**Contract:** [`config/spatium-product-contract.v1.json`](../config/spatium-product-contract.v1.json) · **Architecture:** [VIE-007 product architecture](VIE-007-PRODUCT-ARCHITECTURE.md)

## 1. Telegram facts this design relies on

Verified on 7 December 2026 against the official documentation, Bot API 10.5 (22 November 2026):
- [Mini Apps](https://core.telegram.org/bots/webapps);
- [Payments in Stars](https://core.telegram.org/bots/payments-stars);
- [Bot API](https://core.telegram.org/bots/api);
- [Bots FAQ](https://core.telegram.org/bots/faq).

The contract records them under `telegram.verifiedAgainst`. Re-verify before Stage 10 starts.

| Fact | Source |
|---|---|
| `initData` validation: `secret_key = HMAC-SHA256(key = "WebAppData", message = bot_token)`. The data-check-string is every received field except `hash`, sorted by key, as `key=value` lines joined by LF. Compare `hex(HMAC-SHA256(secret_key, data_check_string))` with `hash`. | Mini Apps — Validating data |
| `initDataUnsafe` must not be trusted; only the raw `initData` string, validated server-side, may be used. `auth_date` must be checked for freshness. | Mini Apps |
| Third-party validation uses an Ed25519 `signature` with Telegram's published public keys (production `e7bf03a2…242d`, test `40055058…72ec`). It is not used by SPATIUM, because SPATIUM holds its own bot token. | Mini Apps |
| Webhooks can carry `X-Telegram-Bot-Api-Secret-Token`, set via `setWebhook(secret_token)`. | Bot API — setWebhook |
| Digital goods and services sold inside Telegram must use Telegram Stars (`XTR`). | Payments in Stars |
| `pre_checkout_query` must be answered within 10 s. Subscriptions use `subscription_period = 2592000` (30 days) with a price of at most 10 000 Stars. `/terms`, `/support` and `/paysupport` are required; refunds via `refundStarPayment`. | Payments in Stars, Bot API |
| Broadcast limits: about 1 message/s per chat, 20/min per group, about 30/s overall; honour `retry_after` on 429. | Bots FAQ |

Consequence: in-Telegram purchase of SPATIUM access can only use Stars. Other providers can only serve purchases outside Telegram, which is out of scope. The provider abstraction exists for testability and for a possible later, separately authorized channel.

## 2. Authentication

**Mini App session creation (`POST /api/app/v1/session`, rate class `auth`: 10/min per IP + Telegram user):**

1. The client sends the raw `Telegram.WebApp.initData` string, nothing else.
2. The server parses it as URL-encoded pairs. Duplicate keys, a missing `hash`, or a body over 4 KB are rejected (400).
3. It recomputes the HMAC as in §1 with the bot token from the secret store, and compares in constant time over the decoded bytes.
4. Freshness: `auth_date` is at most 300 s old (`sessionMaxAgeSeconds`) and at most 30 s in the future (`futureSkewSeconds`).
5. `user` must be present and must not be a bot. `chat_type` and `start_param` are treated as untrusted parameters, never as authorization.
6. The Telegram user id is mapped to a SPATIUM user with an upsert on unique `telegram_user_id`. A suspended user gets 403.
7. The server issues an opaque 256-bit random token. Only its SHA-256 is stored. The client keeps the token in memory, never in `localStorage`, `CloudStorage` or cookies.

The validator rejects a contract that trusts `initDataUnsafe`, uses another validation, or widens these windows (`AC-AUTH-01..03`).

**Sessions:**
- idle expiry 3600 s; absolute expiry 43 200 s;
- revoked on logout, suspension, revocation and role change, in the same transaction;
- a session never outlives the user's active status (`AC-AUTH-06`).

**Step-up:** admin mutations need a session created from initData with `auth_date` at most 300 s old (`session_step_up`). Older sessions get 401 with `step_up_required` (`AC-ACC-05`).

**Webhook:**
- reject any request without the exact secret-token header (constant-time comparison);
- cap the body size;
- store the update keyed by unique `update_id`, then answer 200;
- process asynchronously;
- treat replays as no-ops (`AC-BOT-01`).

Message content in updates is untrusted input: it is validated and length-limited, and never interpreted as HTML.

## 3. Authorization

Order of evaluation, fail closed at the first refusal:

1. **Authentication class** of the endpoint (none, initData, session, step-up, webhook secret).
2. **User status:** `active` only.
3. **Role** of the endpoint (`anonymous`, `user`, `support`, `admin`, `owner`). Support is read-only. Grants, suspension and revocation are admin/owner only. Release authorizations are recorded outside the app.
4. **Feature:** the feature evaluator (§4).
5. **Ownership:** user-scoped resources (watchlists, preferences) are always filtered by the session's user id, so cross-user access is impossible by construction (`AC-API-03`).

The bot uses the same evaluator for commands and alerts. There is no second implementation.

## 4. Entitlements and feature flags

`entitled(user, feature, now)` is true only if every condition holds:
- every flag in `feature.requiresFlags` is on. All flags default to `false`, and `product.enabled` is required by every feature;
- the user's effective tier is in `feature.tiers`;
- the feature's `dataGate` is satisfied. `publication_rights` means the underlying data has approved publication rights, using the existing rights gates;
- the user is active and not suspended.

**Effective tier** is `pro` if either holds; otherwise `free`:
- a subscription in an entitled state (`active` or `cancelled`) with `now < period_end`;
- an unexpired, unrevoked admin grant.

The boundary is exact: access is granted at `endsAt − 1 ms` and denied at `endsAt`, with no grace period (`gracePeriodSeconds: 0`, `AC-ACC-03`).

**Flags:**

| Flag | Authorization needed |
|---|---|
| `product.enabled`, `registration.open` | deployment |
| `market.publication.enabled`, `signals.publication.enabled`, `performance.publication.enabled` | publication |
| `telegram.delivery.enabled` | Telegram delivery |
| `payments.enabled` | payments |

Flags are read from the database with a short cache. An unreadable flag store means every flag is off.

## 5. Subscription state machine

States: `none`, `pending_payment`, `active`, `cancelled`, `expired`, `refunded`, `suspended`, `revoked`. Terminal states: `expired`, `refunded`, `revoked`; a new purchase or grant starts a new subscription record.

| From | To | Trigger |
|---|---|---|
| none | pending_payment | invoice created (payments authorized only) |
| pending_payment | none | invoice expired or pre-checkout declined |
| pending_payment | active | successful payment verified |
| none | active | admin grant |
| active | active | renewal payment verified |
| active | cancelled | renewal cancelled (access continues to period end) |
| cancelled | active | renewal re-enabled |
| active, cancelled | expired | period end reached |
| active, cancelled | refunded | refund recorded |
| active, cancelled | suspended | admin suspend |
| suspended | active | admin reinstate |
| active, cancelled, suspended | revoked | admin revoke |

Every transition writes an append-only audit row in the same transaction (`AC-ACC-04`). The validator rejects any transition out of a terminal state.

## 6. Payments (disabled)

- **Provider interface:** `createInvoice(order)`, `answerPreCheckout(query)`, `recordPayment(update)` and `refund(charge)`, behind an interface in `packages/product`.
- **Providers:**
  - `telegram_stars`: XTR, status `disabled`;
  - `fake_provider`: `test_only`, usable only when `environment = test`.
  - The validator rejects any provider that is neither disabled nor test-only.
- **While disabled:**
  - `POST /access/invoices` returns 403 `payments_disabled`;
  - pre-checkout queries are declined;
  - no invoice link is ever created (`AC-PAY-02`);
  - a non-empty value other than `false` in `SPATIUM_PAYMENTS_ENABLED` counts as *enabled*, and readiness reports it as a critical blocker unless authorized.
- **When authorized (future):**
  - `payment_orders` hold the expected amount, currency, user, plan and a random payload id.
  - Pre-checkout re-validates the order (state, amount, currency, user) and answers within 10 s, with p99 under 2 s (`AC-PAY-03`).
  - `successful_payment` is matched on unique `(provider, telegram_payment_charge_id)`. Duplicates are no-ops (`AC-PAY-01`). A mismatched amount, currency, user or payload grants nothing and is flagged (`AC-PAY-04`).
  - Refunds go via `refundStarPayment` and move the subscription to `refunded`.
- **Proposed owner pricing (XTR):**
  | Plan | Monthly rate | Amount charged | Access period |
  |---|---:|---:|---:|
  | Monthly | 3,000 | 3,000 | 1 month |
  | Quarterly | 2,500 | 7,500 upfront | 3 months |
  | Annual | 2,000 | 24,000 upfront | 12 months |
- **Introductory offers (mutually exclusive, one per Telegram user):**
  - Trial path: 14 days free from registration, then 25% off the first monthly subscription (2,250 Stars).
  - No-trial path: waive the trial and receive 50% off the first monthly subscription (1,500 Stars).
  - Discounts apply only to the first monthly purchase; they do not apply to quarterly or annual plans and cannot be stacked or reclaimed through account recreation.
- **Billing mechanics:** Telegram Stars recurring subscriptions are limited to 30-day periods. Monthly may use native recurring billing. Quarterly and annual plans use one-time Stars invoices for 7,500 and 24,000 respectively, grant 3 or 12 months of access, and renew manually. Do not misrepresent these as native recurring billing.
- Prices/promotions are specified but remain proposed and disabled until owner authorization. The entitlement and payment architecture must support trial start/end, promo eligibility/consumption, invoice amount validation, billing period, expiry and audit history.

## 7. Rate limiting and abuse protection

- **Limits per minute** (classes in the contract): auth 10 (IP + Telegram user), read 120 (user), write 30 (user), admin 30 (user), webhook 1200 (global). Responses over the limit get 429 with `Retry-After` (`AC-SEC-02`).
- **Abuse protection:**
  - request size caps;
  - strict JSON schemas with unknown fields rejected;
  - pagination caps;
  - no user-controlled HTML;
  - CSP limiting scripts to self and the Telegram SDK origin;
  - `frame-ancestors` restricted to Telegram web clients;
  - `X-Content-Type-Options`, `Referrer-Policy` and HSTS (`AC-SEC-03`).
- **Bot:** per-user command throttling; `startapp` payloads are allow-listed route identifiers; new registrations can be closed (`registration.open`).
- **Enumeration resistance:** signal public ids are random; admin search needs support/admin; 404 and 403 do not reveal existence across users.

## 8. Secret management

Secrets:
- the bot token;
- the webhook secret;
- the database credentials;
- the backup key reference (existing).

Rules:
- Secrets are supplied by the runtime secret store or environment. They are never committed, logged, echoed in errors or written to the database. Existing redaction applies.
- The webhook secret is random, 32+ bytes, and rotated with the bot token.
- Production must not use the static test authenticator. Readiness reports it as critical.
- CI runs the secret scan (`AC-SEC-01`).
- No secret is ever requested in chat or stored in docs.

## 9. Audit

`vie.audit_events` becomes append-only in migration 013 (`AC-SEC-04`). It records:
- session create and revoke;
- step-ups;
- every admin action with reason;
- every entitlement and subscription transition;
- every payment event;
- flag changes.

Each row carries actor, target, before and after state, request id and time. Admin views are themselves audited.

## 10. Privacy

Stored about a user:
- Telegram user id;
- display fields as needed (first name, username, language);
- consent time;
- preferences;
- access state.

Not stored: phone numbers, contacts, location, or anything about exchange accounts or positions. Retention follows the existing retention framework. Account deletion on request removes identity and preferences, and keeps anonymized audit and payment records where law requires (an owner decision).
