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
2. **Ordered, worst-wins qualification states.** The best computed state is `evidence_complete_pending_acceptance`. `qualified` additionally needs an owner acceptance that is attributable, bound to the exact `evidenceHash`, and verified by a trusted mechanism. No such mechanism exists, so `qualified` is unreachable; an acceptance object is assessed and reported but never trusted because it exists. Synthetic runs can never qualify.
3. **Fail-closed outcomes.** `fail` gives `rejected`, `blocked` (an owner decision) gives `blocked`, and `missing` gives `evidence_missing`. Missing evidence is never a pass and never zero. A declaration without rows yields `missing`, not invented failures.
4. **Pinned, separately approved thresholds.** Thresholds live in a tracked, hashed, `proposed` file, written before any data exists. A validator refuses any relaxation of the evidence rules.
5. **Exact arithmetic.** All ratios, costs and gates use exact decimal strings. Coverage is floored, shares are ceiled, and the floor or ceiling always works against the data.
6. **Strict boundaries.** The command is offline and read-only. It runs no network, database, Telegram or payment code. Final OOS execution is disabled by a compile-time constant until the owner authorizes it.
7. **Separate, validated inputs.** S05 price candles, VIE-001 volume candles and VIE-006 trade-derived one-minute aggregates are separate datasets, each with its own manifest, rights dataset, provenance and evidence class. They must describe one instrument and one class. Every external manifest, row set, register and threshold file is validated at runtime and fails closed.

## Consequences

- Stage 9 can be built and tested completely offline. Its current, honest result is **not qualified**, with explicit blockers.
- Real qualification requires the owner decisions listed in [VIE-008](../VIE-008-HISTORICAL-QUALIFICATION.md), then an authorized collection run.
- The remediation before merge (acceptance integrity, three inputs, runtime validation, disabled OOS) is recorded in VIE-008; the original design let a well-formed acceptance object qualify a report, which this ADR now forbids.
- Linking readiness gate 5 to an accepted report needs a persisted acceptance record. That record is deferred until real evidence exists.
