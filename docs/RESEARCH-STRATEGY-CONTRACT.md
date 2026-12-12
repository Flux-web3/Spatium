# Research Strategy Contract

**Status:** Implemented as a backward-compatible foundation; not a generic replay engine.  
**Branch:** `feat/research-strategy-contract`  
**Scope:** Research strategy identity, configuration validation, deterministic feature evaluation, version registration and an adapter for the existing S05 implementation.

## Why this layer exists

SPATIUM's first replay service was written specifically for VIE-S05. Its config, evaluator, decision type and evaluation rows are S05-specific. Deleting S05 before a replacement replay path exists would remove the only wired strategy replay path.

The first safe step is to separate stable strategy identity and evaluation from the existing S05 implementation without changing its rule logic, output, configuration hash, signal IDs or persisted historical records.

## Contract delivered

`packages/research/src/strategy.ts` defines:

- `ResearchStrategyDefinition<TConfig, TEvaluation>`: stable strategy ID/version, description, supported timeframes, config validation, canonical config hash, timeframe resolution, deterministic candle evaluation and persistence registration metadata.
- `defineResearchStrategy(...)`: validates and freezes a strategy definition.
- `validateResearchStrategyConfig(...)`: validates the strategy config, checks the config's strategy ID and version against the selected definition, verifies its timeframe is supported, requires a lowercase SHA-256 config hash, and validates its persistence registration document.
- `ResearchStrategyRegistry`: stores exact strategy versions, refuses duplicate ID/version registration, and resolves a requested version without silently replacing another version.

A strategy ID selects the strategy family; its version selects the immutable rule implementation; the configuration hash identifies the exact parameter configuration. These identities are not interchangeable.

The contract deliberately does **not** claim that replay is generic yet. The existing fill model, lifecycle reducer, evaluation persistence schema, simulation ledger and walk-forward runner still contain S05-specific types and semantics. They remain unchanged until S01 and S08 have deterministic decision contracts that can be represented without lossy casts or pretending unrelated fields are equivalent.

## S05 compatibility adapter

`packages/research/src/s05-strategy.ts` exposes the legacy S05 evaluator through the new contract.

Compatibility requirements:

- Strategy identity remains `VIE-S05@s05-v1`.
- Supported timeframes remain 1D primary and 4H research-only.
- The existing `evaluateS05`, `validateS05Config` and `s05ConfigHash` remain the canonical implementation functions.
- The existing configuration hash format and output are unchanged.
- The S05 rule and parameter registration specifications are unchanged.
- The legacy S05 replay implementation remains in place. No S05 strategy logic, thresholds, entries, exits, stop rules or signal identity are changed.

The adapter and registry tests compare the legacy hash and evaluator against the contract path, reject mismatched config IDs/versions/timeframes, and verify that registry entries are version-specific.

## Persistence integration

`ensureResearchStrategyVersion(...)` is the generic persistence entry point. It writes the strategy definition and exact version specification through the existing `SignalLifecycleRepository.ensureStrategyVersion` method.

`ensureS05StrategyVersion(...)` remains as a backward-compatible wrapper. It validates S05 through the new descriptor and delegates to the generic persistence helper. Existing callers do not have to change immediately.

The existing database identity remains strategy ID + strategy version. Parameter configurations remain identified by their SHA-256 config hash in research runs/manifests. No migration is needed for this first step.

## Worker integration

The forward-shadow S05 runner validates its config through the descriptor. Historical backtest and walk-forward request entry points also validate each incoming S05 config through the descriptor before calling the current replay functions.

This enforces that a request cannot claim an unsupported S05 version while being evaluated by the S05-v1 rules.

## Tests added

- `test/research/strategy-contract.test.mjs`
  - S05 hash/evaluation parity.
  - S05 registration metadata parity.
  - Rejection of config ID, version and timeframe mismatches.
  - Exact-version registry lookup and duplicate rejection.
  - Strategy definition metadata validation.
  - Point-in-time/single-series evaluation parity through the contract.
- `test/persistence/research-strategy-registration.test.mjs`
  - Generic registration delegates the exact metadata to persistence.
  - The legacy S05 helper delegates through the new contract.
  - Empty strategy identity is rejected before persistence.

The package build and the targeted/unit/integration checks must pass before this branch is merged. If the repository's GitHub Actions quota or provider limits block CI, report those checks as not run or blocked; do not infer success from a local/static review.

## Explicit non-goals in this build

- No S01 or S08 strategy implementation yet.
- No generic replay/fill/portfolio engine yet.
- No new database schema or migration.
- No source entitlement changes, provider calls or historical archive imports.
- No strategy activation, signal publication or change to live forward-shadow behaviour.
- No deletion of S05 code, configs, tests, historical strategy definitions, evaluation rows, signals or research manifests.

## Required next build

1. Define a strategy-neutral decision/evaluation record that can represent both trend-breakout and hourly-reversal decisions without S05-only fields.
2. Introduce a generic replay contract around the existing signal lifecycle and trade ledger. Keep fill timing, data-gap handling, costs, funding completeness and deterministic IDs as explicit mandatory fields.
3. Migrate S05 behind that interface and prove parity against its frozen outputs. This is the key retirement safety test.
4. Implement S01 and S08 as separate definitions and versions; do not plug either into the S05 evaluator or map their values into S05's `longCount`, `componentCount` or `score` columns.
5. Generalise evaluation persistence with append-only/versioned schema changes only after the common record has been reviewed.
6. Run unit, PostgreSQL integration, migration up/down, replay parity and independent calculation tests.
7. Only after S01/S08 use the generic path and S05 historical evidence remains reproducible should a later PR remove S05 runtime code. Preserve old manifests and lifecycle records permanently.

## Acceptance criteria for this foundation

- [ ] Research package builds and type-checks.
- [ ] Persistence and worker packages build and type-check.
- [ ] New strategy contract tests pass.
- [ ] Existing S05 replay, S05 experiment/protocol and worker tests remain unchanged and pass.
- [ ] Existing stored S05 config hashes and protocol hashes remain unchanged.
- [ ] Existing forward-shadow S05 behaviour, rights gates and costs are unchanged.
- [ ] A new strategy version can be registered without overwriting another version.
- [ ] A strategy config with a mismatched ID/version/timeframe is rejected before evaluation or persistence.

**Interpretation:** this build establishes the shared identity/validation/evaluation boundary. It is a prerequisite for generic replay, not the completed replacement for S05.


## Second implementation build — strategy-neutral evaluation evidence

**Status:** Added to the existing draft PR; not merged or deployed.

Delivered:
- `packages/research/src/evaluation.ts` defines a strategy-neutral evaluation envelope with explicit source-candle time, status, decision code, native decision detail, payload schema version and JSON-object payload.
- The validator rejects unsupported statuses/decisions, unsafe timestamps, version strings outside the database contract, non-object payloads and JSON values that would be silently lost or changed (undefined, BigInt, non-finite numbers, negative zero, functions, dates/class instances, sparse arrays, getters and circular references).
- `insertStrategyEvaluationRecords(...)` validates the whole batch before writing, requires every `enter` to resolve to a persisted UUID for the same source candle, rejects duplicate candle timestamps, writes in batches of 400 and uses explicit JSONB casts.
- New strategy records keep legacy S05-specific columns empty/NULL. The original `insertEvaluations(...)` path remains unchanged.

Migration 039 adds the versioned payload columns with a legacy marker/default for existing rows. It does not update historical records or weaken the append-only trigger. The PostgreSQL migration smoke script now exercises the 039 up/down/reapply path.

**Important boundary:** this is a strategy-neutral evaluation and persistence layer, not yet a generic chronological replay engine. The current signal lifecycle remains long-only, the worker/backtest command still invokes S05 replay, and no S01/S08 strategy or runtime activation is included. S05 remains intact.

**Validation:** source-level tests have been added for schema validation, JSON safety, required signal linkage, duplicate timestamp rejection and batch sizing. The real monorepo/package/PostgreSQL suites still need to run in CI or a local Node 26 + PostgreSQL 17 environment. Do not interpret the new tests or migration smoke fixtures as passed until execution evidence is available.


## Remaining implementation sequence after the evaluation-persistence build

1. Define a typed replay-decision contract for the currently supported long-only lifecycle. Keep decision intent separate from the strategy-native feature payload. Explicitly specify entry reference price, initial stop, hold/stop adjustment, exit, partial exit, decision reason, and source-candle provenance.
2. Extract a strategy-neutral chronological replay runner. It must enforce next-bar fill timing, deterministic signal identity, fees/slippage, gap handling, incomplete-data behaviour, stop/partial-exit accounting, and immutable input/config manifests. No strategy may omit required costs or execution assumptions.
3. Port S05 behind the new decision/replay interface without changing its strategy rules. Freeze representative replay fixtures and demonstrate exact decision, signal-lifecycle and accounting parity against the existing S05 runner before changing any production caller.
4. Implement S01 and S08 as independent strategy versions. Start with the approved Spot / long-only pilot scope, separate instrument/venue series, strict point-in-time feature construction and no-lookahead tests. Do not implement short-side assumptions against the existing long-only lifecycle.
5. Add walk-forward and holdout evaluation on the generic runner, including multiple-testing controls, parameter stability, turnover/cost sensitivity, data-quality exclusions and per-market/per-period breakdowns. A candidate is not promoted by in-sample performance alone.
6. Keep source entitlement checks mandatory for every imported or remotely fetched candle set. Research code and a successful backtest do not imply the right to store, retain, display or commercially use that data.
7. Only after S01/S08 use the generic path and S05 historic runs are reproducible from frozen manifests may a separate retirement change remove S05 runtime code. Preserve historical S05 records and manifests.


## Generic replay decision contract — build 3

The first replay-engine increment introduces a strategy-neutral decision-intent boundary without moving execution logic yet.

- `ReplayDecision` represents not-ready, blocked, no-entry, enter, hold, partial-exit and exit decisions.
- Entry decisions declare long direction, source-close reference price, initial stop and reason. The validator rejects non-long direction and a stop not strictly below the reference price.
- Partial exits are expressed as a fraction of original quantity and must leave a positive remainder.
- `ReplayPositionContext` contains only current stop, holding-candle count and number of partial levels already taken; strategies must not receive future candles.
- `adaptS05Decision` maps all existing S05 decision variants into the shared contract. S05 policy and evaluation code are unchanged.

This increment does not execute fills, create signals, adjust lifecycle events or calculate P&L. The existing S05 replay remains authoritative until the generic chronological engine is extracted and frozen parity is demonstrated. S01/S08 are not wired to replay.


## Strategy runtime boundary — build 4

Added `ReplayStrategyRuntime<TConfig, TEvaluation>` as the strategy-facing seam for the generic chronological runner. It composes an immutable versioned strategy definition with a deterministic decision callback. Evaluations must carry strictly increasing source-candle timestamps; decisions receive only the current evaluation, validated config and a constrained position context. Every returned decision is passed through the shared long-only decision validator. This layer does not execute fills, lifecycle events, stops or ledger accounting.

`s05ReplayStrategy` now adapts the existing S05 evaluator and `decideS05` policy to this runtime seam. It does not replace `runS05Replay`; the legacy runner remains authoritative until a subsequent engine extraction is implemented and frozen-fixture parity is demonstrated.

Focused tests were added for strategy identity/config validation, decision provenance and monotonic evaluation timestamps. These tests are authored but remain unexecuted against the full monorepo while Actions quota is exhausted and no compatible local workspace is available.
