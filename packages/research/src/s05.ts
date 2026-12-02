import {
  TIMEFRAME_MS,
  dec,
  decAdd,
  decCmp,
  decDiv,
  decMax,
  decMul,
  type Candle,
  type CandleTimeframe
} from "@vie-mavi/domain";
import { hashObject } from "./hash.js";

/**
 * VIE-S05 — multi-lookback Donchian / time-series momentum ensemble.
 * RESEARCH CANDIDATE ONLY. Not approved, not validated, not profitable.
 *
 * Engineering interpretation (versioned; the literature does not fix these
 * details for VIE):
 * - Component n (one per lookback): channel over the n PRIOR completed
 *   candles (closing prices by default). Flat -> long when the current close
 *   breaks above the prior channel high. Long -> flat when the close falls
 *   below the component's trailing stop, which ratchets up to the channel
 *   midline ("midline_trailing") or to the channel low ("lower_channel").
 * - Ensemble score = (#components long) / (#components), an exact fraction.
 *   It is an agreement fraction, NOT a probability.
 * - Signal entry when score >= entryScoreThreshold (long-only); rule-based
 *   exit when score <= exitScoreThreshold or after maxHoldingCandles.
 * - Signal-level stop: lowest low (or close) over stopLookback completed
 *   candles ending at the decision candle; trails upward only.
 * - Optional partial exits when the score declines to configured levels.
 * Every parameter is part of the hashed configuration.
 */

export const S05_STRATEGY_ID = "VIE-S05";
export const S05_RESEARCH_LOOKBACKS = [5, 10, 20, 30, 60, 90, 150, 250, 360] as const;

export interface S05Config {
  readonly strategyId: typeof S05_STRATEGY_ID;
  readonly version: string;
  readonly timeframe: CandleTimeframe;
  readonly lookbacks: readonly number[];
  readonly channelSource: "close" | "high_low";
  readonly breakout: "gt" | "gte";
  readonly componentExit: "midline_trailing" | "lower_channel";
  /** Decimal fraction in (0, 1]. */
  readonly entryScoreThreshold: string;
  /** Decimal fraction in [0, entryScoreThreshold). */
  readonly exitScoreThreshold: string;
  readonly stop: { readonly source: "low" | "close"; readonly lookback: number; readonly trailing: boolean };
  readonly maxHoldingCandles: number | null;
  readonly partialExits: readonly { readonly scoreAtOrBelow: string; readonly fractionOfOriginal: string }[];
  readonly direction: "long_only";
}

export function defaultS05Config(timeframe: CandleTimeframe = "1d"): S05Config {
  return {
    strategyId: S05_STRATEGY_ID,
    version: "s05-v1",
    timeframe,
    lookbacks: [...S05_RESEARCH_LOOKBACKS],
    channelSource: "close",
    breakout: "gt",
    componentExit: "midline_trailing",
    entryScoreThreshold: "0.5",
    exitScoreThreshold: "0",
    stop: { source: "low", lookback: 20, trailing: true },
    maxHoldingCandles: null,
    partialExits: [],
    direction: "long_only"
  };
}

export class S05ConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "S05ConfigError";
  }
}

export function validateS05Config(config: S05Config): S05Config {
  if (config.strategyId !== S05_STRATEGY_ID) throw new S05ConfigError("strategyId must be VIE-S05.");
  if (config.direction !== "long_only") throw new S05ConfigError("Only long_only is implemented.");
  if (config.timeframe !== "1d" && config.timeframe !== "4h") throw new S05ConfigError("S05 research timeframes are 1d (primary) and 4h (research variant).");
  if (config.lookbacks.length === 0) throw new S05ConfigError("At least one lookback is required.");
  const sorted = [...config.lookbacks].sort((a, b) => a - b);
  if (sorted.some((value, index) => !Number.isSafeInteger(value) || value < 2 || (index > 0 && value === sorted[index - 1]))) {
    throw new S05ConfigError("Lookbacks must be distinct integers >= 2.");
  }
  if (decCmp(config.entryScoreThreshold, "0") <= 0 || decCmp(config.entryScoreThreshold, "1") > 0) throw new S05ConfigError("entryScoreThreshold must be in (0, 1].");
  if (decCmp(config.exitScoreThreshold, "0") < 0 || decCmp(config.exitScoreThreshold, config.entryScoreThreshold) >= 0) {
    throw new S05ConfigError("exitScoreThreshold must be in [0, entryScoreThreshold).");
  }
  if (!Number.isSafeInteger(config.stop.lookback) || config.stop.lookback < 1) throw new S05ConfigError("stop.lookback must be >= 1.");
  if (config.maxHoldingCandles !== null && (!Number.isSafeInteger(config.maxHoldingCandles) || config.maxHoldingCandles < 1)) {
    throw new S05ConfigError("maxHoldingCandles must be null or a positive integer.");
  }
  let total = "0";
  let previousLevel: string | null = null;
  for (const partial of config.partialExits) {
    if (decCmp(partial.fractionOfOriginal, "0") <= 0) throw new S05ConfigError("Partial fractions must be positive.");
    if (decCmp(partial.scoreAtOrBelow, config.entryScoreThreshold) >= 0 || decCmp(partial.scoreAtOrBelow, config.exitScoreThreshold) <= 0) {
      throw new S05ConfigError("Partial-exit levels must lie strictly between the exit and entry thresholds.");
    }
    if (previousLevel !== null && decCmp(partial.scoreAtOrBelow, previousLevel) >= 0) throw new S05ConfigError("Partial-exit levels must be strictly descending.");
    previousLevel = partial.scoreAtOrBelow;
    total = decAdd(total, partial.fractionOfOriginal);
  }
  if (decCmp(total, "1") >= 0) throw new S05ConfigError("Partial exits must leave a positive remaining quantity.");
  return config;
}

/**
 * SHA-256 of the canonical configuration (the parameter hash). Lookbacks are
 * a set (evaluation sorts them), so they are hashed in ascending order: the
 * same strategy written with permuted lookbacks has ONE identity.
 */
export function s05ConfigHash(config: S05Config): string {
  validateS05Config(config);
  return hashObject({ ...config, lookbacks: [...config.lookbacks].sort((a, b) => a - b) });
}

export type ComponentState = "not_ready" | "flat" | "long";

export interface ComponentEvaluation {
  readonly lookback: number;
  readonly state: ComponentState;
  readonly channelHigh: string | null;
  readonly channelLow: string | null;
  readonly channelMid: string | null;
  readonly trailingStop: string | null;
}

export type S05EvaluationStatus = "evaluated" | "not_ready" | "data_gap";

export interface S05Evaluation {
  readonly sourceCandleOpenTimeMs: number;
  readonly sourceCandleCloseTimeMs: number;
  readonly close: string;
  readonly status: S05EvaluationStatus;
  readonly components: readonly ComponentEvaluation[];
  readonly longCount: number;
  readonly componentCount: number;
  /** longCount / componentCount at 12 digits (display); decisions use exact fraction comparison. */
  readonly score: string | null;
  /** Lowest stop source over stop.lookback candles ending at this candle. */
  readonly stopCandidate: string | null;
  /** Gaps (missing candles) inside the longest lookback window ending here. */
  readonly windowGapCount: number;
}

/** score >= threshold, compared exactly as longCount >= threshold * componentCount. */
export function scoreAtLeast(longCount: number, componentCount: number, threshold: string): boolean {
  return decCmp(String(longCount), decMul(threshold, String(componentCount))) >= 0;
}

export function scoreAtMost(longCount: number, componentCount: number, threshold: string): boolean {
  return decCmp(String(longCount), decMul(threshold, String(componentCount))) <= 0;
}

/**
 * Evaluate S05 over one sorted, single-series candle history. Evaluation i
 * uses candles[0..i] only (no look-ahead); the component state machines run
 * from the first candle, so results are a deterministic function of the
 * candles and the configuration.
 */
export function evaluateS05(candles: readonly Candle[], config: S05Config): readonly S05Evaluation[] {
  validateS05Config(config);
  const tf = TIMEFRAME_MS[config.timeframe];
  const lookbacks = [...config.lookbacks].sort((a, b) => a - b);
  const maxLookback = lookbacks.at(-1) as number;

  // Exact comparison keys: every price scaled to one common decimal scale.
  const values = {
    channelHigh: candles.map(c => (config.channelSource === "close" ? c.close : c.high)),
    channelLow: candles.map(c => (config.channelSource === "close" ? c.close : c.low)),
    stop: candles.map(c => (config.stop.source === "low" ? c.low : c.close))
  };
  const scale = Math.max(0, ...candles.flatMap(c => [c.close, c.high, c.low].map(v => (v.split(".")[1] ?? "").length)));
  const key = (value: string): bigint => {
    const [whole = "0", fraction = ""] = value.split(".");
    return BigInt(whole + fraction.padEnd(scale, "0"));
  };
  const highKeys = values.channelHigh.map(key);
  const lowKeys = values.channelLow.map(key);
  const stopKeys = values.stop.map(key);

  const machines = new Map<number, { state: ComponentState; trailing: string | null; maxDeque: number[]; minDeque: number[] }>(
    lookbacks.map(n => [n, { state: "not_ready", trailing: null, maxDeque: [], minDeque: [] }])
  );
  const stopDeque: number[] = [];
  const evaluations: S05Evaluation[] = [];
  const gapIndices: number[] = []; // indices i where candles[i] is not contiguous with candles[i-1]

  for (let i = 0; i < candles.length; i += 1) {
    const candle = candles[i] as Candle;
    if (candle.series.timeframe !== config.timeframe) throw new S05ConfigError("Candle timeframe does not match the configuration.");
    if (i > 0) {
      const previous = candles[i - 1] as Candle;
      if (candle.openTimeMs <= previous.openTimeMs) throw new RangeError("Candles must be strictly increasing by open time.");
      if (previous.series.venue !== candle.series.venue || previous.series.productType !== candle.series.productType || previous.series.symbol !== candle.series.symbol) {
        throw new RangeError("S05 input must contain exactly one series.");
      }
      if (candle.openTimeMs !== previous.openTimeMs + tf) gapIndices.push(i);
    }

    const components: ComponentEvaluation[] = [];
    for (const n of lookbacks) {
      const machine = machines.get(n) as { state: ComponentState; trailing: string | null; maxDeque: number[]; minDeque: number[] };
      // Window = indices [i-n, i-1]: strictly prior completed candles.
      if (i >= 1) {
        const added = i - 1;
        while (machine.maxDeque.length > 0 && (highKeys[machine.maxDeque.at(-1) as number] as bigint) <= (highKeys[added] as bigint)) machine.maxDeque.pop();
        machine.maxDeque.push(added);
        while (machine.minDeque.length > 0 && (lowKeys[machine.minDeque.at(-1) as number] as bigint) >= (lowKeys[added] as bigint)) machine.minDeque.pop();
        machine.minDeque.push(added);
        while ((machine.maxDeque[0] as number) < i - n) machine.maxDeque.shift();
        while ((machine.minDeque[0] as number) < i - n) machine.minDeque.shift();
      }
      if (i < n) {
        components.push({ lookback: n, state: "not_ready", channelHigh: null, channelLow: null, channelMid: null, trailingStop: null });
        continue;
      }
      const channelHigh = dec(values.channelHigh[machine.maxDeque[0] as number] as string);
      const channelLow = dec(values.channelLow[machine.minDeque[0] as number] as string);
      const channelMid = decDiv(decAdd(channelHigh, channelLow), "2", 40, "truncate");
      const exitLevel = config.componentExit === "midline_trailing" ? channelMid : channelLow;
      if (machine.state === "not_ready") machine.state = "flat";
      if (machine.state === "flat") {
        const broke = config.breakout === "gt" ? decCmp(candle.close, channelHigh) > 0 : decCmp(candle.close, channelHigh) >= 0;
        if (broke) {
          machine.state = "long";
          machine.trailing = exitLevel;
        }
      } else {
        machine.trailing = machine.trailing === null ? exitLevel : decMax(machine.trailing, exitLevel);
        if (decCmp(candle.close, machine.trailing) < 0) {
          machine.state = "flat";
          machine.trailing = null;
        }
      }
      components.push({ lookback: n, state: machine.state, channelHigh, channelLow, channelMid, trailingStop: machine.trailing });
    }

    // Stop window = indices [i-stopLookback+1, i] (includes the decision candle).
    while (stopDeque.length > 0 && (stopKeys[stopDeque.at(-1) as number] as bigint) >= (stopKeys[i] as bigint)) stopDeque.pop();
    stopDeque.push(i);
    while ((stopDeque[0] as number) <= i - config.stop.lookback) stopDeque.shift();
    const stopCandidate = i + 1 >= config.stop.lookback ? dec(values.stop[stopDeque[0] as number] as string) : null;

    const ready = components.filter(component => component.state !== "not_ready").length;
    const longCount = components.filter(component => component.state === "long").length;
    const windowStart = i - maxLookback;
    const windowGapCount = gapIndices.filter(index => index > windowStart && index <= i).length;
    const status: S05EvaluationStatus = ready < lookbacks.length || stopCandidate === null
      ? "not_ready"
      : windowGapCount > 0 ? "data_gap" : "evaluated";
    evaluations.push({
      sourceCandleOpenTimeMs: candle.openTimeMs,
      sourceCandleCloseTimeMs: candle.closeTimeMs,
      close: dec(candle.close),
      status,
      components,
      longCount,
      componentCount: lookbacks.length,
      score: ready === lookbacks.length ? decDiv(String(longCount), String(lookbacks.length), 12, "half_even") : null,
      stopCandidate,
      windowGapCount
    });
  }
  return evaluations;
}

export interface S05PositionContext {
  readonly currentStop: string;
  readonly holdingCandles: number;
  readonly partialLevelsTaken: number;
}

export type S05Decision =
  | { readonly action: "not_ready"; readonly reason: string }
  | { readonly action: "blocked"; readonly reason: "data_gap_in_lookback_window" | "invalid_stop_distance" }
  | { readonly action: "no_signal" }
  | { readonly action: "enter"; readonly initialStop: string; readonly referencePrice: string }
  | { readonly action: "hold"; readonly newStop: string | null }
  | { readonly action: "partial_exit"; readonly fraction: string; readonly level: string; readonly newStop: string | null }
  | { readonly action: "exit"; readonly reason: "ensemble_score_below_exit_threshold" | "max_holding_period" };

/**
 * Position policy for one evaluation. Entries are blocked on data gaps and
 * when the stop would not be below the reference; exits and stop management
 * are never blocked (risk management continues through data problems).
 */
export function decideS05(evaluation: S05Evaluation, config: S05Config, position: S05PositionContext | null): S05Decision {
  if (position === null) {
    if (evaluation.status === "not_ready") return { action: "not_ready", reason: "insufficient_history_for_all_components" };
    if (evaluation.status === "data_gap") return { action: "blocked", reason: "data_gap_in_lookback_window" };
    if (!scoreAtLeast(evaluation.longCount, evaluation.componentCount, config.entryScoreThreshold)) return { action: "no_signal" };
    const stop = evaluation.stopCandidate as string;
    if (decCmp(stop, evaluation.close) >= 0) return { action: "blocked", reason: "invalid_stop_distance" };
    return { action: "enter", initialStop: stop, referencePrice: evaluation.close };
  }
  if (config.maxHoldingCandles !== null && position.holdingCandles >= config.maxHoldingCandles) {
    return { action: "exit", reason: "max_holding_period" };
  }
  if (evaluation.status !== "not_ready" && scoreAtMost(evaluation.longCount, evaluation.componentCount, config.exitScoreThreshold)) {
    return { action: "exit", reason: "ensemble_score_below_exit_threshold" };
  }
  let newStop: string | null = null;
  if (config.stop.trailing && evaluation.stopCandidate !== null &&
    decCmp(evaluation.stopCandidate, position.currentStop) > 0 && decCmp(evaluation.stopCandidate, evaluation.close) < 0) {
    newStop = evaluation.stopCandidate;
  }
  const nextLevel = config.partialExits[position.partialLevelsTaken];
  if (nextLevel !== undefined && evaluation.status !== "not_ready" &&
    scoreAtMost(evaluation.longCount, evaluation.componentCount, nextLevel.scoreAtOrBelow)) {
    return { action: "partial_exit", fraction: nextLevel.fractionOfOriginal, level: nextLevel.scoreAtOrBelow, newStop };
  }
  return { action: "hold", newStop };
}
