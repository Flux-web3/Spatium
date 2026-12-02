# ADR-0006: Typed, append-only signal lifecycle (VIE-005)

**Status:** Implemented, tested and merged into `main` via PR #10 on 2 December 2026. The lifecycle-integrity amendment below was merged into `main` via PR #16 (`0b42d32`) on 2 December 2026; owner review remains open
**Date:** 2026-12-01
**Issue:** [VIE-005 #8](https://github.com/Flux-web3/VIE-MAVI/issues/8)

## Context

Trend strategies need trailing stops, rule-based exits and optional partial exits. The original contract had no `exited` state, no typed stop adjustments or current-stop derivation, generic `signal_events.event_type` text, no partial exits, and no database protection for the issuance stop.

## Decision

1. **Issuance is immutable evidence.**
   - `signals.stop_price` is the initial stop and `entry_price` the entry reference.
   - Together with strategy/version, config hash, source candle, data reference, quantity and entry deadline, these fields can never change. A trigger rejects UPDATE of issuance fields and any DELETE.
2. **Lifecycle states:** `qualified` → `active` → terminal `stopped` | `exited` | `expired` | `invalidated` | `cancelled`.
   - `exited` is new and is used only for rule-based exits.
   - `expired`, `invalidated` and `cancelled` apply before entry; exits after entry always go through exit events.
3. **Typed events** with a strictly increasing `sequence_no` and a unique `event_key` per signal.
   - **Event types:** `entry_filled`, `stop_adjusted` (previous/new stop, reason, rule, reference price, source candle), `partial_exit` (quantity, remaining, reference, fill, reason), `stop_hit` (`initial` | `trailing`, stop, fill ≤ stop, quantity), `rule_exit` (reason, reference, fill, quantity), and `expired` / `invalidated` / `cancelled` (reason).
   - **Database enforcement:** SQL CHECK constraints validate the payload per type and the to-state. A trigger requires sequence = previous + 1 and rejects events after a terminal state. Events are append-only.
4. **Validation.**
   - **Stops:** a long stop may only tighten, must stay below the decision reference, and needs a newer source candle and the matching previous stop.
   - **Quantities:** a partial exit must leave a positive remainder; the final exit must close exactly the remainder.
   - **Idempotency:** an identical redelivery is a no-op; a reused key with different content is rejected.
5. **Derivation.** The current stop is derived from issuance plus events: in TypeScript via `replaySignalLifecycle`, in SQL via the view `vie.signal_effective_stop`. The `signals` row holds a projection (state, current stop, closed/remaining quantity, last sequence, terminal reason). It may change only together with exactly one appended event; the repository does both in one row-locked transaction after replaying the domain reducer.
6. **Record classes.** Signals are `forward_shadow` or `backtest` (backtest ⇔ `research_run_id`). A signal references a candle series or a venue mapping. Records are labelled SHADOW / SIMULATED and never represent orders.
7. **Expiry semantics.** `expires_at` = entry deadline (the latest simulated entry time). Position duration is governed by the strategy's exit rules and optional maximum holding period.

## Consequences

- Initial and trailing stop hits, rule exits, expiries and partial exits are separately countable, so stop-loss statistics are no longer polluted by rule exits.
- Corrections must be new signals or new events; history is never rewritten. A replay that would produce different past events (e.g. after a historical candle backfill) is refused and surfaced as a processing failure.
- Migration 004's down script is lossy: it deletes typed and non-mapping signals.

## Amendment (2 December 2026): VIE-005 integrity — migration 008, PR #16 (merged)

Details: [VIE-005-LIFECYCLE-INTEGRITY.md](../VIE-005-LIFECYCLE-INTEGRITY.md).

The audit confirmed the domain reducer. It found that issuance replay compared only part of the issuance, that series identity was not checked, that concurrent issuance raced, and that the database enforced only payload shape, sequence and terminal state. Decisions:

8. **Issuance identity is a complete fingerprint.** SHA-256 over canonical JSON of every domain issuance field (exact decimals) and the persistence context (series, record class, research run, evidence, source references), stored once in `signals.issuance_fingerprint`. Replay with the same fingerprint returns the existing signal and writes nothing; any difference is a typed conflict (`issuance_conflict`). The declared venue, product, symbol and timeframe must equal the referenced candle series before anything is written (`series_identity_mismatch`). Issuance is serialised per key with a transaction-scoped advisory lock. Pre-008 rows get a fingerprint only after a replay is proven equivalent to the reconstructed stored issuance; nothing is backfilled or invented.
9. **The database enforces the lifecycle contract, not just its shape.** Each typed event is validated against the state rebuilt from the append-only history (not against the mutable projection), with the same rules as the reducer (table in the integrity document). The projection is reconciled with the history by deferred constraint triggers at COMMIT, so the event-plus-projection transaction of the repository is unchanged while direct SQL writes that desynchronise them fail.
10. **No history is rewritten.** Migration 008 refuses to install if existing history violates the contract, rather than correcting it.

