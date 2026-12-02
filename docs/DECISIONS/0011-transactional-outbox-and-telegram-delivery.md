# ADR-0011: Transactional notification outbox and Telegram delivery semantics

**Status:** Proposed (implemented on unmerged branch `feat/spatium-vie002-operational-durability-v1`; real delivery disabled)
**Date:** 2026-12-02

## Context
Signals and health events must reach the owner without being lost across restarts. The Telegram Bot API `sendMessage` has no idempotency key, so a timeout after sending cannot tell whether the message arrived. An in-memory queue would lose intent on a crash.

## Decision
1. **The database is the source of truth.** A notification intent is written in the **same transaction** as the signal issuance, lifecycle event or alert transition that causes it. Enqueue is idempotent by key; a conflicting payload is rejected.
2. **Explicit lifecycle.** States: pending, claimed, sending, sent, retryable_failure, permanent_failure, delivery_unknown, dead_letter, suppressed, cancelled. Transitions are enforced by the database. Intent is immutable. State history and attempts are append-only.
3. **Claiming.** `FOR UPDATE SKIP LOCKED` with lease tokens, renewal and expiry recovery. An expired *claimed* lease returns to pending (nothing was sent); an expired *sending* lease becomes `delivery_unknown`.
4. **Delivery is at-least-once-capable, not exactly-once.** An ambiguous outcome (timeout after send, connection reset, 500, unexpected success schema) is `delivery_unknown`. It is never retried automatically and is resolved by the operator, with an audit record. Clear pre-acceptance failures and 429 / 502–504 get bounded retries; 400/401/403/404 are permanent and dead-lettered.
5. **Telegram is send-only and fail-closed.**
   - No polling, webhooks, commands or groups. Paid broadcasts are never used.
   - Requests require explicit enablement, dry-run off, a token, an allowlist of positive private-chat IDs reached through recipient references, a non-test environment, production exchange data and an approved strategy.
   - Secrets come only from the runtime secret store and are never logged, persisted or backed up.
6. **The notification layer makes no trading decision.** Suppression is recorded with a reason; delivery outcomes cannot change signal, simulation or portfolio state.

## Consequences
- A crash between "send" and "record" can still produce one duplicate message if an operator chooses to resend. That risk is surfaced to the operator, never hidden.
- Activating delivery needs the owner to supply the token and chat ID through the secret store, re-verify the Bot API contract against current documentation, and approve strategies for notification.
