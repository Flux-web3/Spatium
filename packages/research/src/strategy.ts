import {
  isCandleTimeframe,
  type Candle,
  type CandleTimeframe
} from "@vie-mavi/domain";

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
  readonly validateConfig: (candidate: unknown) => TConfig;
  readonly configHash: (config: TConfig) => string;
  readonly timeframe: (config: TConfig) => CandleTimeframe;
  readonly evaluate: (candles: readonly Candle[], config: TConfig) => readonly TEvaluation[];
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
    supportedTimeframes: Object.freeze([...definition.supportedTimeframes])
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
