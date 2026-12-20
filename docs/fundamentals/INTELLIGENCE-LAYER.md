# CFIE intelligence layer (Build 17)

Module: `packages/fundamentals/src/intelligence.ts` (`cfie-intelligence-v1`). It is a pure, deterministic library. It adds no schema, sources, ingestion, publication, alerts or trading. Every function runs on records the caller supplies, and those records have already passed the rights checks in `rights.ts` and `observations.ts`.

## What it adds

| Capability | Function | Notes |
|---|---|---|
| Finer taxonomy (23 types) | `EVENT_TYPES`, `suggestEventType` | Each type maps to an existing stored category (migration 042 CHECK), so there is no schema change. Each type has a family, a scope (ASSET, EXCHANGE, SECTOR or MARKET_WIDE) and a market connection (DIRECT, INDIRECT or REQUIRES_EVIDENCE). Suggestions are always `requiresReview: true`. |
| Verification status | `deriveVerificationStatus` | CONFIRMED, REPORTED, RUMOUR, UNVERIFIED_CLAIM or RETRACTED. Hedged language ("reportedly", "rumoured", "sources say") never yields CONFIRMED unless a primary source confirms it. |
| Evidence quality | `assessSourceEvidence` | Grades run from A to D, based on source class, lineage, timestamp precision, publication time and link. Syndicated copies and synthetic fixtures never count as independent. |
| Entity resolution | `resolveEntities` | Covers tokens, exchanges, protocols and organisations, with validity windows. Tickers match only in `$TICKER` or `(TICKER)` form. When two verified entities share a surface form, the result is AMBIGUOUS and is never auto-resolved. Unverified aliases stay UNRESOLVED. |
| Clustering | `clusterEvents` | Uses union-find within a time window. Items must share an entity, and also share a content hash, a family plus a similar title, or the same type. The earliest observation represents the cluster. `independentSources` excludes syndicated copies. |
| Relevance | `scoreAssetRelevance` | Score from 0 to 1, built from linkage × market connection × verification. REQUIRES_EVIDENCE types (natural disasters, geopolitics) are capped at 0.1 unless a market connection is documented. Exchange-scoped events score 0 for assets that don't trade on that exchange. This measures relevance, not a price prediction. |
| Point-in-time alignment | `alignEventToMarket` | Information time is the publication time. A scheduled event's information time is its announcement. Without either, discovery time is used and the result is flagged. The first eligible bar opens at or after information time plus timestamp precision. If precision is unknown, no bar is aligned. The function also flags DAY precision and late discovery (over 6 h). |
| Event-study controls | `assessEventStudyControls` | Returns ASSOCIATION_OBSERVED only when all of these hold: the window is valid, matched controls exist, the Bonferroni-adjusted tail probability is ≤ 0.05, there are no overlapping events, there is no pre-event drift, the move is not market-wide, and timing precision is under 1 h. Otherwise it returns INCONCLUSIVE, NO_DISTINGUISHABLE_RESPONSE or NOT_MEASURED. |
| Structured analysis | `buildFundamentalAnalysis` | Covers classification, affected assets with relevance, source evidence, event and discovery timestamps, confidence and verification, observed response per asset (NOT_MEASURED when absent), historical comparables (stored records only; NONE_STORED otherwise), alternative explanations and uncertainty. |

## Invariants (tested in `test/fundamentals/intelligence.test.mjs`)

- `causality: "NOT_ESTABLISHED"` and `directionalImpact: "NOT_INFERRED"` appear on every control assessment and every analysis.
- The layer adds no events, comparables or measurements. A missing value is NOT_MEASURED or NONE_STORED, never zero.
- A disaster or geopolitical event is not linked to crypto prices without documented evidence.
- A correlation is labelled ASSOCIATION at most.

## Status

- Implemented and locally verified: 10 unit tests, plus the existing fundamentals suite.
- Not wired to ingestion or publication. Those remain disabled under the release gate (`fundamentals_ingestion` not approved).
- No data source is approved.
