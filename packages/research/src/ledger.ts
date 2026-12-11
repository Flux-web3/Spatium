import {
  dec,
  decAdd,
  decCmp,
  decDiv,
  decMax,
  decMin,
  decMul,
  decRatio,
  decSub,
  decSum,
  type Candle,
  type SignalLifecycleView
} from "@vie-mavi/domain";
import { simulateFill, type CostModel, type FundingSource, type LeverageAssignment } from "./costs.js";

/**
 * Shadow-performance ledger. One SimulatedTrade per signal, derived ONLY from
 * the signal lifecycle (events) plus the run's declared cost model, funding
 * source and candles. It therefore reconciles with the lifecycle by
 * construction; reconcileTrade() re-checks the arithmetic.
 *
 * Definitions:
 * - gross P&L uses reference prices (no costs);
 * - net P&L = exit fills − entry fills − fees − funding (spread and slippage
 *   are embedded in fills); entry costs are allocated to exits pro rata by
 *   quantity;
 * - realized = closed quantity; unrealized = remaining quantity marked at the
 *   cutoff close (net unrealized excludes the not-yet-incurred exit costs);
 * - returns are fractions of entry notional (entry fill × quantity).
 * Normalised quantity only: no monetary capital is implied.
 */

export interface TradeLeg {
  readonly kind: "entry" | "partial_exit" | "final_exit";
  readonly eventId: string;
  readonly atMs: number;
  readonly quantity: string;
  readonly referencePrice: string;
  readonly fillPrice: string;
  readonly fee: string | null;
  readonly spreadCost: string | null;
  readonly slippageCost: string | null;
  readonly fundingCost: string | null;
  readonly grossPnl: string | null;
  readonly netPnl: string | null;
}

export type TradeStatus = "not_filled" | "open" | "closed";
export type NetCompleteness = "complete" | "costs_missing" | "funding_missing";

export interface SimulatedTrade {
  readonly signalId: string;
  readonly runId: string;
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly configHash: string;
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly issuedAtMs: number;
  readonly status: TradeStatus;
  readonly lifecycleState: string;
  readonly exitReason: string | null;
  readonly entryAtMs: number | null;
  readonly entryReferencePrice: string | null;
  readonly entryFillPrice: string | null;
  readonly quantity: string;
  readonly closedQuantity: string;
  readonly remainingQuantity: string;
  readonly entryNotional: string | null;
  readonly legs: readonly TradeLeg[];
  readonly realizedGrossPnl: string;
  /**
   * Net result. Present only when net is COMPLETE: costs modelled and, for
   * perpetuals, funding available for the whole holding period. Missing
   * funding is never treated as zero.
   */
  readonly realizedNetPnl: string | null;
  /** Why net is (in)complete: complete | costs_missing | funding_missing. */
  readonly netCompleteness: NetCompleteness;
  /**
   * Diagnostic only: fills and fees without funding. Never a net result for a
   * perpetual whose funding is missing; reports must not present it as net.
   */
  readonly realizedNetExcludingFundingPnl: string | null;
  readonly initialStopPrice: string;
  readonly fees: string | null;
  readonly spreadCost: string | null;
  readonly slippageCost: string | null;
  readonly fundingCost: string | null;
  readonly fundingStatus: FundingSource["status"];
  readonly markPrice: string | null;
  readonly markTimeMs: number | null;
  readonly unrealizedGrossPnl: string | null;
  readonly unrealizedNetPnl: string | null;
  /** Realized gross return (closed) or null; fraction of entry notional. */
  readonly grossReturn: string | null;
  readonly netReturn: string | null;
  readonly holdingMs: number | null;
  readonly maxFavorableExcursion: string | null;
  readonly maxAdverseExcursion: string | null;
  readonly leverage: LeverageAssignment | null;
  readonly costModelVersion: string | null;
  readonly fillModelVersion: string;
  readonly flags: readonly string[];
}

export interface BuildTradeInput {
  readonly runId: string;
  readonly view: SignalLifecycleView;
  readonly costs: CostModel | null;
  readonly funding: FundingSource;
  readonly fillModelVersion: string;
  /** Candles of the signal's series (sorted); used for MFE/MAE, marks and funding notional. */
  readonly candles: readonly Candle[];
  /** Reporting cutoff: open trades are marked at the last candle closing at or before it. */
  readonly cutoffMs: number;
  readonly flags?: readonly string[];
}

function fundingBetween(funding: FundingSource, fromMs: number, toMs: number, quantityAt: (timeMs: number) => string, priceAt: (timeMs: number) => string | null): { cost: string | null; flag: string | null } {
  if (funding.status === "not_applicable") return { cost: null, flag: null };
  if (funding.status === "unavailable") return { cost: null, flag: "funding_unavailable_not_applied" };
  if (fromMs < funding.coverageStartMs || toMs > funding.coverageEndMs) return { cost: null, flag: "funding_coverage_incomplete_not_applied" };
  let cost = "0";
  for (const rate of funding.rates) {
    if (rate.fundingTimeMs <= fromMs || rate.fundingTimeMs > toMs) continue;
    const price = rate.markPrice ?? priceAt(rate.fundingTimeMs);
    if (price === null) return { cost: null, flag: "funding_mark_price_unavailable_not_applied" };
    if (decCmp(price, "0") <= 0) return { cost: null, flag: "funding_mark_price_invalid_not_applied" };
    cost = decAdd(cost, decMul(decMul(rate.rate, quantityAt(rate.fundingTimeMs)), price));
  }
  return { cost, flag: null };
}

export function buildSimulatedTrade(input: BuildTradeInput): SimulatedTrade {
  const { view, costs } = input;
  const issuance = view.issuance;
  const flags = new Set(input.flags ?? []);
  if (costs === null) flags.add("costs_not_modelled_net_unavailable");
  if (costs?.source === "assumption") flags.add("costs_are_assumptions");
  flags.add("candle_fill_model_approximate");
  const base = {
    signalId: issuance.signalId,
    runId: input.runId,
    strategyId: issuance.strategyId,
    strategyVersion: issuance.strategyVersion,
    configHash: issuance.configHash,
    venue: issuance.venue,
    productType: issuance.productType,
    symbol: issuance.symbol,
    timeframe: issuance.timeframe,
    issuedAtMs: issuance.issuedAtMs,
    lifecycleState: view.state,
    quantity: issuance.quantity,
    fundingStatus: input.funding.status,
    costModelVersion: costs?.version ?? null,
    fillModelVersion: input.fillModelVersion,
    initialStopPrice: issuance.initialStopPrice
  };

  if (view.entry === null) {
    return {
      ...base,
      status: "not_filled",
      exitReason: view.terminalReason,
      entryAtMs: null, entryReferencePrice: null, entryFillPrice: null,
      closedQuantity: "0", remainingQuantity: "0", entryNotional: null, legs: [],
      realizedGrossPnl: "0", realizedNetPnl: costs === null ? null : "0",
      netCompleteness: costs === null ? "costs_missing" : "complete", realizedNetExcludingFundingPnl: costs === null ? null : "0",
      fees: null, spreadCost: null, slippageCost: null, fundingCost: null,
      markPrice: null, markTimeMs: null, unrealizedGrossPnl: null, unrealizedNetPnl: null,
      grossReturn: null, netReturn: null, holdingMs: null, maxFavorableExcursion: null, maxAdverseExcursion: null,
      leverage: null, flags: [...flags].sort()
    };
  }

  const quantity = issuance.quantity;
  const entryFill = simulateFill(view.entry.referencePrice, quantity, "buy", costs);
  if (decCmp(entryFill.fillPrice, view.entry.fillPrice) !== 0) {
    throw new Error("Entry fill " + view.entry.fillPrice + " is inconsistent with the cost model (" + entryFill.fillPrice + ").");
  }
  const entryNotional = decMul(entryFill.fillPrice, quantity);
  const entryLeg: TradeLeg = {
    kind: "entry", eventId: "entry", atMs: view.entry.occurredAtMs, quantity,
    referencePrice: entryFill.referencePrice, fillPrice: entryFill.fillPrice,
    fee: entryFill.fee, spreadCost: entryFill.spreadCost, slippageCost: entryFill.slippageCost,
    fundingCost: null, grossPnl: null, netPnl: null
  };

  // Quantity held over time (for funding).
  const exitsByTime = [...view.exits];
  const quantityAt = (timeMs: number): string => {
    let remaining = quantity;
    for (const exit of exitsByTime) if (exit.occurredAtMs < timeMs) remaining = decSub(remaining, exit.quantity);
    return remaining;
  };
  const priceAt = (timeMs: number): string | null => {
    const candle = input.candles.find(c => c.openTimeMs <= timeMs && timeMs < c.closeTimeMs);
    return candle === undefined ? null : candle.open;
  };

  const legs: TradeLeg[] = [entryLeg];
  let previousTime = view.entry.occurredAtMs;
  let fundingTotal: string | null = input.funding.status === "available" ? "0" : null;
  const netExFundingParts: string[] = [];
  for (const exit of view.exits) {
    const fill = simulateFill(exit.referencePrice, exit.quantity, "sell", costs);
    if (decCmp(fill.fillPrice, exit.fillPrice) !== 0) {
      throw new Error("Exit fill " + exit.fillPrice + " for " + exit.eventId + " is inconsistent with the cost model (" + fill.fillPrice + ").");
    }
    const share = decDiv(exit.quantity, quantity, 40, "truncate");
    const allocatedEntryFee = entryFill.fee === null ? null : decMul(entryFill.fee, share);
    const funding = fundingBetween(input.funding, previousTime, exit.occurredAtMs, quantityAt, priceAt);
    if (funding.flag !== null) flags.add(funding.flag);
    if (fundingTotal !== null) fundingTotal = funding.cost === null ? null : decAdd(fundingTotal, funding.cost);
    const gross = decMul(decSub(exit.referencePrice, entryFill.referencePrice), exit.quantity);
    const netExFunding = costs === null || fill.fee === null || allocatedEntryFee === null
      ? null
      : decSub(decSub(decMul(decSub(fill.fillPrice, entryFill.fillPrice), exit.quantity), fill.fee), allocatedEntryFee);
    const fundingKnown = input.funding.status === "not_applicable" || funding.cost !== null;
    const net = netExFunding === null || !fundingKnown ? null : decSub(netExFunding, funding.cost ?? "0");
    if (netExFunding !== null) netExFundingParts.push(netExFunding);
    legs.push({
      kind: exit.kind === "partial_exit" ? "partial_exit" : "final_exit",
      eventId: exit.eventId,
      atMs: exit.occurredAtMs,
      quantity: exit.quantity,
      referencePrice: exit.referencePrice,
      fillPrice: fill.fillPrice,
      fee: fill.fee,
      spreadCost: fill.spreadCost,
      slippageCost: fill.slippageCost,
      fundingCost: funding.cost,
      grossPnl: gross,
      netPnl: net
    });
    previousTime = exit.occurredAtMs;
  }

  const exitLegs = legs.filter(leg => leg.kind !== "entry");
  const realizedGross = decSum(exitLegs.map(leg => leg.grossPnl as string));
  const fundingMissing = input.funding.status !== "not_applicable" && (fundingTotal === null);
  const netCompleteness: NetCompleteness = costs === null ? "costs_missing" : fundingMissing ? "funding_missing" : "complete";
  const realizedNet = netCompleteness !== "complete" || exitLegs.some(leg => leg.netPnl === null) ? null : decSum(exitLegs.map(leg => leg.netPnl as string));
  const realizedNetExFunding = costs === null ? null : decSum(netExFundingParts);
  if (netCompleteness === "funding_missing") flags.add("net_unavailable_funding_missing");
  const sumOrNull = (field: "fee" | "spreadCost" | "slippageCost"): string | null =>
    costs === null ? null : decSum(legs.map(leg => leg[field] as string));
  const closed = view.state === "stopped" || view.state === "exited";

  // Mark-to-market for the open remainder.
  let markPrice: string | null = null;
  let markTimeMs: number | null = null;
  let unrealizedGross: string | null = null;
  let unrealizedNet: string | null = null;
  if (!closed) {
    const mark = [...input.candles].reverse().find(c => c.closeTimeMs <= input.cutoffMs && c.closeTimeMs > view.entry!.occurredAtMs - 1);
    if (mark === undefined) {
      flags.add("open_trade_unmarked");
    } else {
      markPrice = dec(mark.close);
      markTimeMs = mark.closeTimeMs;
      const remaining = view.remainingQuantity;
      unrealizedGross = decMul(decSub(markPrice, entryFill.referencePrice), remaining);
      if (costs !== null && entryFill.fee !== null) {
        const remainingShare = decDiv(remaining, quantity, 40, "truncate");
        const funding = fundingBetween(input.funding, previousTime, mark.closeTimeMs, quantityAt, priceAt);
        if (funding.flag !== null) flags.add(funding.flag);
        const fundingKnown = input.funding.status === "not_applicable" || funding.cost !== null;
        unrealizedNet = !fundingKnown || netCompleteness !== "complete"
          ? null
          : decSub(decSub(decMul(decSub(markPrice, entryFill.fillPrice), remaining), decMul(entryFill.fee, remainingShare)), funding.cost ?? "0");
        if (unrealizedNet !== null) flags.add("unrealized_net_excludes_exit_costs");
      }
    }
  }

  // Excursions over candles from the entry candle through the exit (or mark).
  const endMs = closed ? (view.terminalAtMs as number) : (markTimeMs ?? view.entry.occurredAtMs);
  const window = input.candles.filter(c => c.closeTimeMs > view.entry!.occurredAtMs && c.openTimeMs <= endMs);
  let mfe: string | null = null;
  let mae: string | null = null;
  if (window.length > 0) {
    const high = window.reduce((acc, c) => decMax(acc, c.high), window[0]!.high);
    const low = window.reduce((acc, c) => decMin(acc, c.low), window[0]!.low);
    mfe = decMax("0", decSub(decRatio(high, entryFill.referencePrice), "1"));
    mae = decMin("0", decSub(decRatio(low, entryFill.referencePrice), "1"));
  }

  const leverage: LeverageAssignment | null = issuance.productType === "linear_perpetual"
    ? { declaredLeverage: "10", initialMargin: decDiv(entryNotional, "10", 40, "truncate"), liquidationCheck: "not_evaluated_venue_margin_tiers_unavailable" }
    : null;
  if (leverage !== null) flags.add("leverage_declared_not_applied_to_pnl");

  return {
    ...base,
    status: closed ? "closed" : "open",
    exitReason: closed ? view.terminalReason : null,
    entryAtMs: view.entry.occurredAtMs,
    entryReferencePrice: entryFill.referencePrice,
    entryFillPrice: entryFill.fillPrice,
    closedQuantity: view.closedQuantity,
    remainingQuantity: view.remainingQuantity,
    entryNotional,
    legs,
    realizedGrossPnl: realizedGross,
    realizedNetPnl: realizedNet,
    netCompleteness,
    realizedNetExcludingFundingPnl: realizedNetExFunding,
    fees: sumOrNull("fee"),
    spreadCost: sumOrNull("spreadCost"),
    slippageCost: sumOrNull("slippageCost"),
    fundingCost: fundingTotal,
    markPrice, markTimeMs,
    unrealizedGrossPnl: unrealizedGross,
    unrealizedNetPnl: unrealizedNet,
    grossReturn: closed ? decRatio(realizedGross, decMul(entryFill.referencePrice, quantity)) : null,
    netReturn: closed && realizedNet !== null ? decRatio(realizedNet, entryNotional) : null,
    holdingMs: (closed ? (view.terminalAtMs as number) : (markTimeMs ?? view.entry.occurredAtMs)) - view.entry.occurredAtMs,
    maxFavorableExcursion: mfe,
    maxAdverseExcursion: mae,
    leverage,
    flags: [...flags].sort()
  };
}

/**
 * Independent arithmetic check of a trade: quantities reconcile with the
 * issued quantity, and for each exit net = gross − spread − slippage − fees
 * − funding (with pro-rata entry costs). Throws on any mismatch.
 */
export function reconcileTrade(trade: SimulatedTrade): void {
  const exits = trade.legs.filter(leg => leg.kind !== "entry");
  const closedQty = decSum(exits.map(leg => leg.quantity));
  if (decCmp(closedQty, trade.closedQuantity) !== 0) throw new Error("Closed quantity does not reconcile for " + trade.signalId);
  if (decCmp(decAdd(closedQty, trade.remainingQuantity), trade.status === "not_filled" ? "0" : trade.quantity) !== 0) {
    throw new Error("Closed + remaining quantity does not equal issued quantity for " + trade.signalId);
  }
  if (trade.status === "closed" && decCmp(trade.remainingQuantity, "0") !== 0) throw new Error("Closed trade has remaining quantity.");
  if (decCmp(decSum(exits.map(leg => leg.grossPnl as string)), trade.realizedGrossPnl) !== 0) throw new Error("Gross P&L does not reconcile.");
  const entry = trade.legs.find(leg => leg.kind === "entry");
  if (entry === undefined || trade.realizedNetPnl === null || entry.fee === null) return;
  for (const leg of exits) {
    const share = decDiv(leg.quantity, trade.quantity, 40, "truncate");
    const entryCosts = decMul(decAdd(decAdd(entry.fee, entry.spreadCost as string), entry.slippageCost as string), share);
    const expected = decSub(decSub(decSub(decSub(decSub(leg.grossPnl as string, leg.spreadCost as string), leg.slippageCost as string), leg.fee as string), entryCosts), leg.fundingCost ?? "0");
    if (decCmp(expected, leg.netPnl as string) !== 0) {
      throw new Error("Net P&L does not reconcile for leg " + leg.eventId + ": expected " + expected + ", got " + leg.netPnl);
    }
  }
}
