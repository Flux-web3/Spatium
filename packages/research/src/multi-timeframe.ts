import {
  assertTradeTimeframe,
  EXECUTION_TIMEFRAME,
  PRIMARY_DECISION_TIMEFRAME,
  TRADE_BASE_TIMEFRAME,
  isTradeTimeframe,
  TIMEFRAME_MS,
  validateCandle,
  type Candle,
  type TradeTimeframe
} from "@vie-mavi/domain";
import { CANDLE_RESAMPLER_VERSION } from "@vie-mavi/domain";

export interface MultiTimeframeTradePlan {
  readonly primaryDecisionTimeframe: TradeTimeframe;
  readonly contextTimeframes: readonly TradeTimeframe[];
  readonly executionTimeframe: typeof EXECUTION_TIMEFRAME;
}

export const DEFAULT_MULTI_TIMEFRAME_TRADE_PLAN: MultiTimeframeTradePlan = Object.freeze({
  primaryDecisionTimeframe: PRIMARY_DECISION_TIMEFRAME,
  contextTimeframes: Object.freeze([]),
  executionTimeframe: EXECUTION_TIMEFRAME
});

export interface MultiTimeframeDecisionInput {
  readonly plan: MultiTimeframeTradePlan;
  readonly declaredTradeTimeframes: readonly TradeTimeframe[];
  readonly decisionCandle: Candle;
  readonly contextCandles: Readonly<Partial<Record<TradeTimeframe, readonly Candle[]>>>;
}

export type MultiTimeframeContextEvaluationRequest = Pick<MultiTimeframeDecisionInput, "decisionCandle" | "contextCandles">;

export interface ValidatedMultiTimeframeDecisionInput {
  readonly plan: MultiTimeframeTradePlan;
  readonly decisionCandle: Candle;
  readonly contextCandles: Readonly<Partial<Record<TradeTimeframe, readonly Candle[]>>>;
  readonly decisionTimeMs: number;
}

function assertFiveMinuteLineage(candle: Candle): void {
  if (candle.series.timeframe === TRADE_BASE_TIMEFRAME) {
    if (candle.source.startsWith("derived:")) {
      throw new RangeError("5m canonical trade candles must retain raw source lineage.");
    }
  } else if (candle.source !== "derived:" + CANDLE_RESAMPLER_VERSION) {
    throw new RangeError("Trade candles above 5m must have exact five-minute resampler lineage.");
  }
}

export function validateMultiTimeframeTradePlan(
  candidate: MultiTimeframeTradePlan,
  declaredTradeTimeframes: readonly TradeTimeframe[]
): MultiTimeframeTradePlan {
  if (candidate === null || typeof candidate !== "object") throw new TypeError("A multi-timeframe trade plan is required.");
  const primary = assertTradeTimeframe(candidate.primaryDecisionTimeframe);
  if (candidate.executionTimeframe !== EXECUTION_TIMEFRAME) {
    throw new RangeError("Trade execution timeframe is fixed at 5m; it cannot be raised or lowered.");
  }
  const declared = new Set<string>();
  for (const timeframe of declaredTradeTimeframes) {
    if (!isTradeTimeframe(timeframe)) throw new RangeError("Declared trade timeframes must be within the 5m–1h allowlist.");
    if (declared.has(timeframe)) throw new RangeError("Declared trade timeframes must be unique.");
    declared.add(timeframe);
  }
  if (!declared.has(primary)) throw new RangeError("Primary decision timeframe must be declared by the strategy version.");
  if (!Array.isArray(candidate.contextTimeframes)) throw new TypeError("contextTimeframes must be an array.");
  const contexts = new Set<string>();
  for (const value of candidate.contextTimeframes) {
    const timeframe = assertTradeTimeframe(value);
    if (timeframe === primary) throw new RangeError("Primary decision timeframe cannot also be a context timeframe.");
    if (!declared.has(timeframe)) throw new RangeError("Every context timeframe must be declared by the strategy version.");
    if (contexts.has(timeframe)) throw new RangeError("Context timeframes must be unique.");
    contexts.add(timeframe);
  }
  return Object.freeze({
    primaryDecisionTimeframe: primary,
    contextTimeframes: Object.freeze([...candidate.contextTimeframes]),
    executionTimeframe: EXECUTION_TIMEFRAME
  });
}

/**
 * Context inputs must be complete through the latest bar that had closed by
 * the decision timestamp. No future/stale context, gap, mixed series, 1m
 * input, undeclared timeframe or incorrect 5m source lineage is accepted.
 */
export function validateMultiTimeframeDecisionInput(
  input: MultiTimeframeDecisionInput
): ValidatedMultiTimeframeDecisionInput {
  const plan = validateMultiTimeframeTradePlan(input.plan, input.declaredTradeTimeframes);
  const decision = validateCandle(input.decisionCandle);
  if (decision.series.timeframe !== plan.primaryDecisionTimeframe) {
    throw new RangeError("Decision candle timeframe does not match the declared primary decision timeframe.");
  }
  assertFiveMinuteLineage(decision);
  const decisionTimeMs = decision.closeTimeMs;
  for (const key of Object.keys(input.contextCandles)) {
    if (!plan.contextTimeframes.includes(key as TradeTimeframe)) {
      throw new RangeError("Context input supplied for an undeclared timeframe: " + key + ".");
    }
  }

  const clean: Partial<Record<TradeTimeframe, readonly Candle[]>> = {};
  for (const timeframe of plan.contextTimeframes) {
    const candles = input.contextCandles[timeframe];
    if (candles === undefined || candles.length === 0) {
      throw new RangeError("Declared context timeframe " + timeframe + " has no candles.");
    }
    let previousOpen: number | null = null;
    const duration = TIMEFRAME_MS[timeframe];
    for (const raw of candles) {
      const candle = validateCandle(raw);
      if (candle.series.timeframe !== timeframe) throw new RangeError("Context candle series timeframe mismatch.");
      if (candle.series.venue !== decision.series.venue ||
          candle.series.productType !== decision.series.productType ||
          candle.series.symbol !== decision.series.symbol) {
        throw new RangeError("Context candles must match the decision venue/product/symbol.");
      }
      if (candle.closeTimeMs > decisionTimeMs) {
        throw new RangeError("Future context candle is not available at the decision timestamp.");
      }
      assertFiveMinuteLineage(candle);
      if (previousOpen !== null && candle.openTimeMs !== previousOpen + duration) {
        throw new RangeError("Context candles contain a missing interval; stale or discontinuous context blocks evaluation.");
      }
      previousOpen = candle.openTimeMs;
    }
    // The latest bar open whose close is <= decisionTimeMs.
    const latestExpectedOpen = Math.floor((decisionTimeMs - duration) / duration) * duration;
    if (previousOpen !== latestExpectedOpen) {
      throw new RangeError("Context timeframe " + timeframe + " is stale at the decision timestamp.");
    }
    clean[timeframe] = Object.freeze([...candles]);
  }

  return Object.freeze({
    plan,
    decisionCandle: decision,
    contextCandles: Object.freeze(clean),
    decisionTimeMs
  });
}
