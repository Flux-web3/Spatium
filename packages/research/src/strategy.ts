import {
  isCandleTimeframe,
  isTradeTimeframe,
  ACTIVE_TRADE_TIMEFRAME_POLICY,
  TRADE_TIMEFRAMES,
  type Candle,
  type CandleTimeframe,
  type TradeTimeframe
} from "@vie-mavi/domain";
import {
  validateMultiTimeframeTradePlan,
  type MultiTimeframeTradePlan,
  type ValidatedMultiTimeframeDecisionInput
} from "./multi-timeframe.js";

export interface StrategyConfigIdentity {
  readonly strategyId: string;
  readonly version: string;
}

/**
 * Immutable, version-specific metadata persisted alongside a strategy version.
 * Parameter values belong in the config hash/run manifest, not in this record.
 */
export interface ResearchStrategyRegistration {
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly description: string;
  readonly ruleSpecification: Readonly<Record<string, unknown>>;
  readonly parameterSpecification: Readonly<Record<string, unknown>>;
}

/**
 * Strategy-neutral contract for deterministic feature evaluation.
 *
 * This is deliberately narrower than a replay engine: fill/lifecycle/portfolio
 * simulation stays in the existing replay layer until each new strategy has
 * its own deterministic decisions and a shared replay contract is introduced.
 */
export interface ResearchStrategyDefinition<
  TConfig extends StrategyConfigIdentity,
  TEvaluation
> {
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly description: string;
  readonly supportedTimeframes: readonly CandleTimeframe[];
  /**
   * Explicitly approved trade-analysis timeframes for this strategy version.
   * Omitted means legacy/read-only/research-only; it cannot pass the trade gate.
   */
  readonly tradeTimeframes?: readonly TradeTimeframe[];
  /** Required for every trade-capable strategy version; primary defaults to 15m. */
  readonly multiTimeframePlan?: MultiTimeframeTradePlan;
  readonly validateConfig: (candidate: unknown) => TConfig;
  readonly configHash: (config: TConfig) => string;
  readonly timeframe: (config: TConfig) => CandleTimeframe;
  readonly evaluate: (candles: readonly Candle[], config: TConfig) => readonly TEvaluation[];
  /** Required when a strategy declares context intervals; receives only validated as-of inputs. */
  readonly evaluateWithContext?: (input: ValidatedMultiTimeframeDecisionInput, config: TConfig) => TEvaluation;
  readonly registration: (config: TConfig) => ResearchStrategyRegistration;
}

type AnyResearchStrategy = ResearchStrategyDefinition<any, any>;

export interface ResearchStrategySummary {
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly description: string;
  readonly supportedTimeframes: readonly CandleTimeframe[];
}

const STRATEGY_ID_PATTERN = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/u;
const STRATEGY_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertDefinition(definition: AnyResearchStrategy): void {
  if (!STRATEGY_ID_PATTERN.test(definition.strategyId)) {
    throw new TypeError("Research strategy ID must be a stable uppercase identifier.");
  }
  if (!STRATEGY_VERSION_PATTERN.test(definition.strategyVersion)) {
    throw new TypeError("Research strategy version must be a non-empty, version-safe identifier.");
  }
  if (definition.description.trim() === "") {
    throw new TypeError("Research strategy description is required.");
  }
  if (definition.supportedTimeframes.length === 0) {
    throw new RangeError("A research strategy must declare at least one supported timeframe.");
  }
  const seen = new Set<CandleTimeframe>();
  for (const timeframe of definition.supportedTimeframes) {
    if (!isCandleTimeframe(timeframe)) {
      throw new TypeError("Research strategy declares an unsupported candle timeframe.");
    }
    if (seen.has(timeframe)) {
      throw new RangeError("Research strategy timeframes must be unique.");
    }
    seen.add(timeframe);
  }
  if (definition.tradeTimeframes !== undefined) {
    const tradeSeen = new Set<TradeTimeframe>();
    for (const timeframe of definition.tradeTimeframes) {
      if (!isTradeTimeframe(timeframe)) {
        throw new RangeError("Trade-enabled strategy timeframes must be within the SPATIUM 5m–1h allowlist.");
      }
      if (!definition.supportedTimeframes.includes(timeframe)) {
        throw new RangeError("Every trade timeframe must also be declared as supported by the strategy.");
      }
      if (tradeSeen.has(timeframe)) throw new RangeError("Trade timeframes must be unique.");
      tradeSeen.add(timeframe);
    }
  }
  if (definition.tradeTimeframes !== undefined) {
    if (definition.multiTimeframePlan === undefined) {
      throw new RangeError("Trade-capable strategy versions must declare an explicit multi-timeframe plan.");
    }
    validateMultiTimeframeTradePlan(definition.multiTimeframePlan, definition.tradeTimeframes);
    if (definition.multiTimeframePlan.contextTimeframes.length > 0 && typeof definition.evaluateWithContext !== "function") {
      throw new RangeError("A strategy declaring context timeframes must implement evaluateWithContext.");
    }
  }
  if (
    typeof definition.validateConfig !== "function" ||
    typeof definition.configHash !== "function" ||
    typeof definition.timeframe !== "function" ||
    typeof definition.evaluate !== "function" ||
    typeof definition.registration !== "function"
  ) {
    throw new TypeError("Research strategy is missing a required contract function.");
  }
}

/** Create and freeze a validated strategy definition. */
export function defineResearchStrategy<
  TConfig extends StrategyConfigIdentity,
  TEvaluation
>(
  definition: ResearchStrategyDefinition<TConfig, TEvaluation>
): ResearchStrategyDefinition<TConfig, TEvaluation> {
  assertDefinition(definition);
  return Object.freeze({
    ...definition,
    supportedTimeframes: Object.freeze([...definition.supportedTimeframes]),
    ...(definition.tradeTimeframes === undefined
      ? {}
      : { tradeTimeframes: Object.freeze([...definition.tradeTimeframes]) }),
    ...(definition.multiTimeframePlan === undefined
      ? {}
      : { multiTimeframePlan: validateMultiTimeframeTradePlan(definition.multiTimeframePlan, definition.tradeTimeframes ?? []) })
  });
}

/**
 * Validate a candidate config against both the strategy implementation and
 * its declared identity. Config identity and its canonical hash are separate:
 * the identity selects code; the hash identifies exact parameters.
 */
export function validateResearchStrategyConfig<
  TConfig extends StrategyConfigIdentity,
  TEvaluation
>(
  definition: ResearchStrategyDefinition<TConfig, TEvaluation>,
  candidate: unknown
): TConfig {
  assertDefinition(definition);
  const config = definition.validateConfig(candidate);
  if (!isRecord(config)) throw new TypeError("Research strategy config must be an object.");
  if (config.strategyId !== definition.strategyId) {
    throw new TypeError(
      "Strategy config ID " + String(config.strategyId) + " does not match definition " + definition.strategyId + "."
    );
  }
  if (config.version !== definition.strategyVersion) {
    throw new TypeError(
      "Strategy config version " + String(config.version) + " does not match definition " + definition.strategyVersion + "."
    );
  }
  const timeframe = definition.timeframe(config);
  if (!isCandleTimeframe(timeframe) || !definition.supportedTimeframes.includes(timeframe)) {
    throw new RangeError("Strategy config timeframe is not supported by its registered definition.");
  }
  const hash = definition.configHash(config);
  if (!SHA256_PATTERN.test(hash)) {
    throw new TypeError("Research strategy configHash must return a lowercase SHA-256 hex digest.");
  }
  const registration = definition.registration(config);
  validateResearchStrategyRegistration(definition, registration);
  return config;
}


/**
 * Strict boundary for any new trade replay, trade signal or execution decision.
 * Generic validation intentionally remains able to read legacy S05 records.
 */
export function validateResearchStrategyTradingConfig<
  TConfig extends StrategyConfigIdentity,
  TEvaluation
>(
  definition: ResearchStrategyDefinition<TConfig, TEvaluation>,
  candidate: unknown
): TConfig {
  const config = validateResearchStrategyConfig(definition, candidate);
  const timeframe = definition.timeframe(config);
  if (!isTradeTimeframe(timeframe)) {
    throw new RangeError("Trade analysis is restricted to " + TRADE_TIMEFRAMES.join(", ") + " (" + ACTIVE_TRADE_TIMEFRAME_POLICY.version + ").");
  }
  if (definition.tradeTimeframes === undefined || !definition.tradeTimeframes.includes(timeframe)) {
    throw new RangeError("This strategy version has not explicitly declared the selected timeframe as trade-eligible.");
  }
  if (definition.multiTimeframePlan === undefined) {
    throw new RangeError("Trade strategy is missing its multi-timeframe decision/execution plan.");
  }
  if (timeframe !== definition.multiTimeframePlan.primaryDecisionTimeframe) {
    throw new RangeError("Strategy config timeframe must equal the declared primary decision timeframe.");
  }
  return config;
}

export function validateResearchStrategyRegistration<
  TConfig extends StrategyConfigIdentity,
  TEvaluation
>(
  definition: ResearchStrategyDefinition<TConfig, TEvaluation>,
  registration: ResearchStrategyRegistration
): ResearchStrategyRegistration {
  if (
    registration.strategyId !== definition.strategyId ||
    registration.strategyVersion !== definition.strategyVersion
  ) {
    throw new TypeError("Persisted strategy registration identity does not match its definition.");
  }
  if (registration.description.trim() === "") {
    throw new TypeError("Persisted strategy registration requires a description.");
  }
  if (!isRecord(registration.ruleSpecification) || !isRecord(registration.parameterSpecification)) {
    throw new TypeError("Strategy rule and parameter specifications must be JSON objects.");
  }
  return registration;
}

/** In-memory, exact-version registry. It never silently replaces a definition. */
export class ResearchStrategyRegistry {
  private readonly definitions = new Map<string, AnyResearchStrategy>();

  public register<TConfig extends StrategyConfigIdentity, TEvaluation>(
    definition: ResearchStrategyDefinition<TConfig, TEvaluation>
  ): this {
    assertDefinition(definition);
    const key = this.key(definition.strategyId, definition.strategyVersion);
    if (this.definitions.has(key)) {
      throw new Error("Research strategy version is already registered: " + definition.strategyId + "@" + definition.strategyVersion);
    }
    this.definitions.set(key, definition);
    return this;
  }

  public get<TConfig extends StrategyConfigIdentity, TEvaluation>(
    strategyId: string,
    strategyVersion: string
  ): ResearchStrategyDefinition<TConfig, TEvaluation> | undefined {
    return this.definitions.get(this.key(strategyId, strategyVersion)) as ResearchStrategyDefinition<TConfig, TEvaluation> | undefined;
  }

  public list(): readonly ResearchStrategySummary[] {
    return [...this.definitions.values()]
      .map(definition => ({
        strategyId: definition.strategyId,
        strategyVersion: definition.strategyVersion,
        description: definition.description,
        supportedTimeframes: definition.supportedTimeframes
      }))
      .sort((a, b) => a.strategyId.localeCompare(b.strategyId) || a.strategyVersion.localeCompare(b.strategyVersion));
  }

  private key(strategyId: string, strategyVersion: string): string {
    return strategyId + "@" + strategyVersion;
  }
}

export function createResearchStrategyRegistry(
  definitions: readonly AnyResearchStrategy[] = []
): ResearchStrategyRegistry {
  const registry = new ResearchStrategyRegistry();
  for (const definition of definitions) registry.register(definition);
  return registry;
}
