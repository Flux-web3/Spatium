# ADR-0008: Constrained benchmark portfolio and period reports (VIE-004)

**Status:** Implemented, tested and merged into `main` via PR #11 on 2 December 2026. The canonical benchmark profile is **not approved** (all owner values pending); deployment and owner review remain outstanding.
**Date:** 2026-12-01
**Issue:** [VIE-004 #6](https://github.com/Flux-web3/VIE-MAVI/issues/6)

## Context

The per-signal ledger answers what each signal would have done alone. The approved signal-performance specification also requires a constrained benchmark portfolio (finite capital, sizing, concurrency, exposure, margin), reconciled daily/ISO-weekly/monthly/quarterly/yearly reports and correction lineage. Capital, sizing and limits are owner decisions that have not been made; venue margin tiers and funding history are not available.

## Decision

1. **Separate engine, separate ledger.** The portfolio consumes each signal's lifecycle legs (reference prices and times) and reprices fills with the policy's execution profile. It never writes to signals or per-signal simulations. Reports show both views separately.
2. **Immutable policy versions with explicit purpose.** Owner values are nullable without defaults. Only an `official` + `approved` version (approval recorded) runs in official mode. `test_only` fixtures run only in test mode and can never be approved or published to production, enforced in code and in the database. An unapproved policy yields `not_configured`: no monetary output, every candidate recorded as `policy_not_approved`.
3. **Deterministic admission** (`vie-admission-order-v1`) with a typed rejection taxonomy and `same_timestamp_capacity_conflict` for candidates that only lost to a same-instant admission.
4. **Fail closed on unknowns:**
   - missing fees, spread or slippage → `costs_unavailable`;
   - missing funding → `funding_unavailable`;
   - missing authoritative margin tiers → `liquidation_check_unavailable`;
   - a liquidation price at or above the stop → `liquidation_before_stop`.
   No generic liquidation formula is applied to an exchange without its tier data. 25x cannot be configured.
5. **Accounting identity checked on every ledger row** in the engine and again by `vie.portfolio_reconciliation()` inside the write transaction. Runs, positions, candidates, events, ledger and valuations are append-only; the ledger's running balances and the event order are enforced by triggers.
6. **Reports** are immutable snapshots keyed by scope, period and policy version:
   - complete periods are half-open, and boundary events belong to exactly one period;
   - opening equity equals the previous period's closing equity;
   - a correction is a new revision that supersedes the latest one, with a reason.
7. **Scheduling** is durable in PostgreSQL:
   - jobs are derived from the calendar, so missed periods are caught up;
   - one scheduler runs at a time (advisory lock) and job leases are reclaimable;
   - failures are retried on later passes, never in a tight loop.
   Off by default.

## Consequences

- No monetary benchmark figure can appear until the owner approves a complete policy version. Normalised per-signal metrics are reported meanwhile.
- With no margin-tier source integrated, every perpetual is ineligible for the portfolio (Spot only). Integrating a source needs a rights review and a documented liquidation model per venue.
- Approving a policy later creates new report keys from its effective date. Earlier periods stay `not_configured` under the draft, and history is never rewritten.
- Migration 005's down script is lossy (it drops all portfolio, report and publication history).
