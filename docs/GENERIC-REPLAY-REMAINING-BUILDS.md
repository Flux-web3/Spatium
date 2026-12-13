# Generic replay extraction — source audit and remaining build gates

**Status:** Source audit completed; generic chronological engine is NOT implemented by this document.
**Branch:** `feat/research-strategy-contract`
**Compatibility oracle:** `runS05Replay` in `packages/research/src/replay.ts`
**Lifecycle authority:** `packages/domain/src/signal-lifecycle.ts`
**Accounting authority:** `packages/research/src/ledger.ts`

This document records the mandatory behaviour to preserve before replacing the S05-specific orchestration. It is intentionally explicit: a generic engine that produces similar headline returns but changes event ordering, fill prices, trade states, diagnostics, or manifest identity is not compatible.

## 1. Audited execution contract

| Area | Existing behaviour that must remain invariant |
|---|---|
| Input scope | One sorted, validated, final-candle series; no cross-venue/product/symbol/timeframe blending. |
| Decision timing | Strategy evaluates a completed candle. Signal observability is source close + configured latency. |
| Entry | Entry reference is the next eligible candle open; never the decision candle close. Fill model and cost assumptions are explicit. |
| Delayed entry | `entryDelayCandles` is bounded 0–10 and changes the due candle and deadline. |
| Entry expiry | A missing/non-contiguous due entry candle expires the qualified signal; it must not fill at a later observed price. |
| Pending forward signal | A latest completed candle can leave a qualified, unfilled signal in the result; it must not be reported as an open position. |
| Lifecycle | Every event passes through `applySignalEvent`; event IDs, sequence numbers, monotonic timestamps, state transitions, and quantity arithmetic remain enforced. |
| Intrabar ordering | Stop monitoring precedes the close-phase strategy decision. A stop touched in a candle wins over a competing close-based decision. |
| Stop execution | Long stop reference is min(candle open, stop); a gap-through-stop executes from the worse open and is explicitly flagged. |
| Stop adjustment | Stops can only tighten. Adjustments apply after the decision and are subject to lifecycle source-candle ordering. |
| Rule exit | Decision at close; exit is scheduled for the next candle open. |
| Partial exit | Fraction is of original issued quantity; pending partial exit executes at next open; it must leave a positive remainder or be explicitly skipped and flagged. |
| Data gaps | Gaps are counted in-window; entry gaps expire; stop-monitoring uncertainty and delayed exits are separately flagged. |
| Costs | Fees, half-spread and slippage are explicit. A null cost model means net P&L is unavailable, not zero-cost. |
| Funding | Spot funding is not applicable. Perpetual funding is unavailable unless supplied with complete coverage and usable marks; missing funding is never assumed zero. |
| Ledger | One trade per signal, derived from lifecycle events. Entry/exit fills are re-derived and checked against the declared cost model. Quantities, realized gross/net, fees, spread, slippage and funding reconcile. |
| Marks/excursions | Open remainder is marked at the last eligible close; realized and unrealized results stay separate; MFE/MAE use the entry-to-exit/mark candle window. |
| Determinism | Signal IDs derive from run ID, config hash, series key and source candle time. Manifest pins engine/lifecycle versions, config, data snapshot, costs, fill, funding and window. |
| Diagnostics | Preserve candles-in-window, gaps, blocked entries and expired-signal counts, plus per-signal flags. |

## 2. Source-level findings that affect extraction

1. The replay runner is not merely a loop over decisions. Its open, intrabar, and close phases define precedence. Preserve that phase order exactly.
2. `SignalLifecycleView` is the source of truth for current stop, entry state, remaining quantity, exits and terminal state. Do not create a parallel mutable lifecycle.
3. `buildSimulatedTrade` is the source of truth for trade accounting. Do not reimplement P&L in the new engine.
4. `ReplayDecision` currently supports only long entries. The engine must reject short decisions until a separately designed short lifecycle exists.
5. The strategy adapter must provide strategy-specific stop-adjustment metadata where the legacy runner emits it. Generic fallback strings must not silently alter S05 event payloads during the parity period.
6. `allowPendingFinalSignal` is represented in the manifest and forward workflow. The generic engine must preserve the precise forward-shadow window semantics rather than infer permission from candle count.
7. S05's evaluation payload is strategy-native. The generic engine must not coerce it into S05 columns for S01/S08 or discard the payload when creating common evaluation rows.

## 3. Remaining implementation builds

### Build 5 — generic chronological replay kernel
- Introduce a strategy-neutral replay input/result/manifest and a runner consuming `ReplayStrategyRuntime`.
- Reuse the domain lifecycle reducer, fill simulator, snapshot/hash utilities and trade ledger.
- Keep the legacy `runS05Replay` callable as the oracle until parity is demonstrated.
- Add frozen fixtures covering: ordinary entry/exit; pending final entry; latency; delayed entry; expiry on a gap; stop-first precedence; gap-through-stop; trailing-stop adjustment; partial exit then final exit; missing costs; unavailable/incomplete funding; open-trade marking.
- Compare normalized legacy/new outputs field-by-field. Normalization may remove only explicitly documented engine metadata; it must not hide issuance, event, fill, ledger, diagnostic or data-snapshot differences.
- Do not switch worker/backtest callers in this build until the parity suite passes.

### Build 6 — generic persistence and worker routing
- Generalize replay persistence to accept the generic manifest/evaluation envelope and strategy registration.
- Preserve append-only lifecycle writes, UUID/source-candle linkage, run idempotency and run-manifest conflict protection.
- Keep the S05 persistence wrapper backward compatible.
- Add worker strategy-version resolution from an explicit allowlisted registry; unknown versions fail closed.
- Add database integration coverage for transaction rollback, duplicate run keys, event replay, generic evaluations, signal-to-evaluation linkage and ledger reconciliation.
- No live publication or strategy activation.

### Build 7 — S01 strategy implementation
- Implement S01 as its own immutable version and typed configuration.
- Scope: approved pilot universe BTC/ETH/SOL; one venue/product/series per replay; Spot and linear perpetual series kept separate; long-only until lifecycle expansion is separately approved.
- Signal: multi-timeframe trend context with volume-confirmed range breakout, 4H decision and 1D context, with point-in-time feature construction.
- Explicitly define breakout range, trend regime, volume baseline, invalidation, stop, holding/exit and warm-up rules before coding.
- Add no-lookahead, candle-boundary, data-gap, deterministic-hash and adverse-cost tests.
- No strategy is promoted on in-sample results.

### Build 8 — S08 strategy implementation
- Implement S08 independently as an immutable version.
- Scope: 1H shock / short-horizon reversal; 1H signal and 1H–4H holding horizon.
- Define shock normalization, event qualification, reversal confirmation, entry expiry, stop and time-based exit before coding.
- Test extreme outliers, volatility regimes, spread/liquidity exclusions, gaps, overlapping shocks and cost sensitivity.
- Keep S08 decision/evaluation payloads native; do not map them into S05 fields.

### Build 9 — validation, walk-forward and research evidence
- Port walk-forward selection to the generic runner; selection uses training data only and test data is evaluated once.
- Add untouched holdout evaluation, multiple-testing controls, parameter stability, turnover, drawdown, tail loss, cost/funding sensitivity, per-market/per-period breakdowns and sample-adequacy gates.
- Ensure no strategy is described as profitable or production-approved until pre-registered acceptance thresholds and independent review pass.
- Persist protocol, code version, data snapshot, entitlement evidence, costs and complete run manifests.
- Data rights remain a hard gate for each provider, dataset, storage/retention and commercial use.

### Build 10 — product integration and release gate
- Add strategy-neutral research run, evaluation, signal and trade reporting to the API and Mini App/admin surfaces without exposing internal-only diagnostics as user promises.
- Keep all strategies disabled by default; do not send user alerts or create forward-shadow jobs merely because a strategy can replay.
- Add user-facing status labels that distinguish candidate, data-ineligible, validation-pending, shadow-approved and production-approved.
- Verify migration up/down/reapply on PostgreSQL 17, package builds, worker tests, API tests, Mini App tests, end-to-end acceptance, data entitlement checks and Render deployment health.
- Keep billing/subscription gating and access controls unchanged unless separately approved.

### Build 11 — S05 retirement (separate change)

> **Superseded in part (13 December 2026, [ADR 0017](DECISIONS/0017-s05-research-baseline-policy.md)).** S05 is not retired from research. S05-v1 is an immutable research baseline; successors may be researched; S05 stays disabled in production. The retention rules below still apply. S05 runtime code is still needed for research and must not be removed.

- Only after S01/S08 use the generic engine and historical S05 runs can be reproduced from frozen manifests.
- Disable S05 scheduling/selection first; retain historical strategy version records, run manifests, evaluations, signals, lifecycle events, trade ledger and source snapshots.
- Remove only unused S05 runtime code in a separately reviewed PR. Never delete historical evidence or rewrite old manifests.
- This is not part of the generic-engine PR and is not authorized by the fact that S05 is being dropped as a future strategy.

## 4. Release and validation constraints

- GitHub Actions quota is exhausted per the user's explicit instruction. Do not manually dispatch or rerun workflows. Automatic workflows triggered by pushes may appear; report their actual state only.
- A test file being authored is not evidence that it passed.
- No merge, production deploy, migration execution, strategy activation, alert publication, or profitability claim is implied by these builds.
- Keep the PR draft until compatible local/CI validation is available and all required gates have evidence.
