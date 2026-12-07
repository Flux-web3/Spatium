# ADR 0014 — Historical qualification evidence model (Stage 9, VIE-008)

**Status:** accepted (engineering); acceptance thresholds proposed, not owner-approved · **Date:** 7 December 2026

## Context

Stage 9 must judge rights-cleared historical data and the S05, VIE-001 and VIE-006 research on it. No such data exists, and none may be collected without owner authorization. The risks are the classic ones:

- presenting fixtures as validation;
- mixing in-sample, out-of-sample and live evidence;
- tuning thresholds on the data;
- re-running a one-shot OOS;
- treating missing costs or funding as zero.

## Decision

1. **Separate evidence classes.** The classes are `synthetic`, `historical`, `out_of_sample` and `live`. One class is allowed per run. Every row's provenance must match its class. The final OOS is its own dimension and class. `live` is never Stage 9 evidence.
2. **Ordered, worst-wins qualification states.** The best computed state is `evidence_complete_pending_acceptance`. `qualified` additionally needs an attributable owner acceptance record of a real-data report. The command never creates one, and synthetic runs can never qualify.
3. **Fail-closed outcomes.** `fail` gives `rejected`, `blocked` (an owner decision) gives `blocked`, and `missing` gives `evidence_missing`. Missing evidence is never a pass and never zero. A declaration without rows yields `missing`, not invented failures.
4. **Pinned, separately approved thresholds.** Thresholds live in a tracked, hashed, `proposed` file, written before any data exists. A validator refuses any relaxation of the evidence rules.
5. **Exact arithmetic.** All ratios, costs and gates use exact decimal strings. Coverage is floored, shares are ceiled, and the floor or ceiling always works against the data.
6. **Strict boundaries.** The command is offline and read-only. It runs no network, database, Telegram or payment code, and the one-shot OOS is never executed by it.

## Consequences

- Stage 9 can be built and tested completely offline. Its current, honest result is **not qualified**, with explicit blockers.
- Real qualification requires the owner decisions listed in [VIE-008](../VIE-008-HISTORICAL-QUALIFICATION.md), then an authorized collection run.
- Linking readiness gate 5 to an accepted report needs a persisted acceptance record. That record is deferred until real evidence exists.
