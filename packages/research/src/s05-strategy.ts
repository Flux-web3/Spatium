import type { Candle } from "@vie-mavi/domain";
import {
  S05_RESEARCH_LOOKBACKS,
  S05_STRATEGY_ID,
  evaluateS05,
  s05ConfigHash,
  validateS05Config,
  type S05Config,
  type S05Evaluation
} from "./s05.js";
import { defineResearchStrategy, type ResearchStrategyRegistration, validateResearchStrategyConfig } from "./strategy.js";

/**
 * Adapter for the legacy S05 implementation.
 *
 * The underlying evaluator, config hash, replay and stored identities remain
 * unchanged. This descriptor makes S05 consumable through the shared
 * strategy-definition contract while new strategies are added.
 */
export const s05ResearchStrategy = defineResearchStrategy<S05Config, S05Evaluation>({
  strategyId: S05_STRATEGY_ID,
  strategyVersion: "s05-v1",
  description: "VIE-S05 multi-lookback Donchian / time-series momentum ensemble (research only; not approved).",
  supportedTimeframes: ["1d", "4h"],
  validateConfig(candidate: unknown): S05Config {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new TypeError("S05 config must be an object.");
    }
    return validateS05Config(candidate as S05Config);
  },
  configHash: s05ConfigHash,
  timeframe: config => config.timeframe,
  evaluate: (candles: readonly Candle[], config: S05Config) => evaluateS05(candles, config),
  registration(config: S05Config): ResearchStrategyRegistration {
    const validated = validateResearchStrategyConfigWithoutRegistration(config);
    return {
      strategyId: S05_STRATEGY_ID,
      strategyVersion: "s05-v1",
      description: "VIE-S05 daily multi-lookback trend ensemble (research only; not approved)",
      ruleSpecification: s05RuleSpecification(),
      parameterSpecification: s05ParameterSpecification()
    };
  }
});

export function s05RuleSpecification(): Record<string, unknown> {
  return {
    description: "Multi-lookback Donchian/time-series-momentum ensemble, long-only, research candidate. See docs/RESEARCH-ENGINE.md.",
    components: "per-lookback channel over prior completed candles; breakout entry; trailing midline/lower-channel exit",
    score: "fraction of components long (agreement, not probability)",
    signal: "enter at next candle open when score >= entry threshold; rule exit when score <= exit threshold or max holding",
    stop: "lowest low/close over stop lookback; trails upward only"
  };
}

export function s05ParameterSpecification(): Record<string, unknown> {
  return {
    parameterised: true,
    identifiedBy: "config_hash",
    researchLookbackFamily: [...S05_RESEARCH_LOOKBACKS]
  };
}

function validateResearchStrategyConfigWithoutRegistration(config: S05Config): S05Config {
  // Avoid recursively calling registration() while still enforcing the same
  // identity, timeframe and hash invariants as the public contract.
  validateS05Config(config);
  if (config.strategyId !== S05_STRATEGY_ID || config.version !== "s05-v1") {
    throw new TypeError("S05 config identity does not match the registered S05 definition.");
  }
  if (!s05ResearchStrategy.supportedTimeframes.includes(config.timeframe)) {
    throw new RangeError("S05 config timeframe is not supported by its registered definition.");
  }
  if (!/^[a-f0-9]{64}$/u.test(s05ConfigHash(config))) {
    throw new TypeError("S05 config hash is invalid.");
  }
  return config;
}
