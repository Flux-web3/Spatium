import type { Candle } from "@vie-mavi/domain";
import type { ResearchStrategyDefinition, StrategyConfigIdentity } from "./strategy.js";
import { validateResearchStrategyConfig } from "./strategy.js";
import { validateReplayDecision, type ReplayDecision, type ReplayPositionContext } from "./replay-decision.js";

/** A strategy evaluation must identify the completed source candle it describes. */
export interface ReplayEvaluationProvenance {
  readonly sourceCandleOpenTimeMs: number;
}

/** Strategy-facing replay adapter. It decides only; it never simulates execution. */
export interface ReplayStrategyRuntime<TConfig extends StrategyConfigIdentity, TEvaluation extends ReplayEvaluationProvenance> {
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly supportedTimeframes: ResearchStrategyDefinition<TConfig, TEvaluation>["supportedTimeframes"];
  readonly validateConfig: (candidate: unknown) => TConfig;
  readonly configHash: (config: TConfig) => string;
  readonly evaluate: (candles: readonly Candle[], config: TConfig) => readonly TEvaluation[];
  readonly decide: (evaluation: TEvaluation, position: ReplayPositionContext | null, config: TConfig) => ReplayDecision;
}

/**
 * Compose an immutable strategy definition with its replay decision policy.
 * Evaluation and decision are kept separate so the engine can persist every
 * candle evaluation before applying lifecycle/execution rules.
 */
export function defineReplayStrategyRuntime<
  TConfig extends StrategyConfigIdentity,
  TEvaluation extends ReplayEvaluationProvenance
>(
  definition: ResearchStrategyDefinition<TConfig, TEvaluation>,
  decide: (evaluation: TEvaluation, position: ReplayPositionContext | null, config: TConfig) => ReplayDecision
): ReplayStrategyRuntime<TConfig, TEvaluation> {
  if (typeof decide !== "function") throw new TypeError("Replay strategy requires a decision function.");
  return Object.freeze({
    strategyId: definition.strategyId,
    strategyVersion: definition.strategyVersion,
    supportedTimeframes: definition.supportedTimeframes,
    validateConfig: (candidate: unknown): TConfig => validateResearchStrategyConfig(definition, candidate),
    configHash: definition.configHash,
    evaluate: (candles: readonly Candle[], config: TConfig): readonly TEvaluation[] => {
      const validated = validateResearchStrategyConfig(definition, config);
      const evaluations = definition.evaluate(candles, validated);
      if (evaluations.length !== candles.length) {
        throw new RangeError("Replay strategies must return exactly one evaluation per source candle.");
      }
      for (let index = 0; index < evaluations.length; index += 1) {
        const evaluation = evaluations[index]!;
        if (!Number.isSafeInteger(evaluation.sourceCandleOpenTimeMs) || evaluation.sourceCandleOpenTimeMs !== candles[index]!.openTimeMs) {
          throw new RangeError("Each replay evaluation must retain the exact source-candle timestamp at its input index.");
        }
      }
      return evaluations;
    },
    decide: (evaluation: TEvaluation, position: ReplayPositionContext | null, config: TConfig): ReplayDecision => {
      const validated = validateResearchStrategyConfig(definition, config);
      if (!Number.isSafeInteger(evaluation.sourceCandleOpenTimeMs) || evaluation.sourceCandleOpenTimeMs < 0) {
        throw new RangeError("Replay decision requires valid source-candle provenance.");
      }
      if (position !== null && (!Number.isSafeInteger(position.holdingCandles) || position.holdingCandles < 0 || !Number.isSafeInteger(position.partialLevelsTaken) || position.partialLevelsTaken < 0)) {
        throw new RangeError("Replay position counters must be non-negative safe integers.");
      }
      return validateReplayDecision(decide(evaluation, position, validated));
    }
  });
}
