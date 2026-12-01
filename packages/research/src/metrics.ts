import { decAdd, decCmp, decDiv, decMax, decMul, decRatio, decSub, decSum, type DecimalString } from "@vie-mavi/domain";
import type { SimulatedTrade } from "./ledger.js";

/**
 * Performance metric definitions (metric definition version below).
 * All return figures are fractions of each trade's entry notional with a
 * normalised quantity; no capital, compounding or position sizing is implied.
 *
 * - completed: closed trades. Open and not-filled signals are counted
 *   separately and never as wins/losses.
 * - basis: "net" when every completed trade has a net result, otherwise
 *   "gross_only" (costs not modelled) — the label travels with every figure.
 * - win/loss/breakeven: return > 0 / < 0 / = 0 on the stated basis.
 * - winRate = wins / completed. Breakeven trades stay in the denominator.
 * - avgWin = mean return of wins; avgLoss = mean return of losses.
 * - expectancy = mean NET return per completed trade; profitFactor = sum of
 *   winning NET returns / |sum of losing NET returns|. Both are null unless
 *   the basis is "net" (complete costs, and funding for perpetuals); a gross
 *   figure is never shown as expectancy/profit factor. profitFactor is null
 *   when there are no losses (undefined, not infinite).
 * - grossExpectancy / grossProfitFactor: the same on gross returns, always
 *   labelled gross.
 * - currentStreak: signed length of the streak still running at the last
 *   completed trade (+n wins, −n losses, 0 after breakeven).
 * - rMultiple: (exit reference − entry reference) / (entry reference −
 *   initial stop) on the closed quantity (gross R); averageR is its mean.
 * - exit reasons: counts of initial/trailing stop hits, rule exits, others.
 * - equity = cumulative sum of returns in exit-time order (non-compounded);
 *   maxDrawdown = largest peak-to-trough decline of that curve (>= 0).
 * - streaks are chronological by exit time; breakeven ends a streak.
 * - positionTimeFraction = total holding time / period length (can exceed 1
 *   when several series are pooled).
 * - sampleAdequacy: < 30 completed -> "statistically_insufficient";
 *   < 100 -> "small_sample"; otherwise "research_sample". No sample size here
 *   is evidence of production readiness.
 */
export const METRIC_DEFINITION_VERSION = "vie-metrics-v2";

export interface MetricsSummary {
  readonly metricVersion: string;
  readonly basis: "net" | "gross_only";
  readonly signals: number;
  readonly notFilled: number;
  readonly open: number;
  readonly completed: number;
  readonly wins: number;
  readonly losses: number;
  readonly breakeven: number;
  readonly winRate: string | null;
  readonly avgWin: string | null;
  readonly avgLoss: string | null;
  readonly expectancy: string | null;
  readonly profitFactor: string | null;
  readonly grossExpectancy: string | null;
  readonly grossProfitFactor: string | null;
  readonly currentStreak: number;
  readonly averageR: string | null;
  readonly exitReasons: { readonly initialStop: number; readonly trailingStop: number; readonly ruleExit: number; readonly other: number };
  readonly netCompleteness: { readonly complete: number; readonly costsMissing: number; readonly fundingMissing: number };
  readonly grossReturnSum: string;
  readonly netReturnSum: string | null;
  readonly maxDrawdown: string;
  readonly longestWinningStreak: number;
  readonly longestLosingStreak: number;
  readonly avgHoldingMs: number | null;
  readonly positionTimeFraction: string | null;
  readonly roundTrips: number;
  readonly feeReturnSum: string | null;
  readonly spreadReturnSum: string | null;
  readonly slippageReturnSum: string | null;
  readonly fundingReturnSum: string | null;
  readonly fundingStatus: readonly string[];
  readonly openUnrealizedGrossPnlSum: string;
  readonly openUnrealizedNetPnlSum: string | null;
  readonly sampleAdequacy: "statistically_insufficient" | "small_sample" | "research_sample";
  readonly periodStartMs: number;
  readonly periodEndMs: number;
}

function mean(values: readonly string[]): string | null {
  return values.length === 0 ? null : decRatio(decSum(values), String(values.length));
}

function costReturn(trade: SimulatedTrade, field: "fees" | "spreadCost" | "slippageCost" | "fundingCost"): string | null {
  const value = trade[field];
  if (value === null || trade.entryNotional === null) return null;
  return decRatio(value, trade.entryNotional);
}

export function summarizeTrades(trades: readonly SimulatedTrade[], periodStartMs: number, periodEndMs: number): MetricsSummary {
  if (periodEndMs <= periodStartMs) throw new RangeError("Empty reporting period.");
  const completed = trades.filter(trade => trade.status === "closed")
    .sort((a, b) => (a.entryAtMs! + a.holdingMs!) - (b.entryAtMs! + b.holdingMs!) || a.signalId.localeCompare(b.signalId));
  const basis: MetricsSummary["basis"] = completed.length > 0
    ? (completed.every(trade => trade.netReturn !== null) ? "net" : "gross_only")
    : (trades.every(t => t.netCompleteness === "complete") ? "net" : "gross_only");
  const returns = completed.map(trade => (basis === "net" ? trade.netReturn : trade.grossReturn) as string);
  const wins = returns.filter(r => decCmp(r, "0") > 0);
  const losses = returns.filter(r => decCmp(r, "0") < 0);

  let equity = "0";
  let peak = "0";
  let maxDrawdown = "0";
  let streakSign = 0;
  let streak = 0;
  let longestWin = 0;
  let longestLoss = 0;
  for (const r of returns) {
    equity = decAdd(equity, r);
    peak = decMax(peak, equity);
    maxDrawdown = decMax(maxDrawdown, decSub(peak, equity));
    const sign = decCmp(r, "0");
    if (sign === 0) {
      streakSign = 0;
      streak = 0;
      continue;
    }
    streak = sign === streakSign ? streak + 1 : 1;
    streakSign = sign;
    if (sign > 0) longestWin = Math.max(longestWin, streak);
    else longestLoss = Math.max(longestLoss, streak);
  }

  const sumLosses = decSum(losses);
  const grossReturns = completed.map(trade => trade.grossReturn as string);
  const grossWins = grossReturns.filter(r => decCmp(r, "0") > 0);
  const grossLosses = grossReturns.filter(r => decCmp(r, "0") < 0);
  const sumGrossLosses = decSum(grossLosses);
  const rValues = completed.map(rMultiple).filter((r): r is string => r !== null);
  const reasonCount = (test: (reason: string) => boolean): number => completed.filter(t => test(t.exitReason ?? "")).length;
  const initialStop = reasonCount(r => r === "initial_stop_hit");
  const trailingStop = reasonCount(r => r === "trailing_stop_hit");
  const ruleExit = completed.filter(t => t.lifecycleState === "exited").length;
  const sumOrNull = (field: "fees" | "spreadCost" | "slippageCost" | "fundingCost"): string | null => {
    const values = completed.map(trade => costReturn(trade, field));
    return values.length > 0 && values.every(v => v !== null) ? decSum(values as string[]) : null;
  };
  const holding = completed.map(trade => trade.holdingMs as number);
  const totalHolding = trades.filter(t => t.status !== "not_filled").reduce((acc, t) => acc + (t.holdingMs ?? 0), 0);
  const open = trades.filter(trade => trade.status === "open");
  const openNet = open.map(trade => trade.unrealizedNetPnl);

  return {
    metricVersion: METRIC_DEFINITION_VERSION,
    basis,
    signals: trades.length,
    notFilled: trades.filter(trade => trade.status === "not_filled").length,
    open: open.length,
    completed: completed.length,
    wins: wins.length,
    losses: losses.length,
    breakeven: returns.length - wins.length - losses.length,
    winRate: completed.length === 0 ? null : decRatio(String(wins.length), String(completed.length)),
    avgWin: mean(wins),
    avgLoss: mean(losses),
    expectancy: basis === "net" ? mean(returns) : null,
    profitFactor: basis !== "net" || losses.length === 0 || decCmp(sumLosses, "0") === 0 ? null : decRatio(decSum(wins), decSub("0", sumLosses)),
    grossExpectancy: mean(grossReturns),
    grossProfitFactor: grossLosses.length === 0 || decCmp(sumGrossLosses, "0") === 0 ? null : decRatio(decSum(grossWins), decSub("0", sumGrossLosses)),
    currentStreak: streakSign * streak,
    averageR: mean(rValues),
    exitReasons: { initialStop, trailingStop, ruleExit, other: completed.length - initialStop - trailingStop - ruleExit },
    netCompleteness: {
      complete: trades.filter(t => t.netCompleteness === "complete").length,
      costsMissing: trades.filter(t => t.netCompleteness === "costs_missing").length,
      fundingMissing: trades.filter(t => t.netCompleteness === "funding_missing").length
    },
    grossReturnSum: decSum(completed.map(trade => trade.grossReturn as string)),
    netReturnSum: basis === "net" ? decSum(completed.map(trade => trade.netReturn as string)) : null,
    maxDrawdown,
    longestWinningStreak: longestWin,
    longestLosingStreak: longestLoss,
    avgHoldingMs: holding.length === 0 ? null : Math.round(holding.reduce((a, b) => a + b, 0) / holding.length),
    positionTimeFraction: decDiv(String(totalHolding), String(periodEndMs - periodStartMs), 12, "half_even"),
    roundTrips: completed.length,
    feeReturnSum: sumOrNull("fees"),
    spreadReturnSum: sumOrNull("spreadCost"),
    slippageReturnSum: sumOrNull("slippageCost"),
    fundingReturnSum: sumOrNull("fundingCost"),
    fundingStatus: [...new Set(trades.map(trade => trade.fundingStatus))].sort(),
    openUnrealizedGrossPnlSum: decSum(open.map(trade => trade.unrealizedGrossPnl ?? "0")),
    openUnrealizedNetPnlSum: openNet.every(v => v !== null) ? decSum(openNet as string[]) : null,
    sampleAdequacy: completed.length < 30 ? "statistically_insufficient" : completed.length < 100 ? "small_sample" : "research_sample",
    periodStartMs,
    periodEndMs
  };
}

/** Gross R-multiple of a closed trade on its closed quantity; null when risk per unit is not positive. */
export function rMultiple(trade: SimulatedTrade): string | null {
  if (trade.status !== "closed" || trade.entryReferencePrice === null) return null;
  const risk = decSub(trade.entryReferencePrice, trade.initialStopPrice);
  if (decCmp(risk, "0") <= 0 || decCmp(trade.closedQuantity, "0") <= 0) return null;
  return decRatio(trade.realizedGrossPnl, decMul(risk, trade.closedQuantity));
}

export interface GroupKey {
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly period: string;
}

/** Aggregate by strategy/version/venue/product/symbol/timeframe/period. Never pools different keys. */
export function summarizeByGroup(
  trades: readonly SimulatedTrade[],
  periodOf: (trade: SimulatedTrade) => { label: string; startMs: number; endMs: number }
): readonly { key: GroupKey; summary: MetricsSummary }[] {
  const groups = new Map<string, { key: GroupKey; trades: SimulatedTrade[]; startMs: number; endMs: number }>();
  for (const trade of trades) {
    const period = periodOf(trade);
    const key: GroupKey = {
      strategyId: trade.strategyId, strategyVersion: trade.strategyVersion, venue: trade.venue,
      productType: trade.productType, symbol: trade.symbol, timeframe: trade.timeframe, period: period.label
    };
    const id = JSON.stringify(key);
    const group = groups.get(id) ?? { key, trades: [], startMs: period.startMs, endMs: period.endMs };
    group.trades.push(trade);
    groups.set(id, group);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([, group]) => ({ key: group.key, summary: summarizeTrades(group.trades, group.startMs, group.endMs) }));
}

/** UTC calendar-year period of a trade's issuance. */
export function calendarYearPeriod(trade: SimulatedTrade): { label: string; startMs: number; endMs: number } {
  const year = new Date(trade.issuedAtMs).getUTCFullYear();
  return { label: String(year), startMs: Date.UTC(year, 0, 1), endMs: Date.UTC(year + 1, 0, 1) };
}

/** Recompute group totals from the trades and assert they match the summary. */
export function reconcileSummary(summary: MetricsSummary, trades: readonly SimulatedTrade[]): void {
  const closed = trades.filter(trade => trade.status === "closed");
  if (summary.completed !== closed.length) throw new Error("Completed count does not reconcile.");
  if (summary.signals !== trades.length) throw new Error("Signal count does not reconcile.");
  if (summary.wins + summary.losses + summary.breakeven !== summary.completed) throw new Error("Outcome counts do not reconcile.");
  if (decCmp(summary.grossReturnSum, decSum(closed.map(trade => trade.grossReturn as string))) !== 0) throw new Error("Gross return sum does not reconcile.");
  if (summary.netReturnSum !== null && decCmp(summary.netReturnSum, decSum(closed.map(trade => trade.netReturn as string))) !== 0) {
    throw new Error("Net return sum does not reconcile.");
  }
}

export type { DecimalString };
