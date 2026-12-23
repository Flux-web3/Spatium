import {
  assertTradeTimeframe,
  dec,
  decAdd,
  decCmp,
  decMin,
  decMul,
  decSub,
  validateCandle,
  type Candle
} from "@vie-mavi/domain";
import { CANDLE_RESAMPLER_VERSION, FIVE_MINUTE_MS } from "@vie-mavi/domain";
import { simulateFill, validateCostModel, type CostModel } from "./costs.js";

export const INTRADAY_EXECUTION_REPLAY_VERSION = "spatium-5m-cost-aware-execution-v1";

export interface IntradayMarketOrder {
  readonly orderId: string;
  readonly side: "buy" | "sell";
  readonly quantity: string;
  /** Decimal fraction of each 5m bar's base volume allowed for this order. */
  readonly maxParticipationRate: string;
  /** Maximum consecutive 5m bars to attempt before cancelling the remainder. */
  readonly maxExecutionCandles: number;
}

export interface IntradayExecutionFill {
  readonly candleOpenTimeMs: number;
  readonly quantity: string;
  readonly referencePrice: string;
  readonly fillPrice: string;
  readonly fee: string | null;
  readonly spreadCost: string | null;
  readonly slippageCost: string | null;
}

export type IntradayExecutionStatus = "filled" | "partial_fill_cancelled" | "no_fill" | "blocked_gap" | "no_execution_data";

export interface IntradayExecutionResult {
  readonly version: typeof INTRADAY_EXECUTION_REPLAY_VERSION;
  readonly orderId: string;
  readonly status: IntradayExecutionStatus;
  readonly decisionCandleCloseTimeMs: number;
  readonly firstEligibleExecutionOpenTimeMs: number;
  readonly fills: readonly IntradayExecutionFill[];
  readonly requestedQuantity: string;
  readonly filledQuantity: string;
  readonly remainingQuantity: string;
  readonly fees: string | null;
  readonly spreadCost: string | null;
  readonly slippageCost: string | null;
  readonly costModelVersion: string | null;
  /** True only when per-fill fee/spread/slippage inputs were supplied. Not net trade P&L. */
  readonly fillCostBreakdownAvailable: boolean;
  readonly flags: readonly string[];
}

function positiveDecimal(value: string, field: string): void {
  const canonical = dec(value);
  if (decCmp(canonical, "0") <= 0) throw new RangeError(field + " must be positive.");
}

function fraction(value: string, field: string): void {
  const canonical = dec(value);
  if (decCmp(canonical, "0") <= 0 || decCmp(canonical, "1") > 0) {
    throw new RangeError(field + " must be greater than 0 and no greater than 1.");
  }
}

/**
 * Simulates marketable execution on future 5m bars only. The decision candle
 * must have closed before the first eligible 5m open plus declared latency.
 * Participation against reported bar volume is a capacity proxy, NOT
 * order-book depth, queue position or tick-accurate fill evidence. Missing bars
 * stop execution; the replay never jumps a gap to obtain a better-looking fill.
 */
export function simulateIntradayMarketOrder(input: {
  readonly decisionCandle: Candle;
  readonly executionCandles: readonly Candle[];
  readonly order: IntradayMarketOrder;
  readonly latencyMs: number;
  readonly costs: CostModel | null;
}): IntradayExecutionResult {
  const decision = validateCandle(input.decisionCandle);
  assertTradeTimeframe(decision.series.timeframe);
  if (decision.series.timeframe === "5m" && decision.source.startsWith("derived:")) {
    throw new RangeError("5m decision candles must retain raw canonical source lineage.");
  }
  if (decision.series.timeframe !== "5m" && decision.source !== "derived:" + CANDLE_RESAMPLER_VERSION) {
    throw new RangeError("Decision bars above 5m must use the canonical 5m resampler lineage.");
  }
  if (!Number.isSafeInteger(input.latencyMs) || input.latencyMs < 0) {
    throw new RangeError("latencyMs must be a non-negative safe integer.");
  }
  const order = input.order;
  if (typeof order.orderId !== "string" || order.orderId.trim() === "") throw new TypeError("orderId is required.");
  positiveDecimal(order.quantity, "quantity");
  fraction(order.maxParticipationRate, "maxParticipationRate");
  if (!Number.isSafeInteger(order.maxExecutionCandles) || order.maxExecutionCandles < 1 || order.maxExecutionCandles > 100) {
    throw new RangeError("maxExecutionCandles must be an integer from 1 to 100.");
  }
  const costs = input.costs === null ? null : validateCostModel(input.costs);

  for (let index = 0; index < input.executionCandles.length; index += 1) {
    const candle = validateCandle(input.executionCandles[index]!);
    if (candle.series.timeframe !== "5m") throw new RangeError("Execution replay accepts only 5m candles.");
    if (candle.source.startsWith("derived:")) throw new RangeError("Execution bars must retain raw 5m source lineage.");
    if (candle.series.venue !== decision.series.venue ||
        candle.series.productType !== decision.series.productType ||
        candle.series.symbol !== decision.series.symbol) {
      throw new RangeError("Execution bars must match the decision venue/product/symbol.");
    }
    if (index > 0) {
      const previous = input.executionCandles[index - 1]!;
      if (candle.openTimeMs <= previous.openTimeMs) throw new RangeError("Execution bars must be strictly chronological and unique.");
    }
  }

  const availableAt = decision.closeTimeMs + input.latencyMs;
  if (!Number.isSafeInteger(availableAt)) throw new RangeError("Decision availability timestamp exceeds the safe range.");
  const firstEligible = Math.ceil(availableAt / FIVE_MINUTE_MS) * FIVE_MINUTE_MS;
  const candleMap = new Map(input.executionCandles.map(candle => [candle.openTimeMs, candle]));
  let remaining = dec(order.quantity);
  const fills: IntradayExecutionFill[] = [];
  const fees: string[] = [];
  const spreads: string[] = [];
  const slippages: string[] = [];
  const flags = new Set<string>(["five-minute-volume-participation-is-a-capacity-proxy", "candle-only-execution-is-approximate"]);
  if (costs === null) flags.add("fill-cost-breakdown-unavailable");
  if (costs?.source === "assumption") flags.add("cost-model-is-an-assumption");
  let gap = false;
  let sawAnyFutureData = false;

  for (let barIndex = 0; barIndex < order.maxExecutionCandles && decCmp(remaining, "0") > 0; barIndex += 1) {
    const expectedOpen = firstEligible + barIndex * FIVE_MINUTE_MS;
    const candle = candleMap.get(expectedOpen);
    if (candle === undefined) {
      const laterBarExists = input.executionCandles.some(row => row.openTimeMs > expectedOpen);
      if (laterBarExists) gap = true;
      break;
    }
    sawAnyFutureData = true;
    const capacity = decMul(candle.baseVolume, order.maxParticipationRate);
    if (decCmp(capacity, "0") <= 0) continue;
    const fillQuantity = decMin(remaining, capacity);
    const fill = simulateFill(candle.open, fillQuantity, order.side, costs);
    fills.push({
      candleOpenTimeMs: candle.openTimeMs,
      quantity: fillQuantity,
      referencePrice: fill.referencePrice,
      fillPrice: fill.fillPrice,
      fee: fill.fee,
      spreadCost: fill.spreadCost,
      slippageCost: fill.slippageCost
    });
    if (fill.fee !== null) fees.push(fill.fee);
    if (fill.spreadCost !== null) spreads.push(fill.spreadCost);
    if (fill.slippageCost !== null) slippages.push(fill.slippageCost);
    remaining = decSub(remaining, fillQuantity);
  }

  const filledQuantity = decSub(order.quantity, remaining);
  const complete = decCmp(remaining, "0") === 0;
  const status: IntradayExecutionStatus = gap ? "blocked_gap"
    : complete ? "filled"
    : fills.length > 0 ? "partial_fill_cancelled"
    : sawAnyFutureData ? "no_fill" : "no_execution_data";

  return Object.freeze({
    version: INTRADAY_EXECUTION_REPLAY_VERSION,
    orderId: order.orderId,
    status,
    decisionCandleCloseTimeMs: decision.closeTimeMs,
    firstEligibleExecutionOpenTimeMs: firstEligible,
    fills: Object.freeze(fills),
    requestedQuantity: dec(order.quantity),
    filledQuantity,
    remainingQuantity: remaining,
    fees: costs === null ? null : fees.reduce((sum, value) => decAdd(sum, value), "0"),
    spreadCost: costs === null ? null : spreads.reduce((sum, value) => decAdd(sum, value), "0"),
    slippageCost: costs === null ? null : slippages.reduce((sum, value) => decAdd(sum, value), "0"),
    costModelVersion: costs?.version ?? null,
    fillCostBreakdownAvailable: costs !== null,
    flags: Object.freeze([...flags].sort())
  });
}
