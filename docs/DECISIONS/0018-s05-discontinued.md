# ADR 0018: S05 discontinued; successor path closed; S05-v1 kept as historical evidence

**Status:** accepted (owner instruction, 22 December 2026). It supersedes the "successors researchable" part of ADR 0017. The rest of ADR 0017 stands: S05-v1 stays an immutable baseline and S05 stays disabled in production.

## Decision

The owner has discontinued implementation of the S05 strategy.

- **Removed from the release.** Build 25 (`88740ec`) added three implementations, which are now gone:
  - `s05-v2-intraday-donchian`;
  - `s05-v3-volume-confirmed`, with its ablation;
  - `s05-v4-adaptive-regime`.

  This covers their code (`packages/research/src/intraday-strategies.ts`), their `RESEARCH_REGISTRY` entries and the S05-centric `s08ComplementsS05` check in `compareExperiments`. None of them was ever run on real data, persisted or deployed.
- **Successor path closed.** ADR 0017 allowed S05 successor candidates (`s05-vN[-name]`, N ≥ 2). They are now refused:
  - `classifyS05Config` and `classifyS05Protocol` reject them;
  - `s05ResearchStrategyFor` rejects them;
  - the `research:s05` CLI rejects them;
  - an ad-hoc `research:walk-forward --grid` (which tunes S05 parameters) is refused.

  S05 cannot return under a new version number or another name.
- **Preserved as historical evidence:**
  - the pinned S05-v1 identity (config, protocol and matrix hashes in `s05-policy.ts`);
  - the frozen protocol and its pre-registered experiment matrix;
  - the frozen research artefacts (`research/s05/*`, SHA-pinned by `scripts/generate-research-artifacts.mjs`);
  - every stored research record;
  - the `vie.strategy_evaluations` S05 columns.

  S05-v1 can still be replayed unchanged, against a research database only.
- **Production safeguard unchanged.** S05 stays disabled in production:
  - `assertS05ResearchEnvironment` refuses `VIE_ENVIRONMENT=production`;
  - `forward:run` is refused;
  - the final out-of-sample evaluation needs a recorded owner decision;
  - nothing issues or publishes an S05 signal.

## Consequences

- S01-intraday-v1, S08, SR01-v2 and R01 are unaffected. The replay-engine mechanics tests now use a test-only breakout fixture, which is not registered and not S05.
- Reviving S05 in any form needs a new owner decision and a new ADR.
