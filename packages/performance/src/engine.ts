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
  type ProductType,
  type Venue
} from "@vie-mavi/domain";
import { hashObject, simulateFill, type CostModel, type FundingSource, type SimulatedTrade } from "@vie-mavi/research";
import { costModelFor } from "./execution.js";
import { assessMargin, assignLeverage, findMarginTable, type MarginAssessment, type MarginTierTable } from "./margin.js";
import {
  ADMISSION_ORDERING_VERSION,
  PORTFOLIO_ENGINE_VERSION,
  policyHash,
  policyReadiness,
  type BenchmarkPolicy,
  type RunMode
} from "./policy.js";
import { outcomeStats, sampleAdequacy, type OutcomeStats } from "./stats.js";

/**
 * Constrained benchmark portfolio (VIE-004). Every eligible bot signal
 * competes for ONE finite pool of virtual capital, margin, position slots and
 * exposure under one versioned policy, processed in deterministic time order.
 *
 * It is independent of the per-signal ledger: it consumes each signal's
 * lifecycle legs (reference prices and times, which do not depend on costs)
 * and re-prices fills with the policy's execution profile at the portfolio's
 * own position size. It never changes a signal or its per-signal simulation.
 *
 * Accounting identity (checked after every event, exactly):
 *   startingCapital + realizedNet
 *     = cash + reservedMargin + spotCostBasis + openEntryFees + openFunding
 * where openEntryFees/openFunding are costs already paid but not yet
 * allocated to a realized exit. Marked equity adds unrealized P&L at the
 * last candle close at or before the valuation time (no look-ahead).
 */

export type CandidateDataClass = "exchange" | "synthetic" | "local_import";

export interface PortfolioCandidate {
  readonly signalId: string;
  readonly seriesKey: string;
  readonly recordClass: "forward_shadow" | "backtest";
  readonly dataClass: CandidateDataClass;
  /** Per-signal simulation of the signal (normalised quantity); only its legs, times and reference prices are used. */
  readonly trade: SimulatedTrade;
}

export interface PortfolioInput {
  readonly runKey: string;
  readonly policy: BenchmarkPolicy;
  readonly mode: RunMode;
  readonly candidates: readonly PortfolioCandidate[];
  readonly candlesBySeries: ReadonlyMap<string, readonly Candle[]>;
  readonly marginTables: readonly MarginTierTable[];
  readonly fundingBySeries: ReadonlyMap<string, FundingSource>;
  readonly cutoffMs: number;
  /**
   * true (default): events AT the cutoff instant are included (state "as of"
   * the instant). false: only events strictly before the cutoff — used for
   * complete report periods [start, end), so an event at a period boundary
   * belongs to exactly one period. Marks always use closes at or before the
   * cutoff.
   */
  readonly cutoffInclusive?: boolean;
  /** Set when this run revises an earlier run for the same scope. */
  readonly supersedesRunKey?: string;
}

export type RejectionReason =
  | "policy_not_approved"
  | "unsupported_instrument"
  | "data_ineligible"
  | "costs_unavailable"
  | "funding_unavailable"
  | "liquidation_check_unavailable"
  | "leverage_exceeds_tier"
  | "liquidation_before_stop"
  | "risk_limit"
  | "position_size_below_minimum"
  | "insufficient_capital"
  | "margin_unavailable"
  | "concurrency_limit"
  | "gross_exposure_limit"
  | "net_exposure_limit"
  | "scope_exposure_limit"
  | "no_fill_liquidity"
  | "same_timestamp_capacity_conflict";

export const REJECTION_REASONS: readonly RejectionReason[] = [
  "policy_not_approved", "unsupported_instrument", "data_ineligible", "costs_unavailable", "funding_unavailable",
  "liquidation_check_unavailable", "leverage_exceeds_tier", "liquidation_before_stop", "risk_limit", "position_size_below_minimum",
  "insufficient_capital", "margin_unavailable", "concurrency_limit", "gross_exposure_limit", "net_exposure_limit",
  "scope_exposure_limit", "no_fill_liquidity", "same_timestamp_capacity_conflict"
];

/** Capacity limits: a candidate failing one of these only because of a same-timestamp admission gets same_timestamp_capacity_conflict. */
const CAPACITY_REASONS: ReadonlySet<RejectionReason> = new Set([
  "insufficient_capital", "margin_unavailable", "concurrency_limit", "gross_exposure_limit", "net_exposure_limit", "scope_exposure_limit"
]);

export type CandidateOutcome =
  | { readonly decision: "admitted"; readonly positionId: string; readonly partialFill: boolean }
  | { readonly decision: "rejected"; readonly reason: RejectionReason; readonly detail: Record<string, string | number | null> }
  | { readonly decision: "not_filled"; readonly lifecycleState: string; readonly reason: string | null };

export interface CandidateDecision {
  readonly candidateNo: number;
  readonly signalId: string;
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly symbol: string;
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly atMs: number;
  readonly outcome: CandidateOutcome;
}

export type PortfolioEventType =
  | "replay_revision"
  | "candidate_admitted"
  | "candidate_rejected"
  | "candidate_not_filled"
  | "position_opened"
  | "entry_partially_filled"
  | "entry_completed"
  | "costs_allocated"
  | "margin_reserved"
  | "margin_released"
  | "position_partially_exited"
  | "position_stopped"
  | "position_exited_rule"
  | "position_closed"
  | "funding_payment"
  | "funding_unavailable"
  | "mark_to_market";

export interface PortfolioEvent {
  readonly sequence: number;
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly type: PortfolioEventType;
  readonly atMs: number;
  readonly positionId: string | null;
  readonly signalId: string | null;
  readonly payload: Readonly<Record<string, string | number | boolean | null>>;
}

export type LedgerKind = "entry_fill" | "entry_fee" | "margin_reserve" | "exit_fill" | "exit_fee" | "margin_release" | "funding";

export interface LedgerEntry {
  readonly entryNo: number;
  readonly eventSequence: number;
  readonly positionId: string;
  readonly atMs: number;
  readonly kind: LedgerKind;
  readonly cashDelta: string;
  readonly reservedMarginDelta: string;
  readonly spotCostBasisDelta: string;
  readonly openEntryFeesDelta: string;
  readonly openFundingDelta: string;
  readonly realizedGrossDelta: string;
  readonly realizedNetDelta: string;
  readonly cashAfter: string;
  readonly reservedMarginAfter: string;
}

export interface PositionRecord {
  readonly positionId: string;
  readonly positionNo: number;
  readonly signalId: string;
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly symbol: string;
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly status: "open" | "closed";
  readonly exitReason: string | null;
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
  readonly leverage: string | null;
  readonly quantityRequested: string;
  readonly quantityFilled: string;
  readonly quantityClosed: string;
  readonly quantityRemaining: string;
  readonly entryReferencePrice: string;
  readonly entryFillPrice: string;
  readonly initialStopPrice: string;
  readonly entryNotional: string;
  readonly initialMargin: string | null;
  readonly liquidationPrice: string | null;
  readonly realizedGrossPnl: string;
  readonly realizedNetPnl: string;
  readonly fees: string;
  readonly spreadCost: string;
  readonly slippageCost: string;
  readonly fundingCost: string | null;
  readonly markPrice: string | null;
  readonly unrealizedGrossPnl: string | null;
  readonly unrealizedNetPnl: string | null;
  /** Net P&L of the closed quantity as a fraction of its entry notional (closed positions only). */
  readonly netReturn: string | null;
  readonly grossReturn: string | null;
  readonly rMultiple: string | null;
  readonly flags: readonly string[];
}

export interface Valuation {
  readonly atMs: number;
  readonly cash: string;
  readonly reservedMargin: string;
  readonly spotMarketValue: string;
  readonly unrealizedGrossPnl: string;
  readonly unrealizedNetPnl: string;
  readonly realizedNetPnl: string;
  readonly equity: string;
  readonly grossExposure: string;
  readonly netExposure: string;
  readonly openPositions: number;
}

export interface PortfolioSummary {
  readonly currency: string | null;
  readonly startingCapital: string | null;
  readonly endingEquity: string;
  readonly realizedGrossPnl: string;
  readonly realizedNetPnl: string;
  readonly unrealizedGrossPnl: string;
  readonly unrealizedNetPnl: string;
  readonly totalReturn: string | null;
  readonly fees: string;
  readonly spreadCost: string;
  readonly slippageCost: string;
  readonly fundingCost: string;
  readonly reservedMarginPeak: string;
  readonly grossExposurePeak: string;
  readonly candidates: number;
  readonly admitted: number;
  readonly rejected: number;
  readonly notFilled: number;
  readonly partiallyFilled: number;
  readonly rejectionsByReason: Readonly<Record<string, number>>;
  readonly openPositions: number;
  readonly closedPositions: number;
  /** Filled quantity / requested quantity over admitted positions. */
  readonly fillRate: string | null;
  readonly rejectionRate: string | null;
  readonly capacitySuppressionRate: string | null;
  readonly outcomes: OutcomeStats;
  readonly maxDrawdown: string | null;
  readonly peakEquity: string;
  readonly troughEquity: string;
  readonly recoveredFromMaxDrawdown: boolean | null;
  readonly sampleAdequacy: ReturnType<typeof sampleAdequacy>;
}

export interface PortfolioResult {
  readonly runKey: string;
  readonly engineVersion: string;
  readonly admissionOrdering: string;
  readonly policyId: string;
  readonly policyVersion: string;
  readonly policyHash: string;
  readonly mode: RunMode;
  readonly status: "completed" | "not_configured";
  readonly statusDetail: readonly string[];
  readonly cutoffMs: number;
  readonly cutoffInclusive: boolean;
  readonly inputHash: string;
  readonly dataClasses: readonly CandidateDataClass[];
  readonly approximate: true;
  readonly candidates: readonly CandidateDecision[];
  readonly positions: readonly PositionRecord[];
  readonly events: readonly PortfolioEvent[];
  readonly ledger: readonly LedgerEntry[];
  readonly valuations: readonly Valuation[];
  readonly summary: PortfolioSummary | null;
  readonly resultHash: string;
}

interface OpenPosition {
  readonly positionId: string;
  readonly positionNo: number;
  readonly candidate: PortfolioCandidate;
  readonly costs: CostModel;
  readonly leverage: string | null;
  readonly quantityRequested: string;
  readonly quantityFilled: string;
  readonly entryReferencePrice: string;
  readonly entryFillPrice: string;
  readonly entryNotional: string;
  readonly initialMargin: string | null;
  readonly liquidationPrice: string | null;
  readonly openedAtMs: number;
  remaining: string;
  closed: string;
  reservedMargin: string;
  spotCostBasis: string;
  openEntryFees: string;
  openFunding: string;
  realizedGross: string;
  realizedNet: string;
  fees: string;
  spreadCost: string;
  slippageCost: string;
  funding: string | null;
  exitReason: string | null;
  closedAtMs: number | null;
  readonly flags: Set<string>;
}

type TimelineItem =
  | { readonly kind: "funding"; readonly atMs: number; readonly order: 0; readonly candidate: PortfolioCandidate; readonly rate: string }
  | { readonly kind: "exit"; readonly atMs: number; readonly order: 1; readonly candidate: PortfolioCandidate; readonly legIndex: number }
  | { readonly kind: "not_filled"; readonly atMs: number; readonly order: 2; readonly candidate: PortfolioCandidate }
  | { readonly kind: "entry"; readonly atMs: number; readonly order: 3; readonly candidate: PortfolioCandidate }
  /** Mark-to-market valuation at a candle close while positions are open (equity curve, drawdown). */
  | { readonly kind: "valuation"; readonly atMs: number; readonly order: 4 };

function itemSortKey(item: TimelineItem): [number, number, number, string, number] {
  if (item.kind === "valuation") return [item.atMs, item.order, 0, "", 0];
  const issued = item.candidate.trade.issuedAtMs;
  const legIndex = item.kind === "exit" ? item.legIndex : 0;
  return [item.atMs, item.order, issued, item.candidate.signalId, legIndex];
}

function compareItems(a: TimelineItem, b: TimelineItem): number {
  const ka = itemSortKey(a);
  const kb = itemSortKey(b);
  for (let i = 0; i < ka.length; i += 1) {
    const x = ka[i]!;
    const y = kb[i]!;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

function candleContaining(candles: readonly Candle[] | undefined, atMs: number): Candle | null {
  if (candles === undefined) return null;
  return candles.find(c => c.openTimeMs <= atMs && atMs < c.closeTimeMs) ?? null;
}

/** Last close at or before t (never a candle that closes after t). */
function lastCloseAtOrBefore(candles: readonly Candle[] | undefined, atMs: number): string | null {
  if (candles === undefined) return null;
  for (let i = candles.length - 1; i >= 0; i -= 1) {
    if (candles[i]!.closeTimeMs <= atMs) return dec(candles[i]!.close);
  }
  return null;
}

const SHARE_SCALE = 40;

export function inputHashOf(input: PortfolioInput): string {
  return hashObject({
    engine: PORTFOLIO_ENGINE_VERSION,
    ordering: ADMISSION_ORDERING_VERSION,
    policy: policyHash(input.policy),
    mode: input.mode,
    cutoffMs: input.cutoffMs,
    candidates: [...input.candidates].sort((a, b) => a.signalId.localeCompare(b.signalId))
      .map(c => ({ signalId: c.signalId, seriesKey: c.seriesKey, recordClass: c.recordClass, dataClass: c.dataClass, trade: hashObject(c.trade) })),
    candles: [...input.candlesBySeries.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([key, candles]) => [key, hashObject(candles.map(c => [c.openTimeMs, c.open, c.high, c.low, c.close, c.baseVolume]))]),
    margin: [...input.marginTables].map(t => hashObject(t)).sort(),
    funding: [...input.fundingBySeries.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, f]) => [key, hashObject(f)]),
    supersedes: input.supersedesRunKey ?? null,
    cutoffInclusive: input.cutoffInclusive ?? true
  });
}

export function runBenchmarkPortfolio(input: PortfolioInput): PortfolioResult {
  const policy = input.policy;
  const readiness = policyReadiness(policy, input.mode);
  const inclusive = input.cutoffInclusive ?? true;
  const happened = (ms: number): boolean => (inclusive ? ms <= input.cutoffMs : ms < input.cutoffMs);
  const inputHash = inputHashOf(input);
  const seen = new Set<string>();
  const candidates = [...input.candidates]
    .filter(c => happened(c.trade.issuedAtMs))
    .filter(c => (seen.has(c.signalId) ? false : (seen.add(c.signalId), true))); // duplicate deliveries count once
  const events: PortfolioEvent[] = [];
  const ledger: LedgerEntry[] = [];
  const decisions: CandidateDecision[] = [];
  const valuations: Valuation[] = [];

  const emit = (type: PortfolioEventType, atMs: number, idempotencyKey: string, positionId: string | null, signalId: string | null, payload: PortfolioEvent["payload"]): number => {
    const sequence = events.length + 1;
    events.push({ sequence, eventId: "pe_" + hashObject([input.runKey, idempotencyKey]).slice(0, 32), idempotencyKey, type, atMs, positionId, signalId, payload });
    return sequence;
  };

  const decide = (candidate: PortfolioCandidate, atMs: number, outcome: CandidateOutcome): void => {
    const t = candidate.trade;
    decisions.push({
      candidateNo: decisions.length + 1, signalId: candidate.signalId, venue: t.venue as Venue, productType: t.productType as ProductType,
      symbol: t.symbol, strategyId: t.strategyId, strategyVersion: t.strategyVersion, atMs, outcome
    });
  };

  const finish = (status: PortfolioResult["status"], statusDetail: readonly string[], positions: PositionRecord[], summary: PortfolioSummary | null): PortfolioResult => {
    // A revision marker closes the stream (event times stay non-decreasing).
    if (input.supersedesRunKey !== undefined) {
      emit("replay_revision", Math.max(input.cutoffMs, events.at(-1)?.atMs ?? input.cutoffMs), "revision", null, null, { supersedesRunKey: input.supersedesRunKey });
    }
    const core = {
      runKey: input.runKey,
      engineVersion: PORTFOLIO_ENGINE_VERSION,
      admissionOrdering: ADMISSION_ORDERING_VERSION,
      policyId: policy.policyId,
      policyVersion: policy.version,
      policyHash: policyHash(policy),
      mode: input.mode,
      status,
      statusDetail,
      cutoffMs: input.cutoffMs,
      cutoffInclusive: inclusive,
      inputHash,
      dataClasses: [...new Set(candidates.map(c => c.dataClass))].sort(),
      approximate: true as const,
      candidates: decisions,
      positions,
      events,
      ledger,
      valuations,
      summary
    };
    return { ...core, resultHash: hashObject(core) };
  };

  // ------------------------------------------------------------------
  // Policy not runnable: no monetary accounting. Every candidate is still
  // recorded (funnel) with its reason; nothing is invented.
  // ------------------------------------------------------------------
  if (!readiness.runnable) {
    const eventTime = (c: PortfolioCandidate): number => (c.trade.status === "not_filled" ? c.trade.issuedAtMs : (c.trade.entryAtMs as number));
    const ordered = [...candidates].sort((a, b) => eventTime(a) - eventTime(b) || a.trade.issuedAtMs - b.trade.issuedAtMs || a.signalId.localeCompare(b.signalId));
    for (const candidate of ordered) {
      const t = candidate.trade;
      if (t.status === "not_filled") {
        decide(candidate, t.issuedAtMs, { decision: "not_filled", lifecycleState: t.lifecycleState, reason: t.exitReason });
        emit("candidate_not_filled", t.issuedAtMs, "not_filled:" + candidate.signalId, null, candidate.signalId, { lifecycleState: t.lifecycleState, reason: t.exitReason });
      } else {
        const detail = { policyStatus: readiness.status, missing: readiness.missing.join(",") };
        decide(candidate, t.entryAtMs as number, { decision: "rejected", reason: "policy_not_approved", detail });
        emit("candidate_rejected", t.entryAtMs as number, "admission:" + candidate.signalId, null, candidate.signalId, { reason: "policy_not_approved", ...detail });
      }
    }
    return finish("not_configured", [readiness.status, ...readiness.missing.map(m => "missing:" + m)], [], null);
  }

  // ------------------------------------------------------------------
  // Runnable policy: full accounting.
  // ------------------------------------------------------------------
  const startingCapital = policy.startingCapital as string;
  let cash: string = dec(startingCapital);
  let reservedMargin = "0";
  let realizedNetTotal = "0";
  let realizedGrossTotal = "0";
  let reservedPeak = "0";
  let grossExposurePeak = "0";
  const open = new Map<string, OpenPosition>();
  const all: OpenPosition[] = [];

  const timeline: TimelineItem[] = [];
  for (const candidate of candidates) {
    const t = candidate.trade;
    if (t.status === "not_filled") {
      timeline.push({ kind: "not_filled", atMs: t.issuedAtMs, order: 2, candidate });
      continue;
    }
    if (!happened(t.entryAtMs as number)) continue;
    timeline.push({ kind: "entry", atMs: t.entryAtMs as number, order: 3, candidate });
    t.legs.forEach((leg, legIndex) => {
      if (leg.kind !== "entry" && happened(leg.atMs)) timeline.push({ kind: "exit", atMs: leg.atMs, order: 1, candidate, legIndex });
    });
    // Funding applies to linear perpetuals only; a Spot series never accrues funding, whatever the input map says.
    const funding = t.productType === "linear_perpetual" ? input.fundingBySeries.get(candidate.seriesKey) : undefined;
    if (funding !== undefined && funding.status === "available") {
      const end = Math.min(input.cutoffMs, t.status === "closed" ? (t.legs.at(-1)?.atMs ?? input.cutoffMs) : input.cutoffMs);
      for (const rate of funding.rates) {
        if (rate.fundingTimeMs > (t.entryAtMs as number) && rate.fundingTimeMs <= end && happened(rate.fundingTimeMs)) {
          timeline.push({ kind: "funding", atMs: rate.fundingTimeMs, order: 0, candidate, rate: rate.rate });
        }
      }
    }
  }
  const firstEntry = timeline.filter(i => i.kind === "entry").reduce((min, i) => Math.min(min, i.atMs), Number.POSITIVE_INFINITY);
  const closeTimes = new Set<number>();
  for (const candles of input.candlesBySeries.values()) {
    for (const c of candles) if (c.closeTimeMs > firstEntry && c.closeTimeMs <= input.cutoffMs) closeTimes.add(c.closeTimeMs);
  }
  for (const atMs of closeTimes) timeline.push({ kind: "valuation", atMs, order: 4 });
  timeline.sort(compareItems);

  const capitalBasis = (): string => (policy.compounding === "compounding" ? decAdd(startingCapital, realizedNetTotal) : startingCapital);
  const openNotional = (filter: (p: OpenPosition) => boolean): string =>
    decSum([...open.values()].filter(filter).map(p => decMul(p.remaining, p.entryFillPrice)));

  const book = (position: OpenPosition, sequence: number, atMs: number, kind: LedgerKind, deltas: Partial<Record<"cash" | "reserved" | "costBasis" | "openFees" | "openFunding" | "realizedGross" | "realizedNet", string>>): void => {
    const d = { cash: "0", reserved: "0", costBasis: "0", openFees: "0", openFunding: "0", realizedGross: "0", realizedNet: "0", ...deltas };
    cash = decAdd(cash, d.cash);
    reservedMargin = decAdd(reservedMargin, d.reserved);
    position.reservedMargin = decAdd(position.reservedMargin, d.reserved);
    position.spotCostBasis = decAdd(position.spotCostBasis, d.costBasis);
    position.openEntryFees = decAdd(position.openEntryFees, d.openFees);
    position.openFunding = decAdd(position.openFunding, d.openFunding);
    realizedGrossTotal = decAdd(realizedGrossTotal, d.realizedGross);
    realizedNetTotal = decAdd(realizedNetTotal, d.realizedNet);
    reservedPeak = decMax(reservedPeak, reservedMargin);
    ledger.push({
      entryNo: ledger.length + 1, eventSequence: sequence, positionId: position.positionId, atMs, kind,
      cashDelta: d.cash, reservedMarginDelta: d.reserved, spotCostBasisDelta: d.costBasis, openEntryFeesDelta: d.openFees,
      openFundingDelta: d.openFunding, realizedGrossDelta: d.realizedGross, realizedNetDelta: d.realizedNet,
      cashAfter: cash, reservedMarginAfter: reservedMargin
    });
    assertIdentity();
  };

  const assertIdentity = (): void => {
    const rhs = decSum([cash, reservedMargin, ...all.flatMap(p => [p.spotCostBasis, p.openEntryFees, p.openFunding])]);
    const lhs = decAdd(startingCapital, realizedNetTotal);
    if (decCmp(lhs, rhs) !== 0) throw new Error("Portfolio accounting identity violated: " + lhs + " != " + rhs);
  };

  const value = (atMs: number): void => {
    let spotMarketValue = "0";
    let unrealizedGross = "0";
    let unrealizedNet = "0";
    let gross = "0";
    for (const p of open.values()) {
      const mark = lastCloseAtOrBefore(input.candlesBySeries.get(p.candidate.seriesKey), atMs) ?? p.entryFillPrice;
      const markValue = decMul(p.remaining, mark);
      gross = decAdd(gross, markValue);
      if (p.candidate.trade.productType === "spot") spotMarketValue = decAdd(spotMarketValue, markValue);
      unrealizedGross = decAdd(unrealizedGross, decMul(decSub(mark, p.entryReferencePrice), p.remaining));
      unrealizedNet = decAdd(unrealizedNet, decSub(decSub(decMul(decSub(mark, p.entryFillPrice), p.remaining), p.openEntryFees), p.openFunding));
    }
    const equity = decAdd(decAdd(startingCapital, realizedNetTotal), unrealizedNet);
    grossExposurePeak = decMax(grossExposurePeak, gross);
    const point: Valuation = {
      atMs, cash, reservedMargin, spotMarketValue, unrealizedGrossPnl: unrealizedGross, unrealizedNetPnl: unrealizedNet,
      realizedNetPnl: realizedNetTotal, equity, grossExposure: gross, netExposure: gross, openPositions: open.size
    };
    const last = valuations.at(-1);
    if (last !== undefined && last.atMs === atMs) valuations[valuations.length - 1] = point;
    else valuations.push(point);
  };

  /** Admission checks against the current state; returns the first failing reason or the sized position. */
  type Sized = { quantity: string; requestedQuantity: string; partial: boolean; notional: string; fee: string; spread: string; slippage: string; fillPrice: string; referencePrice: string; required: string; margin: MarginAssessment; leverage: string | null };
  const admissionCheck = (candidate: PortfolioCandidate): { ok: true; sized: Sized } | { ok: false; reason: RejectionReason; detail: Record<string, string | number | null> } => {
    const t = candidate.trade;
    const product = t.productType as ProductType;
    const venue = t.venue as Venue;
    if ((product === "spot" && !policy.products.spot) || (product === "linear_perpetual" && !policy.products.linearPerpetual)) {
      return { ok: false, reason: "unsupported_instrument", detail: { productType: product } };
    }
    if (t.entryReferencePrice === null || t.flags.includes("stop_monitoring_gap_unknown_hits") || t.flags.includes("open_trade_unmarked")) {
      return { ok: false, reason: "data_ineligible", detail: { flags: t.flags.join(",") } };
    }
    const costs = costModelFor(policy.execution, venue, product);
    if (costs === null) return { ok: false, reason: "costs_unavailable", detail: { venue, productType: product } };
    if (product === "linear_perpetual") {
      const funding = input.fundingBySeries.get(candidate.seriesKey);
      if (funding === undefined || funding.status !== "available") {
        return { ok: false, reason: "funding_unavailable", detail: { fundingStatus: funding?.status ?? "unavailable" } };
      }
    }
    const reference = t.entryReferencePrice;
    const perUnitFill = simulateFill(reference, "1", "buy", costs).fillPrice;
    const risk = decSub(perUnitFill, t.initialStopPrice);
    if (decCmp(risk, "0") <= 0) return { ok: false, reason: "risk_limit", detail: { note: "entry fill at or below initial stop" } };
    const basis = capitalBasis();
    const scale = policy.quantityScale as number;
    const sizing = policy.sizing!;
    let quantity = sizing.method === "fixed_fractional_risk"
      ? decDiv(decMul(basis, sizing.riskFraction), risk, scale, "floor")
      : decDiv(decMul(basis, sizing.notionalFraction), perUnitFill, scale, "floor");
    // Partial fill: bounded by a share of the fill candle's traded base volume.
    let partial = false;
    const requestedQuantity = quantity;
    const pf = policy.execution!.partialFill;
    if (pf.model === "candle_volume_participation_v1") {
      const candle = candleContaining(input.candlesBySeries.get(candidate.seriesKey), t.entryAtMs as number);
      if (candle === null) return { ok: false, reason: "data_ineligible", detail: { note: "fill candle unavailable" } };
      const cap = decDiv(decMul(candle.baseVolume, pf.maxParticipation), "1", scale, "floor");
      if (decCmp(quantity, cap) > 0) {
        quantity = cap;
        partial = true;
      }
      if (decCmp(quantity, "0") <= 0) return { ok: false, reason: "no_fill_liquidity", detail: { candleBaseVolume: candle.baseVolume } };
    }
    if (decCmp(quantity, "0") <= 0) return { ok: false, reason: "position_size_below_minimum", detail: { quantityScale: scale } };
    const cashRisk = decMul(quantity, risk);
    if (decCmp(cashRisk, decMul(basis, policy.maxRiskFractionPerPosition as string)) > 0) {
      return { ok: false, reason: "risk_limit", detail: { cashRisk, limit: decMul(basis, policy.maxRiskFractionPerPosition as string) } };
    }
    const fill = simulateFill(reference, quantity, "buy", costs);
    const notional = decMul(fill.fillPrice, quantity);
    const leverage = assignLeverage(product, policy);
    const margin = assessMargin({
      productType: product, table: findMarginTable(input.marginTables, venue, t.symbol, t.entryAtMs as number),
      leverage, entryPrice: fill.fillPrice, quantity, stopPrice: t.initialStopPrice
    });
    if (margin.status === "liquidation_check_unavailable") return { ok: false, reason: "liquidation_check_unavailable", detail: { why: margin.reason } };
    if (margin.status === "leverage_exceeds_tier") return { ok: false, reason: "leverage_exceeds_tier", detail: { maxLeverage: margin.maxLeverage } };
    if (margin.status === "liquidation_before_stop") return { ok: false, reason: "liquidation_before_stop", detail: { liquidationPrice: margin.liquidationPrice, stopPrice: margin.stopPrice } };
    if (open.size >= (policy.maxConcurrentPositions as number)) return { ok: false, reason: "concurrency_limit", detail: { open: open.size, limit: policy.maxConcurrentPositions } };
    const grossAfter = decAdd(openNotional(() => true), notional);
    if (decCmp(grossAfter, decMul(basis, policy.maxGrossExposureFraction as string)) > 0) {
      return { ok: false, reason: "gross_exposure_limit", detail: { grossAfter, limit: decMul(basis, policy.maxGrossExposureFraction as string) } };
    }
    // Long-only: net exposure = Σ long notional.
    if (decCmp(grossAfter, decMul(basis, policy.maxNetExposureFraction as string)) > 0) {
      return { ok: false, reason: "net_exposure_limit", detail: { netAfter: grossAfter, limit: decMul(basis, policy.maxNetExposureFraction as string) } };
    }
    for (const limit of policy.exposureLimits) {
      const inScope = (p: { venue: string; productType: string; symbol: string }): boolean =>
        limit.scope === "venue" ? p.venue === limit.key : limit.scope === "product_type" ? p.productType === limit.key : p.symbol === limit.key;
      if (!inScope(t)) continue;
      const scoped = decAdd(openNotional(p => inScope(p.candidate.trade)), notional);
      if (decCmp(scoped, decMul(basis, limit.maxFraction)) > 0) {
        return { ok: false, reason: "scope_exposure_limit", detail: { scope: limit.scope, key: limit.key, after: scoped } };
      }
    }
    const fee = fill.fee as string;
    const required = margin.status === "ok" ? decAdd(margin.initialMargin, fee) : decAdd(notional, fee);
    if (decCmp(required, cash) > 0) {
      return { ok: false, reason: product === "spot" ? "insufficient_capital" : "margin_unavailable", detail: { required, available: cash } };
    }
    return {
      ok: true,
      sized: {
        quantity, requestedQuantity, partial, notional, fee, spread: fill.spreadCost as string, slippage: fill.slippageCost as string,
        fillPrice: fill.fillPrice, referencePrice: fill.referencePrice, required, margin, leverage: margin.status === "ok" ? margin.leverage : null
      }
    };
  };

  let batchTime: number | null = null;
  let batchSnapshot: { cash: string; openSize: number } | null = null;

  for (const item of timeline) {
    if (item.kind === "valuation") {
      if (open.size > 0) value(item.atMs);
      continue;
    }
    const candidate = item.candidate;
    const t = candidate.trade;
    if (item.kind === "not_filled") {
      decide(candidate, item.atMs, { decision: "not_filled", lifecycleState: t.lifecycleState, reason: t.exitReason });
      emit("candidate_not_filled", item.atMs, "not_filled:" + candidate.signalId, null, candidate.signalId, { lifecycleState: t.lifecycleState, reason: t.exitReason });
      continue;
    }
    if (item.kind === "entry") {
      if (batchTime !== item.atMs) {
        batchTime = item.atMs;
        batchSnapshot = { cash, openSize: open.size };
      }
      const check = admissionCheck(candidate);
      if (!check.ok) {
        let reason = check.reason;
        const detail: Record<string, string | number | null> = { ...check.detail };
        // Would it have fitted against the state before this timestamp's admissions?
        if (CAPACITY_REASONS.has(reason) && batchSnapshot !== null && (batchSnapshot.openSize !== open.size || decCmp(batchSnapshot.cash, cash) !== 0)) {
          // Re-check against the pre-batch state, then restore the exact state (including map order).
          const savedOpen = [...open.entries()];
          const savedCash = cash;
          const admittedThisBatch = savedOpen.map(([, p]) => p).filter(p => p.openedAtMs === item.atMs);
          for (const p of admittedThisBatch) open.delete(p.positionId);
          cash = batchSnapshot.cash;
          const alone = admissionCheck(candidate);
          cash = savedCash;
          open.clear();
          for (const [k, v] of savedOpen) open.set(k, v);
          if (alone.ok) {
            detail["limit"] = reason;
            detail["competingAdmissions"] = admittedThisBatch.map(p => p.candidate.signalId).join(",");
            reason = "same_timestamp_capacity_conflict";
          }
        }
        decide(candidate, item.atMs, { decision: "rejected", reason, detail });
        emit("candidate_rejected", item.atMs, "admission:" + candidate.signalId, null, candidate.signalId, { reason, ...detail });
        continue;
      }
      const sized = check.sized;
      const positionId = "pos_" + hashObject([input.runKey, candidate.signalId]).slice(0, 24);
      const costs = costModelFor(policy.execution, t.venue as Venue, t.productType as ProductType)!;
      const position: OpenPosition = {
        positionId, positionNo: all.length + 1, candidate, costs, leverage: sized.leverage,
        quantityRequested: sized.requestedQuantity,
        quantityFilled: sized.quantity, entryReferencePrice: sized.referencePrice, entryFillPrice: sized.fillPrice,
        entryNotional: sized.notional, initialMargin: sized.margin.status === "ok" ? sized.margin.initialMargin : null,
        liquidationPrice: sized.margin.status === "ok" ? sized.margin.liquidationPrice : null,
        openedAtMs: item.atMs, remaining: sized.quantity, closed: "0", reservedMargin: "0", spotCostBasis: "0", openEntryFees: "0",
        openFunding: "0", realizedGross: "0", realizedNet: "0", fees: sized.fee, spreadCost: sized.spread, slippageCost: sized.slippage,
        funding: t.productType === "linear_perpetual" ? "0" : null, exitReason: null, closedAtMs: null,
        flags: new Set(["candle_fill_model_approximate", ...(sized.margin.status === "ok" && sized.margin.tableSourceKind === "test_fixture" ? ["margin_tiers_test_fixture"] : [])])
      };
      open.set(positionId, position);
      all.push(position);
      decide(candidate, item.atMs, { decision: "admitted", positionId, partialFill: sized.partial });
      emit("candidate_admitted", item.atMs, "admission:" + candidate.signalId, positionId, candidate.signalId, { quantity: sized.quantity, notional: sized.notional, leverage: sized.leverage });
      emit("position_opened", item.atMs, "opened:" + positionId, positionId, candidate.signalId, {
        venue: t.venue, productType: t.productType, symbol: t.symbol, referencePrice: sized.referencePrice, fillPrice: sized.fillPrice,
        initialStop: t.initialStopPrice, leverage: sized.leverage, liquidationPrice: position.liquidationPrice
      });
      const fillSeq = emit(sized.partial ? "entry_partially_filled" : "entry_completed", item.atMs, "entry_fill:" + positionId, positionId, candidate.signalId, {
        quantityRequested: position.quantityRequested, quantityFilled: sized.quantity, fillPrice: sized.fillPrice,
        unfilledQuantity: decSub(position.quantityRequested, sized.quantity), unfilledHandling: "cancelled_no_later_fill"
      });
      if (t.productType === "spot") book(position, fillSeq, item.atMs, "entry_fill", { cash: decSub("0", sized.notional), costBasis: sized.notional });
      const costSeq = emit("costs_allocated", item.atMs, "entry_costs:" + positionId, positionId, candidate.signalId, {
        leg: "entry", fee: sized.fee, spreadCost: sized.spread, slippageCost: sized.slippage, costModelVersion: costs.version
      });
      book(position, costSeq, item.atMs, "entry_fee", { cash: decSub("0", sized.fee), openFees: sized.fee });
      if (sized.margin.status === "ok") {
        const marginSeq = emit("margin_reserved", item.atMs, "margin_reserved:" + positionId, positionId, candidate.signalId, {
          initialMargin: sized.margin.initialMargin, leverage: sized.margin.leverage, maintenanceMargin: sized.margin.maintenanceMargin,
          marginTableVersion: sized.margin.tableVersion
        });
        book(position, marginSeq, item.atMs, "margin_reserve", { cash: decSub("0", sized.margin.initialMargin), reserved: sized.margin.initialMargin });
      }
      value(item.atMs);
      continue;
    }
    const position = [...open.values()].find(p => p.candidate.signalId === candidate.signalId);
    if (position === undefined) continue; // candidate was not admitted
    if (item.kind === "funding") {
      const price = candleContaining(input.candlesBySeries.get(candidate.seriesKey), item.atMs)?.open ?? null;
      if (price === null) {
        position.flags.add("funding_mark_price_unavailable");
        position.funding = null;
        emit("funding_unavailable", item.atMs, "funding:" + position.positionId + ":" + item.atMs, position.positionId, candidate.signalId, { reason: "funding_mark_price_unavailable" });
        continue;
      }
      const amount = decMul(decMul(item.rate, position.remaining), price);
      const seq = emit("funding_payment", item.atMs, "funding:" + position.positionId + ":" + item.atMs, position.positionId, candidate.signalId, { rate: item.rate, quantity: position.remaining, price, amount });
      position.funding = position.funding === null ? null : decAdd(position.funding, amount);
      book(position, seq, item.atMs, "funding", { cash: decSub("0", amount), openFunding: amount });
      value(item.atMs);
      continue;
    }
    // exit leg
    const leg = t.legs[item.legIndex]!;
    const final = leg.kind === "final_exit";
    // Partial exits keep the signal's exit fraction, rounded down to the policy quantity scale.
    const quantity = final ? position.remaining : decDiv(decMul(position.quantityFilled, leg.quantity), t.quantity, policy.quantityScale as number, "floor");
    if (decCmp(quantity, "0") <= 0) {
      position.flags.add("partial_exit_below_quantity_scale_skipped");
      continue;
    }
    const fill = simulateFill(leg.referencePrice, quantity, "sell", position.costs);
    const exitFee = fill.fee as string;
    const share = final ? null : decDiv(quantity, position.remaining, SHARE_SCALE, "truncate");
    const allocatedFees = final ? position.openEntryFees : decMul(position.openEntryFees, share as string);
    const allocatedFunding = position.openFunding; // funding accrued since the previous exit is realized with this exit
    const gross = decMul(decSub(leg.referencePrice, position.entryReferencePrice), quantity);
    const net = decSub(decSub(decSub(decMul(decSub(fill.fillPrice, position.entryFillPrice), quantity), exitFee), allocatedFees), allocatedFunding);
    const exitType: PortfolioEventType = !final ? "position_partially_exited" : t.lifecycleState === "stopped" ? "position_stopped" : "position_exited_rule";
    const exitSeq = emit(exitType, item.atMs, "exit:" + position.positionId + ":" + item.legIndex, position.positionId, candidate.signalId, {
      quantity, referencePrice: leg.referencePrice, fillPrice: fill.fillPrice, reason: final ? t.exitReason : "partial_exit",
      grossPnl: gross, netPnl: net, remainingAfter: decSub(position.remaining, quantity)
    });
    if (t.productType === "spot") {
      // Cost basis is remaining × entry fill exactly, so the released basis is exact (no share rounding).
      const basisReleased = decMul(position.entryFillPrice, quantity);
      book(position, exitSeq, item.atMs, "exit_fill", {
        cash: decMul(fill.fillPrice, quantity), costBasis: decSub("0", basisReleased),
        realizedGross: gross, realizedNet: decSub(decMul(fill.fillPrice, quantity), basisReleased)
      });
    } else {
      book(position, exitSeq, item.atMs, "exit_fill", {
        cash: decMul(decSub(fill.fillPrice, position.entryFillPrice), quantity), realizedGross: gross,
        realizedNet: decMul(decSub(fill.fillPrice, position.entryFillPrice), quantity)
      });
    }
    const costSeq = emit("costs_allocated", item.atMs, "exit_costs:" + position.positionId + ":" + item.legIndex, position.positionId, candidate.signalId, {
      leg: final ? "final_exit" : "partial_exit", fee: exitFee, spreadCost: fill.spreadCost, slippageCost: fill.slippageCost,
      allocatedEntryFees: allocatedFees, allocatedFunding
    });
    book(position, costSeq, item.atMs, "exit_fee", {
      cash: decSub("0", exitFee), openFees: decSub("0", allocatedFees), openFunding: decSub("0", allocatedFunding),
      realizedNet: decSub(decSub(decSub("0", exitFee), allocatedFees), allocatedFunding)
    });
    if (position.reservedMargin !== "0" && decCmp(position.reservedMargin, "0") !== 0) {
      const release = final ? position.reservedMargin : decMul(position.reservedMargin, share as string);
      const relSeq = emit("margin_released", item.atMs, "margin_released:" + position.positionId + ":" + item.legIndex, position.positionId, candidate.signalId, { released: release });
      book(position, relSeq, item.atMs, "margin_release", { cash: release, reserved: decSub("0", release) });
    }
    position.remaining = decSub(position.remaining, quantity);
    position.closed = decAdd(position.closed, quantity);
    position.realizedGross = decAdd(position.realizedGross, gross);
    position.realizedNet = decAdd(position.realizedNet, net);
    position.fees = decAdd(position.fees, exitFee);
    position.spreadCost = decAdd(position.spreadCost, fill.spreadCost as string);
    position.slippageCost = decAdd(position.slippageCost, fill.slippageCost as string);
    if (final) {
      position.exitReason = t.exitReason;
      position.closedAtMs = item.atMs;
      open.delete(position.positionId);
      emit("position_closed", item.atMs, "closed:" + position.positionId, position.positionId, candidate.signalId, {
        realizedGrossPnl: position.realizedGross, realizedNetPnl: position.realizedNet, exitReason: t.exitReason
      });
    }
    value(item.atMs);
  }

  // Mark open positions at the cutoff (last close at or before the cutoff).
  for (const p of [...open.values()].sort((a, b) => a.positionNo - b.positionNo)) {
    const mark = lastCloseAtOrBefore(input.candlesBySeries.get(p.candidate.seriesKey), input.cutoffMs);
    if (mark === null) p.flags.add("open_position_unmarked");
    emit("mark_to_market", input.cutoffMs, "mark:" + p.positionId + ":" + input.cutoffMs, p.positionId, p.candidate.signalId, {
      markPrice: mark, quantity: p.remaining,
      unrealizedGrossPnl: mark === null ? null : decMul(decSub(mark, p.entryReferencePrice), p.remaining),
      unrealizedNetPnl: mark === null ? null : decSub(decSub(decMul(decSub(mark, p.entryFillPrice), p.remaining), p.openEntryFees), p.openFunding),
      priceBasis: "candle_close"
    });
  }
  value(input.cutoffMs);

  const positions: PositionRecord[] = all.map(p => {
    const t = p.candidate.trade;
    const mark = p.closedAtMs === null ? lastCloseAtOrBefore(input.candlesBySeries.get(p.candidate.seriesKey), input.cutoffMs) : null;
    const closed = p.closedAtMs !== null;
    const risk = decSub(p.entryReferencePrice, t.initialStopPrice);
    return {
      positionId: p.positionId, positionNo: p.positionNo, signalId: p.candidate.signalId, venue: t.venue as Venue,
      productType: t.productType as ProductType, symbol: t.symbol, strategyId: t.strategyId, strategyVersion: t.strategyVersion,
      status: closed ? "closed" : "open", exitReason: p.exitReason, openedAtMs: p.openedAtMs, closedAtMs: p.closedAtMs,
      leverage: p.leverage, quantityRequested: p.quantityRequested, quantityFilled: p.quantityFilled, quantityClosed: p.closed,
      quantityRemaining: p.remaining, entryReferencePrice: p.entryReferencePrice, entryFillPrice: p.entryFillPrice,
      initialStopPrice: t.initialStopPrice, entryNotional: p.entryNotional, initialMargin: p.initialMargin, liquidationPrice: p.liquidationPrice,
      realizedGrossPnl: p.realizedGross, realizedNetPnl: p.realizedNet, fees: p.fees, spreadCost: p.spreadCost, slippageCost: p.slippageCost,
      fundingCost: p.funding, markPrice: mark,
      unrealizedGrossPnl: mark === null ? null : decMul(decSub(mark, p.entryReferencePrice), p.remaining),
      unrealizedNetPnl: mark === null ? null : decSub(decSub(decMul(decSub(mark, p.entryFillPrice), p.remaining), p.openEntryFees), p.openFunding),
      netReturn: closed ? decRatio(p.realizedNet, decMul(p.entryFillPrice, p.closed)) : null,
      grossReturn: closed ? decRatio(p.realizedGross, decMul(p.entryReferencePrice, p.closed)) : null,
      rMultiple: closed && decCmp(risk, "0") > 0 ? decRatio(p.realizedGross, decMul(risk, p.closed)) : null,
      flags: [...p.flags].sort()
    };
  });

  const closedPositions = positions.filter(p => p.status === "closed").sort((a, b) => (a.closedAtMs as number) - (b.closedAtMs as number) || a.positionNo - b.positionNo);
  const outcomes = outcomeStats(closedPositions.map(p => p.netReturn as string), closedPositions.map(p => p.realizedNetPnl), closedPositions.map(p => p.rMultiple));
  const rejectedDecisions = decisions.filter(d => d.outcome.decision === "rejected");
  const rejectionsByReason: Record<string, number> = {};
  for (const d of rejectedDecisions) {
    const reason = (d.outcome as { reason: string }).reason;
    rejectionsByReason[reason] = (rejectionsByReason[reason] ?? 0) + 1;
  }
  const admittedCount = decisions.filter(d => d.outcome.decision === "admitted").length;
  const fillable = admittedCount + rejectedDecisions.length;
  const capacity = rejectedDecisions.filter(d => {
    const reason = (d.outcome as { reason: RejectionReason }).reason;
    return CAPACITY_REASONS.has(reason) || reason === "same_timestamp_capacity_conflict";
  }).length;
  // The curve starts at the starting capital, so a loss on the first position is a drawdown.
  const equities = [startingCapital, ...valuations.map(v => v.equity)];
  const drawdown = drawdownOf(equities);
  const ending = valuations.at(-1)!;
  const summary: PortfolioSummary = {
    currency: policy.currency,
    startingCapital,
    endingEquity: ending.equity,
    realizedGrossPnl: realizedGrossTotal,
    realizedNetPnl: realizedNetTotal,
    unrealizedGrossPnl: ending.unrealizedGrossPnl,
    unrealizedNetPnl: ending.unrealizedNetPnl,
    totalReturn: decRatio(decSub(ending.equity, startingCapital), startingCapital),
    fees: decSum(positions.map(p => p.fees)),
    spreadCost: decSum(positions.map(p => p.spreadCost)),
    slippageCost: decSum(positions.map(p => p.slippageCost)),
    fundingCost: decSum(positions.map(p => p.fundingCost ?? "0")),
    reservedMarginPeak: reservedPeak,
    grossExposurePeak,
    candidates: decisions.length,
    admitted: admittedCount,
    rejected: rejectedDecisions.length,
    notFilled: decisions.filter(d => d.outcome.decision === "not_filled").length,
    partiallyFilled: decisions.filter(d => d.outcome.decision === "admitted" && d.outcome.partialFill).length,
    rejectionsByReason,
    openPositions: positions.filter(p => p.status === "open").length,
    closedPositions: closedPositions.length,
    fillRate: admittedCount === 0 ? null : decRatio(decSum(positions.map(p => p.quantityFilled)), decSum(positions.map(p => p.quantityRequested))),
    rejectionRate: fillable === 0 ? null : decRatio(String(rejectedDecisions.length), String(fillable)),
    capacitySuppressionRate: fillable === 0 ? null : decRatio(String(capacity), String(fillable)),
    outcomes,
    maxDrawdown: drawdown.maxDrawdown,
    peakEquity: drawdown.peak,
    troughEquity: drawdown.trough,
    recoveredFromMaxDrawdown: drawdown.recovered,
    sampleAdequacy: sampleAdequacy(closedPositions.length)
  };
  return finish("completed", [], positions, summary);
}

/** Peak-to-trough decline of an equity series as a fraction of the peak, and whether the peak was regained. */
export function drawdownOf(equities: readonly string[]): { maxDrawdown: string | null; peak: string; trough: string; recovered: boolean | null } {
  if (equities.length === 0) return { maxDrawdown: null, peak: "0", trough: "0", recovered: null };
  let peak = equities[0]!;
  let maxDd = "0";
  let ddPeak: string | null = null;
  let ddIndex = -1;
  let trough = equities[0]!;
  equities.forEach((equity, index) => {
    peak = decMax(peak, equity);
    trough = decMin(trough, equity);
    if (decCmp(peak, "0") > 0) {
      const dd = decRatio(decSub(peak, equity), peak);
      if (decCmp(dd, maxDd) > 0) {
        maxDd = dd;
        ddPeak = peak;
        ddIndex = index;
      }
    }
  });
  const recovered = ddPeak === null ? null : equities.slice(ddIndex + 1).some(e => decCmp(e, ddPeak as string) >= 0);
  return { maxDrawdown: maxDd, peak: equities.reduce((a, b) => decMax(a, b)), trough, recovered };
}
