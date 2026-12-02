import {
  SIGNAL_LIFECYCLE_VERSION,
  decCmp,
  decRatio,
  decSub,
  decSum,
  replaySignalLifecycle,
  type Candle,
  type SignalEvent,
  type SignalIssuance
} from "@vie-mavi/domain";
import {
  METRIC_DEFINITION_VERSION,
  buildSimulatedTrade,
  hashObject,
  reconcileTrade,
  summarizeTrades,
  type CostModel,
  type FundingSource,
  type MetricsSummary,
  type SimulatedTrade
} from "@vie-mavi/research";
import { drawdownOf, inputHashOf, runBenchmarkPortfolio, type CandidateDataClass, type PortfolioCandidate, type PortfolioResult } from "./engine.js";
import type { MarginTierTable } from "./margin.js";
import { PERIOD_CALENDAR_VERSION, type Period } from "./periods.js";
import { REPORTING_MODEL_VERSION, type BenchmarkPolicy, type RunMode } from "./policy.js";
import { OUTCOME_DEFINITION_VERSION, outcomeStats, sampleAdequacy, type OutcomeStats } from "./stats.js";

/**
 * Immutable, reconcilable period report (vie-reports-v1). One report covers
 * one UTC period and one record scope. Two views are always kept apart:
 *  - independent: every signal evaluated in isolation (per-signal ledger);
 *  - portfolio: the constrained benchmark portfolio (or "not_configured").
 * The cutoff is min(period end, asOf); a report generated before the period
 * ends is marked partial. Open positions are marked at the cutoff and their
 * unrealized P&L is reported separately from realized results.
 */
export const SHADOW_LABEL = "SHADOW / SIMULATED — NOT LIVE TRADING PERFORMANCE";

/** Expiry reasons that mean the entry could not be executed (counted as "missed", not "expired"). */
export const MISSED_ENTRY_REASONS: ReadonlySet<string> = new Set(["entry_candle_unavailable_data_gap"]);

export interface ReportSignalSource {
  readonly issuance: SignalIssuance;
  readonly events: readonly SignalEvent[];
  readonly recordClass: "forward_shadow" | "backtest";
  readonly dataClass: CandidateDataClass;
  readonly seriesKey: string;
}

export interface SuppressedEvaluation {
  readonly atMs: number;
  readonly seriesKey: string;
  /** e.g. data_stale, data_unavailable, data_invalid, not_ready, data_gap, blocked */
  readonly status: string;
}

export interface ReportInput {
  readonly scope: "forward_shadow" | "backtest";
  readonly period: Period;
  readonly asOfMs: number;
  readonly signals: readonly ReportSignalSource[];
  readonly suppressed: readonly SuppressedEvaluation[];
  readonly candlesBySeries: ReadonlyMap<string, readonly Candle[]>;
  /** Cost model per series for the per-signal view; null = gross only. */
  readonly costFor: (seriesKey: string) => CostModel | null;
  readonly fundingFor: (seriesKey: string) => FundingSource;
  readonly fillModelVersion: string;
  readonly simulationVersion: string;
  readonly portfolio: {
    readonly policy: BenchmarkPolicy;
    readonly mode: RunMode;
    readonly marginTables: readonly MarginTierTable[];
    readonly fundingBySeries: ReadonlyMap<string, FundingSource>;
  } | null;
}

export interface Funnel {
  readonly observations: null;
  readonly developing: null;
  readonly notProducedByStrategies: readonly string[];
  readonly qualified: number;
  readonly pendingEntry: number;
  readonly triggered: number;
  readonly missed: number;
  readonly noFill: number;
  readonly expired: number;
  readonly invalidated: number;
  readonly cancelled: number;
  readonly openAtCutoff: number;
  readonly closedInPeriod: number;
  readonly suppressedOrRejected: Readonly<Record<string, number>>;
  readonly portfolioPartiallyFilled: number | null;
  readonly portfolioSkipped: number | null;
}

export interface IndependentView {
  readonly basis: MetricsSummary["basis"];
  readonly metrics: MetricsSummary;
  readonly realizedGrossPnl: string;
  readonly realizedNetPnl: string | null;
  readonly unrealizedGrossPnl: string;
  readonly unrealizedNetPnl: string | null;
  readonly netCompleteness: MetricsSummary["netCompleteness"];
  readonly reconciliation: { readonly tradeCount: number; readonly tradesHash: string; readonly grossReturnSum: string; readonly netReturnSum: string | null };
}

export type PortfolioView =
  | { readonly status: "not_configured" | "not_applicable"; readonly detail: readonly string[]; readonly policyId: string | null; readonly policyVersion: string | null }
  | {
    readonly status: "completed";
    readonly mode: RunMode;
    readonly policyId: string;
    readonly policyVersion: string;
    readonly policyHash: string;
    readonly currency: string | null;
    readonly runInputHash: string;
    readonly runResultHash: string;
    readonly equityAtPeriodStart: string;
    readonly equityAtCutoff: string;
    readonly periodReturn: string | null;
    readonly realizedGrossPnl: string;
    readonly realizedNetPnl: string;
    readonly unrealizedGrossPnlAtCutoff: string;
    readonly unrealizedNetPnlAtCutoff: string;
    readonly fees: string;
    readonly spreadCost: string;
    readonly slippageCost: string;
    readonly fundingCost: string;
    readonly marginReservedAtCutoff: string;
    readonly marginReservedInPeriod: string;
    readonly marginReleasedInPeriod: string;
    readonly grossExposureAtCutoff: string;
    readonly openPositionsAtCutoff: number;
    readonly closedInPeriod: number;
    readonly admittedInPeriod: number;
    readonly rejectedInPeriod: Readonly<Record<string, number>>;
    readonly outcomes: OutcomeStats;
    readonly maxDrawdownInPeriod: string | null;
    readonly peakEquityInPeriod: string;
    readonly troughEquityInPeriod: string;
    readonly equityCurve: readonly { readonly atMs: number; readonly equity: string }[];
    readonly sampleAdequacy: ReturnType<typeof sampleAdequacy>;
  };

export interface ReportContent {
  readonly reportVersion: string;
  readonly label: string;
  readonly scope: "forward_shadow" | "backtest";
  readonly period: Period;
  readonly cutoffMs: number;
  readonly asOfMs: number;
  readonly partial: boolean;
  readonly dataClasses: readonly CandidateDataClass[];
  readonly versions: Readonly<Record<string, string>>;
  readonly funnel: Funnel;
  readonly independent: IndependentView;
  readonly portfolio: PortfolioView;
  readonly limitations: readonly string[];
  readonly sampleAdequacy: ReturnType<typeof sampleAdequacy>;
}

export interface BuiltReport {
  readonly content: ReportContent;
  readonly inputHash: string;
  readonly contentHash: string;
  readonly trades: readonly SimulatedTrade[];
  readonly portfolioRun: PortfolioResult | null;
}

/** Lifecycle view as of the cutoff: only events that had happened by then (strictly before it when exclusive). */
function tradeAsOf(source: ReportSignalSource, cutoffMs: number, input: ReportInput, inclusive: boolean): SimulatedTrade {
  const events = source.events.filter(e => (inclusive ? e.occurredAtMs <= cutoffMs : e.occurredAtMs < cutoffMs));
  const view = replaySignalLifecycle(source.issuance, events);
  const trade = buildSimulatedTrade({
    runId: "report:" + source.seriesKey,
    view,
    costs: input.costFor(source.seriesKey),
    funding: input.fundingFor(source.seriesKey),
    fillModelVersion: input.fillModelVersion,
    candles: input.candlesBySeries.get(source.seriesKey) ?? [],
    cutoffMs
  });
  reconcileTrade(trade);
  return trade;
}

export function buildPeriodReport(input: ReportInput): BuiltReport {
  const { period } = input;
  const cutoffMs = Math.min(period.endMs, input.asOfMs);
  if (cutoffMs <= period.startMs) throw new RangeError("Report cutoff precedes the period start.");
  // Complete period: events strictly before the end (an event at the boundary belongs to the next period).
  const inclusive = cutoffMs < period.endMs;
  const sourcesAt = (atMs: number, incl: boolean): ReportSignalSource[] => input.signals
    .filter(s => s.recordClass === input.scope && (incl ? s.issuance.issuedAtMs <= atMs : s.issuance.issuedAtMs < atMs))
    .sort((a, b) => a.issuance.issuedAtMs - b.issuance.issuedAtMs || a.issuance.signalId.localeCompare(b.issuance.signalId));
  const sources = sourcesAt(cutoffMs, inclusive);
  const trades = sources.map(s => tradeAsOf(s, cutoffMs, input, inclusive));
  const inPeriod = (ms: number | null): boolean => ms !== null && withinReport(ms, period, cutoffMs);

  // ---------------- funnel ----------------
  const issuedInPeriod = trades.filter(t => inPeriod(t.issuedAtMs));
  const terminal = (t: SimulatedTrade, state: string): boolean => t.lifecycleState === state;
  const expiredAll = issuedInPeriod.filter(t => terminal(t, "expired"));
  const missed = expiredAll.filter(t => MISSED_ENTRY_REASONS.has(t.exitReason ?? ""));
  const closedInPeriod = trades.filter(t => t.status === "closed" && inPeriod(exitTime(t)));
  const openAtCutoff = trades.filter(t => t.status === "open");
  const suppressed: Record<string, number> = {};
  for (const item of input.suppressed) {
    if (withinReport(item.atMs, period, cutoffMs)) suppressed[item.status] = (suppressed[item.status] ?? 0) + 1;
  }

  // ---------------- independent view ----------------
  const metricTrades = [...closedInPeriod, ...openAtCutoff];
  const metrics = summarizeTrades(metricTrades, period.startMs, cutoffMs);
  const closedNet = closedInPeriod.map(t => t.realizedNetPnl);
  const openNet = openAtCutoff.map(t => t.unrealizedNetPnl);
  const independent: IndependentView = {
    basis: metrics.basis,
    metrics,
    realizedGrossPnl: decSum(closedInPeriod.map(t => t.realizedGrossPnl)),
    realizedNetPnl: closedNet.every(v => v !== null) ? decSum(closedNet as string[]) : null,
    unrealizedGrossPnl: decSum(openAtCutoff.map(t => t.unrealizedGrossPnl ?? "0")),
    unrealizedNetPnl: openNet.every(v => v !== null) ? decSum(openNet as string[]) : null,
    netCompleteness: metrics.netCompleteness,
    reconciliation: {
      tradeCount: metricTrades.length,
      tradesHash: hashObject(metricTrades.map(t => [t.signalId, hashObject(t)])),
      grossReturnSum: decSum(closedInPeriod.map(t => t.grossReturn as string)),
      netReturnSum: metrics.basis === "net" ? decSum(closedInPeriod.map(t => t.netReturn as string)) : null
    }
  };

  // ---------------- portfolio view ----------------
  let portfolioRun: PortfolioResult | null = null;
  let portfolio: PortfolioView;
  if (input.portfolio === null) {
    portfolio = { status: "not_applicable", detail: ["no_benchmark_policy_selected"], policyId: null, policyVersion: null };
  } else {
    const candidates: PortfolioCandidate[] = sources.map((s, i) => ({
      signalId: s.issuance.signalId, seriesKey: s.seriesKey, recordClass: s.recordClass, dataClass: s.dataClass, trade: trades[i]!
    }));
    const runAt = (atMs: number, incl: boolean, list: readonly PortfolioCandidate[], key: string): PortfolioResult => runBenchmarkPortfolio({
      runKey: key,
      policy: input.portfolio!.policy,
      mode: input.portfolio!.mode,
      candidates: list,
      candlesBySeries: input.candlesBySeries,
      marginTables: input.portfolio!.marginTables,
      fundingBySeries: input.portfolio!.fundingBySeries,
      cutoffMs: atMs,
      cutoffInclusive: incl
    });
    // The run key identifies policy version and mode: different policies for the same period never collide.
    const policyTag = input.portfolio.policy.policyId + "@" + input.portfolio.policy.version + ":" + input.portfolio.mode;
    portfolioRun = runAt(cutoffMs, inclusive, candidates, "report:" + input.scope + ":" + period.kind + ":" + period.label + ":" + cutoffMs + ":" + policyTag);
    // Opening equity: the same exclusive-cutoff valuation a preceding complete period closes with.
    const opening = sourcesAt(period.startMs, false).map(s => ({
      signalId: s.issuance.signalId, seriesKey: s.seriesKey, recordClass: s.recordClass, dataClass: s.dataClass, trade: tradeAsOf(s, period.startMs, input, false)
    }));
    const openingRun = runAt(period.startMs, false, opening, "report-opening:" + input.scope + ":" + period.kind + ":" + period.label + ":" + policyTag);
    const openingEquity = openingRun.status === "completed" && openingRun.summary !== null ? openingRun.summary.endingEquity : null;
    portfolio = portfolioView(portfolioRun, period, cutoffMs, openingEquity);
  }

  const portfolioDecisionsInPeriod = portfolioRun?.status === "completed"
    ? portfolioRun.candidates.filter(c => withinReport(c.atMs, period, cutoffMs))
    : null;
  const funnel: Funnel = {
    observations: null,
    developing: null,
    notProducedByStrategies: ["observation", "developing"],
    qualified: issuedInPeriod.length,
    pendingEntry: issuedInPeriod.filter(t => terminal(t, "qualified")).length,
    triggered: issuedInPeriod.filter(t => t.entryAtMs !== null).length,
    missed: missed.length,
    noFill: 0,
    expired: expiredAll.length - missed.length,
    invalidated: issuedInPeriod.filter(t => terminal(t, "invalidated")).length,
    cancelled: issuedInPeriod.filter(t => terminal(t, "cancelled")).length,
    openAtCutoff: openAtCutoff.length,
    closedInPeriod: closedInPeriod.length,
    suppressedOrRejected: suppressed,
    portfolioPartiallyFilled: portfolioDecisionsInPeriod === null ? null
      : portfolioDecisionsInPeriod.filter(c => c.outcome.decision === "admitted" && c.outcome.partialFill).length,
    portfolioSkipped: portfolioDecisionsInPeriod === null ? null : portfolioDecisionsInPeriod.filter(c => c.outcome.decision === "rejected").length
  };

  const dataClasses = [...new Set(sources.map(s => s.dataClass))].sort();
  const limitations = [
    "shadow_simulated_not_live",
    "candle_fill_model_approximate",
    "no_order_book_depth_or_market_impact",
    ...(metrics.basis === "gross_only" ? ["net_unavailable_gross_only"] : []),
    ...(metrics.netCompleteness.fundingMissing > 0 ? ["perpetual_funding_unavailable"] : []),
    ...(cutoffMs < period.endMs ? ["partial_period"] : []),
    ...(dataClasses.some(c => c !== "exchange") ? ["synthetic_or_imported_data_not_exchange_track_record"] : []),
    ...(portfolio.status !== "completed" ? ["benchmark_portfolio_" + portfolio.status] : []),
    ...(portfolioRun?.mode === "test" ? ["test_only_benchmark_policy"] : [])
  ];
  const content: ReportContent = {
    reportVersion: REPORTING_MODEL_VERSION,
    label: SHADOW_LABEL,
    scope: input.scope,
    period,
    cutoffMs,
    asOfMs: input.asOfMs,
    partial: cutoffMs < period.endMs,
    dataClasses,
    versions: {
      reporting: REPORTING_MODEL_VERSION,
      periods: PERIOD_CALENDAR_VERSION,
      metrics: METRIC_DEFINITION_VERSION,
      outcomes: OUTCOME_DEFINITION_VERSION,
      lifecycle: SIGNAL_LIFECYCLE_VERSION,
      simulation: input.simulationVersion,
      fillModel: input.fillModelVersion,
      ...(portfolioRun === null ? {} : { portfolioEngine: portfolioRun.engineVersion, admissionOrdering: portfolioRun.admissionOrdering, policy: portfolioRun.policyId + "@" + portfolioRun.policyVersion })
    },
    funnel,
    independent,
    portfolio,
    limitations,
    sampleAdequacy: sampleAdequacy(closedInPeriod.length)
  };
  const inputHash = hashObject({
    scope: input.scope,
    period,
    cutoffMs,
    signals: sources.map(s => [s.issuance.signalId, hashObject(s.issuance), hashObject(s.events.filter(e => (inclusive ? e.occurredAtMs <= cutoffMs : e.occurredAtMs < cutoffMs)))]),
    suppressed: input.suppressed.filter(i => withinReport(i.atMs, period, cutoffMs)),
    candles: [...input.candlesBySeries.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([k, c]) => [k, hashObject(c.filter(x => x.closeTimeMs <= cutoffMs).map(x => [x.openTimeMs, x.open, x.high, x.low, x.close, x.baseVolume]))]),
    costs: [...new Set(sources.map(s => s.seriesKey))].sort().map(k => [k, input.costFor(k), input.fundingFor(k)]),
    versions: content.versions,
    portfolio: portfolioRun === null ? null : portfolioRun.inputHash
  });
  return { content, inputHash, contentHash: hashObject(content), trades, portfolioRun };
}

/**
 * One boundary rule for every view: [start, end) for a complete period; for a
 * partial period, [start, cutoff] (an event at the cutoff instant has happened).
 * Adjacent complete periods therefore never double-count an event.
 */
export function withinReport(ms: number, period: Period, cutoffMs: number): boolean {
  if (ms < period.startMs) return false;
  return cutoffMs >= period.endMs ? ms < period.endMs : ms <= cutoffMs;
}

function exitTime(trade: SimulatedTrade): number | null {
  return trade.legs.at(-1)?.atMs ?? null;
}

function portfolioView(run: PortfolioResult, period: Period, cutoffMs: number, openingEquity: string | null): PortfolioView {
  if (run.status !== "completed" || run.summary === null) {
    return { status: "not_configured", detail: run.statusDetail, policyId: run.policyId, policyVersion: run.policyVersion };
  }
  const start = run.summary.startingCapital as string;
  const equityAt = (ms: number): string => {
    let equity = start;
    for (const v of run.valuations) if (v.atMs <= ms) equity = v.equity;
    return equity;
  };
  const startEquity = openingEquity ?? equityAt(period.startMs - 1);
  const endValuation = [...run.valuations].reverse().find(v => v.atMs <= cutoffMs);
  const endEquity = endValuation?.equity ?? start;
  const inRange = (ms: number): boolean => withinReport(ms, period, cutoffMs);
  const ledger = run.ledger.filter(l => inRange(l.atMs));
  const costEvents = run.events.filter(e => e.type === "costs_allocated" && inRange(e.atMs));
  const closed = run.positions.filter(p => p.status === "closed" && p.closedAtMs !== null && inRange(p.closedAtMs))
    .sort((a, b) => (a.closedAtMs as number) - (b.closedAtMs as number) || a.positionNo - b.positionNo);
  const curve = [{ atMs: period.startMs, equity: startEquity }, ...run.valuations.filter(v => v.atMs > period.startMs && v.atMs <= cutoffMs).map(v => ({ atMs: v.atMs, equity: v.equity }))];
  // The curve includes the valuation AT the cutoff (period end) as the closing equity.
  const dd = drawdownOf(curve.map(p => p.equity));
  const decisions = run.candidates.filter(c => inRange(c.atMs));
  const rejected: Record<string, number> = {};
  for (const d of decisions) if (d.outcome.decision === "rejected") rejected[d.outcome.reason] = (rejected[d.outcome.reason] ?? 0) + 1;
  const sumPayload = (field: string): string => decSum(costEvents.map(e => String(e.payload[field] ?? "0")));
  return {
    status: "completed",
    mode: run.mode,
    policyId: run.policyId,
    policyVersion: run.policyVersion,
    policyHash: run.policyHash,
    currency: run.summary.currency,
    runInputHash: run.inputHash,
    runResultHash: run.resultHash,
    equityAtPeriodStart: startEquity,
    equityAtCutoff: endEquity,
    periodReturn: decCmp(startEquity, "0") > 0 ? decRatio(decSub(endEquity, startEquity), startEquity) : null,
    realizedGrossPnl: decSum(ledger.map(l => l.realizedGrossDelta)),
    realizedNetPnl: decSum(ledger.map(l => l.realizedNetDelta)),
    unrealizedGrossPnlAtCutoff: endValuation?.unrealizedGrossPnl ?? "0",
    unrealizedNetPnlAtCutoff: endValuation?.unrealizedNetPnl ?? "0",
    fees: sumPayload("fee"),
    spreadCost: sumPayload("spreadCost"),
    slippageCost: sumPayload("slippageCost"),
    fundingCost: decSum(ledger.filter(l => l.kind === "funding").map(l => l.openFundingDelta)),
    marginReservedAtCutoff: endValuation?.reservedMargin ?? "0",
    marginReservedInPeriod: decSum(ledger.filter(l => l.kind === "margin_reserve").map(l => l.reservedMarginDelta)),
    marginReleasedInPeriod: decSub("0", decSum(ledger.filter(l => l.kind === "margin_release").map(l => l.reservedMarginDelta))),
    grossExposureAtCutoff: endValuation?.grossExposure ?? "0",
    openPositionsAtCutoff: endValuation?.openPositions ?? 0,
    closedInPeriod: closed.length,
    admittedInPeriod: decisions.filter(d => d.outcome.decision === "admitted").length,
    rejectedInPeriod: rejected,
    outcomes: outcomeStats(closed.map(p => p.netReturn as string), closed.map(p => p.realizedNetPnl), closed.map(p => p.rMultiple)),
    maxDrawdownInPeriod: dd.maxDrawdown,
    peakEquityInPeriod: dd.peak,
    troughEquityInPeriod: dd.trough,
    equityCurve: curve,
    sampleAdequacy: sampleAdequacy(closed.length)
  };
}

export { inputHashOf };
