# Surge ↔ fundamentals integration (Build 18)

## Flow
1. The live scanner records a volume surge (`vie.volume_surge_events`).
2. The worker investigates closed surges for which exactly one verified crosswalk asset exists (`fundamentals-repository.investigateSurge`). The investigation is point-in-time, rights-checked and idempotent (`attribution.ts`).
3. `vie_app.v_fi_surge_explanations` serves the stored investigation, for public-audience markets only. Migration **048** adds to that view:
   - `price_change_pct`;
   - `market_concurrency`. This counts the other scanner surges whose window of the same length overlaps this surge's window: the same instrument on other venues, other instruments on the same venue, all other instruments, and venues. Only public-audience surges are counted. The column holds counts only.
4. `surgeExplanationResponse` (product service) classifies the move and builds the explanation using `market-context.ts`:
   - **Move scope:** ASSET_SPECIFIC, CROSS_VENUE_ASSET, EXCHANGE_SPECIFIC, MARKET_WIDE or UNDETERMINED (no 048 data).
   - **Move kind:** VOLUME_SURGE, or VOLUME_AND_PRICE_MOVE when the absolute price change is 1 % or more.
   - The thresholds are engineering defaults, not owner-approved, and the response carries them.
   - **Explanation:**
     - **EVENT_CONTEXT_CONFIRMED:** a verified event, directly linked to the asset, was public and known before the move, and its category fits the move's scope. For example, a token listing does not explain a market-wide move; a macro release can. "Confirmed" refers to the event, never to causation.
     - **POSSIBLE_EXPLANATION:** the event is unverified, indirect, related context only, or inconsistent with the move's scope.
     - **NO_DRIVER_ESTABLISHED:** no event was known before the move. Events published after the move are listed and are never treated as explanations.
     - **NOT_INVESTIGATED:** no investigation exists. This is never shown as "no news".
5. **News without a market reaction:** `eventMarketReaction` maps event-study controls to REACTION_ASSOCIATED, NO_REACTION_OBSERVED, REACTION_INCONCLUSIVE or REACTION_NOT_MEASURED. An event with no reaction is not a catalyst.

Every output carries `causality: NOT_ESTABLISHED` and `directionalImpact: NOT_INFERRED`. A hidden event (one whose display rights were refused) is counted but never used as an explanation.

## Notifications
- Existing grouping (`volumeSurgeGroupKey`) already merges the same instrument, product and window across venues into one message, and the previous-surge context is already user-scoped.
- `explanationLine()` provides one non-causal, non-directional line for a future alert body.
- Fundamentals alerts stay disabled: `fundamentals.publication.enabled` defaults to false, and the release gate shows `fundamentals_ingestion` as not approved.

## Verification (local, not CI)
- Migration replay 001→048 passes, including the 048 up, smoke, down, rollback-smoke and re-apply cycle.
- The smoke test checks that overlapping, same-length, public surges are counted and non-overlapping ones are not.
- `test/fundamentals/market-context.test.mjs`: 6 tests pass.
- `fundamentals.integration`, `security-catalog` and `storage-remediation`: 17 of 17 integration tests pass.
