# Strategy research framework (Build 19)

Module: `packages/research/src/research-framework.ts` (`spatium-research-framework-v1`). It sits on top of these existing modules:
- chronological replay: `replay.ts`, `replay-strategy.ts`
- costs, funding and fills: `costs.ts`
- 5m execution with gaps and partial fills: `execution-replay.ts`
- walk-forward: `walk-forward.ts`
- decimal P&L metrics: `metrics.ts`
- the deflated Sharpe ratio: `s05-diagnostics.ts`, reused rather than duplicated
- point-in-time multi-timeframe validation: `multi-timeframe.ts`

**Nothing in this framework makes a strategy production-eligible.** Every registry entry has `productionEligible: false`, and passing tests does not change that.

## Timeframes
- **Active policy:** `spatium-intraday-trade-timeframes-v2`, which allows 5m, 10m, 15m, 30m, 45m and 1h. Execution is on 5m.
- `assertIntradayOnlyPlan` refuses any timeframe outside the policy in every role: primary, context, execution, and auxiliary inputs such as regime, risk and sizing.
- 4h, daily and slower timeframes can never influence a decision.
- **Owner decision pending on 1m.** The Build 19 instruction lists 1m as allowed, but the binding 12 December owner rule (policy v2) prohibits it. A v3 candidate that allows native 1m data is registered as `pending_owner_decision` in `packages/domain/src/trading-timeframe.ts`. Activating it is a one-line status change, and it also needs a rights review for native 1m collection. I did not activate it.

## Framework controls
| Requirement | Where it is implemented |
|---|---|
| Chronological replay, point-in-time data | `replay.ts` and `multi-timeframe.ts` (existing) |
| Next-eligible-candle execution | `nextEligibleExecutionOpen` uses the decision close plus latency, rounded up to 5m. The existing `execution-replay.ts` handles the rest. |
| Costs and funding | `costs.ts` (existing) |
| SL/TP precedence | `resolveBarrierExit`: a gap fills at the open; when both barriers are touched in the same bar, the stop is applied first and the trade is flagged ambiguous. |
| Gaps and partial fills | `execution-replay.ts` (existing: blocked_gap, partial_fill_cancelled) |
| Deterministic manifests | `buildResearchManifest` produces a canonical, order-independent hash that includes the policy version and the trial count. |
| Walk-forward and stability | `walk-forward.ts` (existing) and `foldStability` |
| Untouched OOS | The manifest requires the holdout to start after the development window ends. `authorizeHoldoutEvaluation` requires an owner approval bound to the manifest hash, accepts real market data only, and allows single use per strategy family and window. |
| Cross-asset and cross-exchange coverage | The manifest universe lists each venue, product and symbol. Metrics are computed per group with `summarizeByGroup` (existing). |
| Multiple testing | `holmAdjust` (family-wise) and `deflatedSharpeRatio`, which counts every configuration examined. |
| Correlation and portfolio | `bucketReturns`, `pearson` and `evaluatePortfolio`. These give the correlation matrix, the equal-weight drawdown, the diversification ratio, and the pairs with correlation of 0.7 or more. |
| Metrics | `riskMetrics` covers expectancy, PF, payoff ratio, win rate, per-trade Sharpe and Sortino, compounded maximum drawdown, worst trade, ES5 (only with 20 or more trades), skew, kurtosis, exposure, turnover per day, trade count and sample adequacy. |

## Strategy status (`RESEARCH_REGISTRY`)
| ID | Status | Notes |
|---|---|---|
| s05-v1 | Immutable baseline | Uses 1d and 4h. Disabled in production permanently. Hashes are pinned (ADR 0017), records are preserved, and the final OOS is refused without approval. |
| s05-v2-intraday-donchian | Hypothesis registered | 1h Donchian breakout with 5m execution. Falsification criteria are pre-registered. Not implemented. |
| s05-v3-volume-confirmed | Hypothesis registered | Must beat a matched ablation. Not implemented. |
| s05-v4-adaptive-regime | Hypothesis registered | Regime inputs must be 1h or faster. Not implemented. |
| s01 | Audited; redesign required | 4H and 1D removed from decisions. The original documented definition is preserved. Not implemented, so there is no historical run. |
| s08 | Audited; redesign required | Already 1h. Correlation with the S05 successors must be measured. Not implemented. |
| sr01-v2 | Research implemented (event study) | 4h removed in v2. No entries or trades. |
| r01 | Overlay design | A risk overlay only: `applyRiskOverlay` can only reduce exposure. |

No backtest, forward run or OOS evaluation was executed in this build. `forward:run` was not invoked, and no synthetic result is presented as market evidence.
