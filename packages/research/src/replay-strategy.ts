import { CANDLE_RESAMPLER_VERSION, TIMEFRAME_MS, sameSeries, validateCandle, type Candle } from "@vie-mavi/domain";
import type { ResearchStrategyDefinition, StrategyConfigIdentity } from "./strategy.js";
import {
  validateResearchStrategyConfig,
  validateResearchStrategyTradingConfig
} from "./strategy.js";
import { validateReplayDecision, type ReplayDecision, type ReplayPositionContext } from "./replay-decision.js";
import {
  validateMultiTimeframeDecisionInput,
  type MultiTimeframeContextEvaluationRequest
} from "./multi-timeframe.js";

/** A strategy evaluation must identify the completed source candle it describes. */
export interface ReplayEvaluationProvenance {
  readonly sourceCandleOpenTimeMs: number;
}

export type ReplayStrategyRuntimeMode = "trade" | "legacy_research";

export interface ReplayStrategyRuntimeOptions {
  /** Defaults to trade mode. Legacy mode is reserved for immutable historical replay only. */
  readonly mode?: ReplayStrategyRuntimeMode;
}

/** Strategy-facing replay adapter. It decides only; it never simulates execution. */
export interface ReplayStrategyRuntime<TConfig extends StrategyConfigIdentity, TEvaluation extends ReplayEvaluationProvenance> {
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly supportedTimeframes: ResearchStrategyDefinition<TConfig, TEvaluation>["supportedTimeframes"];
  readonly tradeTimeframes: ResearchStrategyDefinition<TConfig, TEvaluation>["tradeTimeframes"];
  readonly mode: ReplayStrategyRuntimeMode;
  readonly validateConfig: (candidate: unknown) => TConfig;
  readonly configHash: (config: TConfig) => string;
  readonly evaluate: (candles: readonly Candle[], config: TConfig) => readonly TEvaluation[];
  readonly evaluateWithContext: (input: MultiTimeframeContextEvaluationRequest, config: TConfig) => TEvaluation;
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
  decide: (evaluation: TEvaluation, position: ReplayPositionContext | null, config: TConfig) => ReplayDecision,
  options: ReplayStrategyRuntimeOptions = {}
): ReplayStrategyRuntime<TConfig, TEvaluation> {
  if (typeof decide !== "function") throw new TypeError("Replay strategy requires a decision function.");
  const mode = options.mode ?? "trade";
  if (mode !== "trade" && mode !== "legacy_research") {
    throw new RangeError("Replay strategy mode must be trade or legacy_research.");
  }
  const validateConfig = (candidate: unknown): TConfig => mode === "legacy_research"
    ? validateResearchStrategyConfig(definition, candidate)
    : validateResearchStrategyTradingConfig(definition, candidate);
  return Object.freeze({
    strategyId: definition.strategyId,
    strategyVersion: definition.strategyVersion,
    supportedTimeframes: definition.supportedTimeframes,
    tradeTimeframes: definition.tradeTimeframes,
    mode,
    validateConfig,
    configHash: definition.configHash,
    evaluate: (candles: readonly Candle[], config: TConfig): readonly TEvaluation[] => {
      const validated = validateConfig(config);
      if (mode === "trade" && (definition.multiTimeframePlan?.contextTimeframes.length ?? 0) > 0) {
        throw new RangeError("This strategy declares context intervals and must use evaluateWithContext; context-free evaluation is prohibited.");
      }
      const selectedTimeframe = definition.timeframe(validated);
      if (candles.length > 0) {
        const firstSeries = candles[0]!.series;
        if (firstSeries.timeframe !== selectedTimeframe) {
          throw new RangeError("Replay input timeframe must match the strategy's selected trade timeframe.");
        }
        for (let index = 0; index < candles.length; index += 1) {
          validateCandle(candles[index]!);
          if (index === 0) continue;
          if (!sameSeries(firstSeries, candles[index]!.series)) {
            throw new RangeError("Replay input must contain exactly one venue/product/symbol/timeframe series.");
          }
          if (candles[index]!.openTimeMs <= candles[index - 1]!.openTimeMs) {
            throw new RangeError("Replay input candles must be strictly chronological and unique.");
          }
          if (mode === "trade" && candles[index]!.openTimeMs !== candles[index - 1]!.openTimeMs + TIMEFRAME_MS[selectedTimeframe]) {
            throw new RangeError("Trade replay input contains a missing candle; split into complete contiguous segments before evaluation.");
          }
        }
        if (mode === "trade" && selectedTimeframe === "5m" &&
            candles.some(candle => candle.source.startsWith("derived:"))) {
          throw new RangeError("5m trade replay inputs must retain raw canonical source lineage.");
        }
        if (mode === "trade" && selectedTimeframe !== "5m") {
          const requiredSource = "derived:" + CANDLE_RESAMPLER_VERSION;
          if (candles.some(candle => candle.source !== requiredSource)) {
            throw new RangeError("Trade replay candles above 5m must be derived from complete 5m source candles.");
          }
        }
      }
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
    evaluateWithContext: (input: MultiTimeframeContextEvaluationRequest, config: TConfig): TEvaluation => {
      if (mode !== "trade") throw new RangeError("Context-aware evaluation is unavailable in legacy research mode.");
      const validatedConfig = validateConfig(config);
      if (definition.multiTimeframePlan === undefined || definition.tradeTimeframes === undefined) {
        throw new RangeError("Context-aware evaluation requires a registered multi-timeframe trade plan.");
      }
      if (definition.evaluateWithContext === undefined) {
        throw new RangeError("This strategy version has no context-aware evaluator.");
      }
      const validatedInput = validateMultiTimeframeDecisionInput({
        ...input,
        plan: definition.multiTimeframePlan,
        declaredTradeTimeframes: definition.tradeTimeframes
      });
      const evaluation = definition.evaluateWithContext(validatedInput, validatedConfig);
      if (!Number.isSafeInteger(evaluation.sourceCandleOpenTimeMs) ||
          evaluation.sourceCandleOpenTimeMs !== validatedInput.decisionCandle.openTimeMs) {
        throw new RangeError("Context evaluation must retain the exact primary decision-candle timestamp.");
      }
      return evaluation;
    },
    decide: (evaluation: TEvaluation, position: ReplayPositionContext | null, config: TConfig): ReplayDecision => {
      const validated = validateConfig(config);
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
