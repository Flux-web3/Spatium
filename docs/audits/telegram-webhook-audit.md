# Telegram webhook audit (`telegram-webhook`, verify_jwt = false)

Scope: read-only. The `verify_jwt` setting was not changed.

## Why JWT verification is off

Telegram calls the webhook URL with a plain HTTPS POST. It cannot attach a Supabase JWT, so with
`verify_jwt = true` the Supabase gateway would reject every update before the function runs. The setting is
declared in `supabase/config.toml` with that reason, and the deployed function reports `verify_jwt: false`.
**verified (code read, prod read)**

## What authenticates a request instead

Telegram's `setWebhook` accepts a `secret_token`; Telegram then sends it on every call in the
`X-Telegram-Bot-Api-Secret-Token` header. The chain in this repository:

1. `handler.ts` rejects with 401 any request whose header is missing or not 32 to 256 characters of
   `[A-Za-z0-9_-]` (Telegram's allowed alphabet). Such requests never reach the database. Non-POST gets 405;
   bodies over 64 KiB get 413; non-JSON or a missing/unsafe `update_id` gets 400. **verified (code read)**
2. A well-formed request goes to `public.spatium_telegram_intake(p_secret, p_update)` over the Data API using
   the function's service key (never the anon key). **verified (code read)**
3. That wrapper calls `vie_app.intake_telegram_update` (migration 014), which hashes the header with SHA-256 and
   compares it with `vie_app.runtime_settings.telegram_webhook_secret_sha256`, or with the previous hash while
   `telegram_webhook_secret_previous_until` is in the future (rotation window). With no stored hash it fails
   closed. Only after a match is the update inserted, de-duplicated by `update_id`. **verified (code read)**
4. The function answers 200 only after the row is committed (or was a duplicate), so an update is never
   acknowledged before it is durable; any error answers 503 and Telegram retries. **verified (code read)**

## Production state (13 Dec 2026)

| Check | Result |
| --- | --- |
| Deployed function source vs repository | Same `index.ts` and `handler.ts` content (side-by-side read) **verified (prod read)** |
| Current secret hash stored | yes; no previous hash; no rotation window open **verified (prod read)** |
| `anon` / `authenticated` can execute `public.spatium_telegram_intake` | no / no **verified (prod read)** |
| `service_role` can execute it | yes (required) **verified (prod read)** |
| `anon` / `authenticated` / `service_role` USAGE on `vie`, `vie_app`, `vie_pub` | none **verified (prod read)** |
| Stored updates | 12, all `done`; last on 10 Dec 2026 14:28 UTC **verified (prod read)** |
| Edge function requests in the last 24 h | none logged **verified (prod read)** |

The plaintext secret is not stored anywhere in the database, only its hash. The value Telegram was given could
not be checked from here (that needs the bot token and `getWebhookInfo`). **blocked**

## Residual risks

| # | Risk | Severity | Notes |
| --- | --- | --- | --- |
| W1 | Anyone who knows the URL can make the function run. A request with a malformed header costs one Edge Function invocation and stops there; a well-formed wrong secret also costs one RPC and a hash compare. | Low | Free plan allows 500,000 invocations a month. A flood could use that quota; Supabase restricts the project after a grace period rather than charging. **inferred** |
| W2 | The hash compare uses `=` (not constant time). | Very low | It compares SHA-256 digests of the attacker's own input, so timing reveals digest prefixes, not the secret. **inferred** |
| W3 | Rotation depends on an operator setting the previous hash and expiry before calling `setWebhook` with the new secret. | Low | Documented in migration 014; no automated check that the stored hash matches Telegram's. **verified (code read)** |
| W4 | A request with a valid secret and a forged update body would be stored. | Low | Only someone holding the secret can do this; the secret is the trust boundary, as Telegram intends. **inferred** |

## Recommendations (none applied)

1. Keep `verify_jwt = false`; turning it on would stop all bot traffic. **inferred**
2. Add an operator check that calls `getWebhookInfo` and alerts when `last_error_message` is set or
   `pending_update_count` grows. **proposed**
3. If invocation abuse ever shows up in logs, rotate the secret and re-register the webhook URL; both are free.
   **proposed**
