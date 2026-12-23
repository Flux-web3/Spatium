# Build 26: event intelligence reports

Status:
- **Implemented and locally verified** on synthetic fixtures.
- **Not wired to publication or alerts.**
- **No external source is enabled.**

## What already existed (Builds 17–18, unchanged)

- Entity resolution and dedup/clustering.
- Verification states, evidence grades, relevance and severity scope.
- Temporal alignment to bars, and event-study controls (matched controls, benchmark, pre-drift,
  overlaps, Bonferroni).
- Move scope (asset, cross-venue, exchange, market-wide) and stored historical comparables.

## Added in `packages/fundamentals/src/event-report.ts`

| Capability | Function | Guarantees |
|---|---|---|
| Source reliability | `sourceReliability` | Point in time: only outcomes resolved by `asOf` count. Beta(1,1) score. `INSUFFICIENT_HISTORY` below 5 resolved claims. |
| Cross-exchange reaction comparison | `compareVenueReactions` | One of NOT_MEASURED, SINGLE_VENUE, CONSISTENT, DIVERGENT. A partial move is flagged as a possible venue-specific cause. |
| Confounders | `detectConfounders` | Flags overlapping asset events, market-wide events, a same-direction market move, and an unmeasured benchmark. |
| Per-event report | `buildEventReport` | Six separate lists: verified facts, unverified claims, historical observations, statistical associations, possible explanations, unknown causes. Always `causality: NOT_ESTABLISHED`, `publication: NOT_PUBLISHED`, `alerts: DISABLED`. Every association says it is not a cause. |
| Replaceable providers | `EventProvider`, `fetchFromProvider`, `FixtureEventProvider` | A provider is called only when explicitly enabled **and** a current rights policy grants ingestion (`grantIngestPermit`). Otherwise it is never called and the result says why. Fixtures assert nothing about commercial permission. |

## Not done (needs owner decisions)

- Approve any external news or on-chain provider and record its rights.
- Wire reports into the API or Mini App. Publication stays off under the Fundamentals release gates.
