# Build 25: strategy engineering (20 Dec 2026)

Status:
- **Implemented and locally verified** with unit tests on seeded synthetic data.
- **Performance evaluation is blocked.** No licensed real-market 5m dataset is available to the
  research runner, so every experiment on real data returns `BLOCKED`.
- **No profitability claim is made. Nothing is production-eligible.**

## Timeframe policy (unchanged)

- Active policy **v2**: 5m, 10m, 15m, 30m, 45m, 1h. Here 1m is prohibited (owner rule, 12 Dec 2026).
- The newer request lists "1m, 5m, 10m, 15m, 30m, 45m, 1h". This conflicts with v2.
- As instructed, v2 stays in force until the owner resolves the conflict. `assertIntradayOnlyPlan`
  refuses 1m, 4h and 1d in every role, and a test pins this.
- If 1m is approved, it needs a **native 1m source**. 1m can never be derived from 5m. It also needs
  a new policy version, not an edit to v2.

## What exists now (`packages/research/src/intraday-strategies.ts`, `sr01-zone-lifecycle.ts`)

| Id | Decision / context | Mechanics | Registry status |
|---|---|---|---|
| `s05-v1` | 1d/4h | unchanged (frozen manifests, production disabled, no forward run, no final OOS without approval) | IMMUTABLE_BASELINE |
| `s05-v2-intraday-donchian` | 1h / – | Donchian(N) breakout; ATR stop and target; time cap | RESEARCH_IMPLEMENTED |
| `s05-v3-volume-confirmed` (+ `…-ablation`) | 15m / 1h | 15m breakout + RVOL ≥ k + 1h EMA trend. The matched ablation (no volume) is a separate identity. | RESEARCH_IMPLEMENTED |
| `s05-v4-adaptive-regime` | 15m / 1h aux | Breakout gated by a point-in-time regime: volatility percentile band and 1h efficiency ratio. Rejections are recorded by regime. | RESEARCH_IMPLEMENTED |
| `s01-intraday-v1` | 15m / 1h | 1h EMA trend, 15m ROC momentum, RVOL, breakout-bar quality (range in an ATR band, close location). Stop below the breakout bar plus an ATR buffer; R-multiple target; time cap. Historical `s01` is untouched. | RESEARCH_IMPLEMENTED |
| `s08-shock-reversal-v1` | 1h / – | Shock = return z-score + volatility expansion + volume shock. Confirmed reversal trades against the shock. A failed reversal is rejected. Adaptive stop beyond the shock extreme; retrace target; max holding. | RESEARCH_IMPLEMENTED |
| `sr01-v2` + lifecycle | 1h zones / 15m | The existing causal detector, plus: touch, reaction or failed reaction, breakout, retest held or failed, expiry, and a point-in-time strength score (members, reactions, age decay). | RESEARCH_IMPLEMENTED |
| `r01` | 1h | Overlay: scale = min(1, target/realised vol). It is 0 when volatility is unknown or above the block level. It never increases exposure. | OVERLAY_DESIGN (implemented) |

**Shared mechanics:**
- **Chronological replay.** One position at a time.
- **Point-in-time inputs.** Higher-timeframe context comes only from fully closed bars. A test checks
  that decisions are unchanged when every later bar is replaced or truncated.
- **Next-eligible 5m execution.** Entry at the first 5m open after decision close plus latency.
- **Costs.** Fees, spread and slippage are applied against the trader; there is no implicit zero.
- **Barriers.** Adverse-first stop/target precedence; gaps fill at the open; ambiguous bars are
  counted.
- **Funding.** Longs pay positive rates. Spot cannot take funding, and a perp must state it.
- **Walk-forward selection** on train windows only. Corrupting a later test window does not change
  earlier selections.
- **Multiple testing.** Every candidate counts as a trial.
- **Statistics.** Student-t p-values with Holm adjustment across the compared family.
- **Portfolio.** Bucket-return correlation, plus the S08-versus-S05 complement check
  (`compareExperiments`).
- **Reproducibility.** Deterministic parameter and report hashes. The holdout stays behind
  `authorizeHoldoutEvaluation`.

## Data gate

`walkForwardExperiment` returns one of three statuses:

| Status | When | Meaning |
|---|---|---|
| `BLOCKED` | no dataset | `real_market_data_unavailable` |
| `SYNTHETIC_MECHANICS_ONLY` | synthetic data | `profitabilityEvidence: false` |
| `DEVELOPMENT_EVALUATED` | real data | development window only |

The final OOS needs an owner-approved manifest.

## What is needed to evaluate (owner decisions)

1. A licensed real 5m dataset (historical) with recorded rights. Production `scan_bars` are collected
   under a forward-research entitlement and hold about 15 days, which is not enough history.
2. For perps, a rights-cleared funding history. Otherwise results say `fundingApplied: false`.
3. Approval of each holdout use, per manifest.
