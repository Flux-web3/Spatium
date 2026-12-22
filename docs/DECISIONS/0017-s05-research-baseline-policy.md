# ADR 0017 — S05-v1 immutable research baseline; successors researchable; S05 disabled in production

**Status:** accepted (owner instruction, 13 December 2026) · supersedes the S05 *retirement* restrictions from 12 December 2026 (commits 7db1c35, d344d3e, 23824ac, 5310dad) · **successor part superseded by [ADR 0018](0018-s05-discontinued.md) (22 Dec 2026): S05 discontinued**

## Context

On 12 December 2026 S05 was "retired". The CLI refused every new S05 plan, fixture run, backtest and walk-forward run, and the worker and engine reported a retired strategy. That blocked legitimate research, including research into any S05 successor. The owner changed the decision on 13 December 2026:

- preserve S05-v1 as an immutable research baseline;
- allow S05 successor candidates to be developed and tested independently;
- keep S05 disabled in production, with no production signals and no activation;
- remove the permanent retirement restrictions that block legitimate research;
- keep the validation, safety and production-activation gates.

## Decision

1. **Pinned baseline identity.** `packages/research/src/s05-policy.ts` pins the S05-v1 identity:
   - the 1d and 4h default configuration hashes;
   - the frozen real-data protocol `s05-real-data-v1` (its protocol hash);
   - the hash of its pre-registered experiment matrix.

   `test/research/s05-policy.test.mjs` fails if any of them changes. The frozen fixture artefact (`FROZEN_S05_ARTIFACTS`, replay engine `vie-replay-v1`) also stays pinned.
2. **No in-place edits.** A configuration labelled `s05-v1` must match its pinned hash exactly; otherwise it is refused (`classifyS05Config`). A protocol that differs from the pinned v1 protocol must declare a successor version and its own `protocolId` (`classifyS05Protocol`).
3. **Successor candidates.** A successor uses a version matching `s05-vN[-name]` with N ≥ 2. Successor experiment ids are namespaced (`s05.<version>.…`), so they never collide with the baseline's registered experiments. Experiment *families* stay shared, so trial counts, which form the multiple-testing burden for the deflated Sharpe ratio, accumulate across the baseline and every successor. An ad-hoc walk-forward grid varies parameters, so it needs a successor base (`--config` with a successor version); S05-v1 cannot be re-tuned. Every output carries `s05Role` and an explicit research-only label.
4. **Research commands restored, with these gates kept:**
   - `research:s05`, `research:walk-forward`, `research:s05:plan` and `research:s05:run` work again.
   - Real-data series still need a frozen protocol, a passing coverage report and the history minimums (`s05RealDataGate`).
   - Selection still never sees the out-of-sample window.
   - Results stay labelled simulated and not validated.
5. **Final out-of-sample evaluation refused.** The one-shot final out-of-sample evaluation (`--final-oos`, or any `final_oos` experiment) is refused in this build (`S05_FINAL_OOS_REFUSAL`). It consumes the holdout permanently, and it needs a recorded owner decision, per the standing rule on one-shot OOS consumption.
6. **Disabled in production:**
   - Persisted S05 research writes refuse `VIE_ENVIRONMENT=production`.
   - `forward:run` stays refused.
   - The engine entry point is a no-op that reports "S05 production engine disabled" (`s05-production-disabled.ts`).
   - The product's `SPATIUM_STRATEGY_ENGINE_ENABLED` stays `false` by default.
   - No S05 path writes to `vie.signals`, and none feeds `vie_pub`.
7. **Timeframe policy unchanged.** S05 supports only 1d/4h, and under the trade-timeframe policy neither may carry a trade decision. So every S05 run, baseline or successor, is research only. A successor intended for activation must be re-specified as a 5m–1h strategy through the generic strategy contract, and it must pass the deployment gate like any other strategy.
8. **Other strategies untouched.** This ADR changes no other strategy's approval, lifecycle or activation state.

## Consequences

- Research on S05 and its successors is possible again, offline (plans and fixtures) and against a research database.
- The baseline cannot drift silently: a change to its configuration, protocol or matrix fails a unit test and is refused at run time.
- Production behaviour is unchanged: the engine is a no-op and nothing is published.
- Running a final OOS needs a later, explicit owner decision and a code change that records it.
