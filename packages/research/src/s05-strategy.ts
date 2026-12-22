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
import { defineResearchStrategy, type ResearchStrategyRegistration } from "./strategy.js";

/**
 * Adapter for the legacy S05 implementation.
 *
 * The underlying evaluator, config hash, replay and stored identities remain
 * unchanged. This descriptor makes S05 consumable through the shared
 * strategy-definition contract while new strategies are added.
 */
export const s05ResearchStrategy = defineS05Strategy(
  "s05-v1",
  "VIE-S05 multi-lookback Donchian / time-series momentum ensemble (research only; not approved).",
  "VIE-S05 daily multi-lookback trend ensemble (research only; not approved)"
);

function defineS05Strategy(strategyVersion: string, description: string, registrationDescription: string) {
  const definition = defineResearchStrategy<S05Config, S05Evaluation>({
    strategyId: S05_STRATEGY_ID,
    strategyVersion,
    description,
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
      validateResearchStrategyConfigWithoutRegistration(config, strategyVersion);
      return {
        strategyId: S05_STRATEGY_ID,
        strategyVersion,
        description: registrationDescription,
        ruleSpecification: s05RuleSpecification(),
        parameterSpecification: s05ParameterSpecification()
      };
    }
  });
  return definition;
}

/** Version names of the former S05 successor path (ADR 0017). Refused since S05 was discontinued (ADR 0018). */
export const S05_SUCCESSOR_STRATEGY_VERSION = /^s05-v(?:[2-9]|[1-9][0-9]+)(?:-[a-z0-9][a-z0-9.-]{0,47})?$/u;

/**
 * The research definition for an S05 config. Only the S05-v1 baseline exists: S05 is discontinued (owner
 * decision, 22 Dec 2026; ADR 0018), so no successor definition is created.
 */
export function s05ResearchStrategyFor(config: Pick<S05Config, "version">): typeof s05ResearchStrategy {
  if (config.version === "s05-v1") return s05ResearchStrategy;
  throw new TypeError("S05 config version " + String(config.version) + " refused: S05 is discontinued (ADR 0018); only the S05-v1 baseline can be replayed.");
}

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

function validateResearchStrategyConfigWithoutRegistration(config: S05Config, strategyVersion: string): S05Config {
  // Avoid recursively calling registration() while still enforcing the same
  // identity, timeframe and hash invariants as the public contract.
  validateS05Config(config);
  if (config.strategyId !== S05_STRATEGY_ID || config.version !== strategyVersion) {
    throw new TypeError("S05 config identity does not match the registered S05 definition.");
  }
  if (config.timeframe !== "1d" && config.timeframe !== "4h") {
    throw new RangeError("S05 config timeframe is not supported by its registered definition.");
  }
  if (!/^[a-f0-9]{64}$/u.test(s05ConfigHash(config))) {
    throw new TypeError("S05 config hash is invalid.");
  }
  return config;
}
