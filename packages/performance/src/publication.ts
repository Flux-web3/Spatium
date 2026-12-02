import { createHash } from "node:crypto";
import { decCmp, decMul, decRatio } from "@vie-mavi/domain";
import { hashObject, rMultiple, type SimulatedTrade } from "@vie-mavi/research";
import type { CandidateDataClass } from "./engine.js";
import type { ReportContent } from "./reports.js";
import { SHADOW_LABEL } from "./reports.js";

/**
 * Sanitized publication projection (vie-publication-v1).
 *
 * Only BOT-GENERATED forward-shadow signals and report snapshots are
 * published. Every published record is built field-by-field from an explicit
 * allowlist and verified against it; nothing is serialised from a private
 * row. There are no user identities, accounts, balances, actual fills,
 * personal paper trades, watchlists, settings, journals, credentials,
 * internal database ids or worker configuration in this model, by
 * construction.
 *
 * Modes:
 * - production: only exchange-sourced data ("exchange" data class) may be
 *   published; synthetic, fixture or locally imported data is refused.
 * - test_demo: synthetic data allowed for tests/demos; every record is
 *   labelled TEST / SYNTHETIC DATA and the mode is stored with the records.
 */
export const PUBLICATION_VERSION = "vie-publication-v1";
export type PublicationMode = "production" | "test_demo";

export const PUBLISHED_SIGNAL_FIELDS = [
  "publicId", "recordClass", "dataClass", "label", "strategyId", "strategyVersion", "configHashPrefix", "venue", "productType",
  "symbol", "timeframe", "direction", "issuedAt", "entryReferencePrice", "initialStopPrice", "lifecycleState", "outcome",
  "exitReason", "entryAt", "exitAt", "holdingHours", "grossReturn", "netReturn", "netCompleteness", "rMultiple",
  "maxFavorableExcursion", "maxAdverseExcursion", "unrealizedGrossReturn", "fundingStatus", "fillModel", "flags", "asOf"
] as const;

export const PUBLISHED_SNAPSHOT_FIELDS = [
  "snapshotPublicId", "label", "dataClass", "periodKind", "periodLabel", "periodStart", "periodEnd", "cutoff", "partial",
  "revision", "generatedAt", "funnel", "independent", "portfolio", "limitations", "sampleAdequacy", "versions", "contentHash"
] as const;

/** Signal flags that are safe and meaningful to publish (data quality and model limitations only). */
export const PUBLISHABLE_FLAGS: ReadonlySet<string> = new Set([
  "candle_fill_model_approximate", "costs_are_assumptions", "costs_not_modelled_net_unavailable", "funding_unavailable_not_applied",
  "funding_coverage_incomplete_not_applied", "net_unavailable_funding_missing", "leverage_declared_not_applied_to_pnl",
  "stop_gap_fill_at_open", "stop_monitoring_gap_unknown_hits", "exit_delayed_by_data_gap", "open_trade_unmarked",
  "unrealized_net_excludes_exit_costs", "partial_exit_skipped_would_close_position"
]);

export type PublishedSignal = { readonly [K in (typeof PUBLISHED_SIGNAL_FIELDS)[number]]: unknown };
export type PublishedSnapshot = { readonly [K in (typeof PUBLISHED_SNAPSHOT_FIELDS)[number]]: unknown };

export class PublicationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PublicationError";
  }
}

/** Throws unless the object has EXACTLY the allowlisted keys. */
export function assertAllowlisted(record: Record<string, unknown>, fields: readonly string[], what: string): void {
  const allowed = new Set(fields);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new PublicationError(what + " contains a non-allowlisted field: " + key);
  }
  for (const key of fields) {
    if (!(key in record)) throw new PublicationError(what + " is missing allowlisted field: " + key);
  }
}

/** Stable, non-reversible public identifier (no internal ids are exposed). */
export function publicIdFor(kind: "signal" | "snapshot", internalKey: string): string {
  return (kind === "signal" ? "sg_" : "rp_") + createHash("sha256").update(PUBLICATION_VERSION + "|" + kind + "|" + internalKey).digest("hex").slice(0, 24);
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function labelFor(mode: PublicationMode): string {
  return mode === "production" ? SHADOW_LABEL : SHADOW_LABEL + " — TEST / SYNTHETIC DATA";
}

function guardDataClass(mode: PublicationMode, dataClass: CandidateDataClass, what: string): void {
  if (mode === "production" && dataClass !== "exchange") {
    throw new PublicationError("Production publication refuses " + dataClass + " data (" + what + "). Synthetic or imported data is never published as the bot track record.");
  }
}

export interface SignalPublicationSource {
  readonly trade: SimulatedTrade;
  readonly recordClass: "forward_shadow" | "backtest";
  readonly dataClass: CandidateDataClass;
  readonly direction: "long";
}

export function publishSignal(source: SignalPublicationSource, mode: PublicationMode, asOfMs: number): PublishedSignal {
  if (source.recordClass !== "forward_shadow") throw new PublicationError("Only forward-shadow bot signals form the published track record.");
  guardDataClass(mode, source.dataClass, "signal");
  const t = source.trade;
  const exitAt = t.status === "closed" ? (t.legs.at(-1)?.atMs ?? null) : null;
  const outcome = t.status === "not_filled" ? "not_filled" : t.status === "open" ? "open"
    : t.netReturn !== null ? (decCmp(t.netReturn, "0") > 0 ? "win" : decCmp(t.netReturn, "0") < 0 ? "loss" : "breakeven")
      : "closed_net_unavailable";
  const record: Record<string, unknown> = {
    publicId: publicIdFor("signal", t.signalId),
    recordClass: source.recordClass,
    dataClass: source.dataClass,
    label: labelFor(mode),
    strategyId: t.strategyId,
    strategyVersion: t.strategyVersion,
    configHashPrefix: t.configHash.slice(0, 12),
    venue: t.venue,
    productType: t.productType,
    symbol: t.symbol,
    timeframe: t.timeframe,
    direction: source.direction,
    issuedAt: iso(t.issuedAtMs),
    entryReferencePrice: t.entryReferencePrice,
    initialStopPrice: t.initialStopPrice,
    lifecycleState: t.lifecycleState,
    outcome,
    exitReason: t.exitReason,
    entryAt: iso(t.entryAtMs),
    exitAt: iso(exitAt),
    holdingHours: t.holdingMs === null ? null : Math.round((t.holdingMs / 3_600_000) * 100) / 100,
    grossReturn: t.grossReturn,
    netReturn: t.netReturn,
    netCompleteness: t.netCompleteness,
    rMultiple: rMultiple(t),
    maxFavorableExcursion: t.maxFavorableExcursion,
    maxAdverseExcursion: t.maxAdverseExcursion,
    unrealizedGrossReturn: t.status === "open" && t.unrealizedGrossPnl !== null && t.entryReferencePrice !== null
      ? decRatio(t.unrealizedGrossPnl, decMul(t.entryReferencePrice, t.remainingQuantity)) : null,
    fundingStatus: t.fundingStatus,
    fillModel: t.fillModelVersion,
    flags: t.flags.filter(flag => PUBLISHABLE_FLAGS.has(flag)),
    asOf: iso(asOfMs)
  };
  assertAllowlisted(record, PUBLISHED_SIGNAL_FIELDS, "Published signal");
  return record as PublishedSignal;
}

export interface SnapshotPublicationSource {
  readonly reportKey: string;
  readonly revision: number;
  readonly generatedAtMs: number;
  readonly content: ReportContent;
  readonly contentHash: string;
}

/** Report snapshot → published snapshot (subset; portfolio equity curve kept only when the run is official). */
export function publishSnapshot(source: SnapshotPublicationSource, mode: PublicationMode): PublishedSnapshot {
  const c = source.content;
  if (c.scope !== "forward_shadow") throw new PublicationError("Only forward-shadow report snapshots are published.");
  for (const dataClass of c.dataClasses) guardDataClass(mode, dataClass, "snapshot " + c.period.label);
  if (mode === "production" && c.portfolio.status === "completed" && c.portfolio.mode !== "official") {
    throw new PublicationError("A test-only benchmark policy can never appear in a production publication.");
  }
  const m = c.independent.metrics;
  const record: Record<string, unknown> = {
    snapshotPublicId: publicIdFor("snapshot", source.reportKey + "#" + source.revision),
    label: labelFor(mode),
    dataClass: c.dataClasses.length === 0 ? "none" : c.dataClasses.join(","),
    periodKind: c.period.kind,
    periodLabel: c.period.label,
    periodStart: iso(c.period.startMs),
    periodEnd: iso(c.period.endMs),
    cutoff: iso(c.cutoffMs),
    partial: c.partial,
    revision: source.revision,
    generatedAt: iso(source.generatedAtMs),
    funnel: c.funnel,
    independent: {
      basis: m.basis,
      completed: m.completed, open: m.open, wins: m.wins, losses: m.losses, breakeven: m.breakeven,
      winRate: m.winRate, averageWin: m.avgWin, averageLoss: m.avgLoss,
      expectancy: m.expectancy, profitFactor: m.profitFactor, grossExpectancy: m.grossExpectancy, grossProfitFactor: m.grossProfitFactor,
      grossReturnSum: m.grossReturnSum, netReturnSum: m.netReturnSum, maxDrawdownCumulativeReturn: m.maxDrawdown,
      longestWinningStreak: m.longestWinningStreak, longestLosingStreak: m.longestLosingStreak, currentStreak: m.currentStreak,
      averageR: m.averageR, averageHoldingHours: m.avgHoldingMs === null ? null : Math.round((m.avgHoldingMs / 3_600_000) * 100) / 100,
      exitReasons: m.exitReasons, feeReturnSum: m.feeReturnSum, spreadReturnSum: m.spreadReturnSum, slippageReturnSum: m.slippageReturnSum,
      fundingReturnSum: m.fundingReturnSum, fundingStatus: m.fundingStatus, netCompleteness: m.netCompleteness,
      unrealizedGrossPnlNormalised: c.independent.unrealizedGrossPnl, unrealizedNetPnlNormalised: c.independent.unrealizedNetPnl,
      sampleAdequacy: m.sampleAdequacy, unit: "fraction_of_entry_notional_per_signal_normalised_quantity"
    },
    portfolio: c.portfolio.status !== "completed"
      ? { status: c.portfolio.status, detail: c.portfolio.detail, policyId: c.portfolio.policyId, policyVersion: c.portfolio.policyVersion }
      : {
        status: "completed", mode: c.portfolio.mode, policyId: c.portfolio.policyId, policyVersion: c.portfolio.policyVersion, currency: c.portfolio.currency,
        equityAtPeriodStart: c.portfolio.equityAtPeriodStart, equityAtCutoff: c.portfolio.equityAtCutoff, periodReturn: c.portfolio.periodReturn,
        realizedGrossPnl: c.portfolio.realizedGrossPnl, realizedNetPnl: c.portfolio.realizedNetPnl,
        unrealizedGrossPnlAtCutoff: c.portfolio.unrealizedGrossPnlAtCutoff, unrealizedNetPnlAtCutoff: c.portfolio.unrealizedNetPnlAtCutoff,
        fees: c.portfolio.fees, spreadCost: c.portfolio.spreadCost, slippageCost: c.portfolio.slippageCost, fundingCost: c.portfolio.fundingCost,
        marginReservedAtCutoff: c.portfolio.marginReservedAtCutoff, marginReservedInPeriod: c.portfolio.marginReservedInPeriod,
        marginReleasedInPeriod: c.portfolio.marginReleasedInPeriod, grossExposureAtCutoff: c.portfolio.grossExposureAtCutoff,
        openPositionsAtCutoff: c.portfolio.openPositionsAtCutoff, closedInPeriod: c.portfolio.closedInPeriod,
        admittedInPeriod: c.portfolio.admittedInPeriod, rejectedInPeriod: c.portfolio.rejectedInPeriod, outcomes: c.portfolio.outcomes,
        maxDrawdownInPeriod: c.portfolio.maxDrawdownInPeriod, peakEquityInPeriod: c.portfolio.peakEquityInPeriod,
        troughEquityInPeriod: c.portfolio.troughEquityInPeriod, equityCurve: c.portfolio.equityCurve.map(p => ({ at: iso(p.atMs), equity: p.equity })),
        sampleAdequacy: c.portfolio.sampleAdequacy
      },
    limitations: c.limitations,
    sampleAdequacy: c.sampleAdequacy,
    versions: c.versions,
    contentHash: source.contentHash
  };
  assertAllowlisted(record, PUBLISHED_SNAPSHOT_FIELDS, "Published snapshot");
  return record as PublishedSnapshot;
}

/** Static methodology disclosure published with every projection. */
export function methodologyDocument(): Record<string, unknown> {
  const doc = {
    publicationVersion: PUBLICATION_VERSION,
    label: SHADOW_LABEL,
    recordClass: "Bot-generated forward-shadow signals only. Backtests, user paper activity and live results are never mixed in.",
    coverage: "Every eligible bot-issued signal is included whether or not anyone followed it.",
    fills: "Candle-only next-open fill model (next-open-v1): decisions at a completed candle's close fill at the next candle's open plus modelled spread and slippage. Stops fill at min(open, stop); when a stop and another event fall in the same candle the stop is assumed hit. These are hypothetical fills, not market fills, and are approximate.",
    costs: "Fees, spread and slippage come from the declared execution profile. Missing costs are never treated as zero: results are then gross-only and net metrics are unavailable.",
    funding: "Spot has no funding. Perpetual funding is applied only from an available history; when unavailable, net results are unavailable.",
    leverage: "Linear perpetuals declare 10x by default; leverage changes margin, never fixed-notional P&L. 25x is disabled. Perpetuals need authoritative venue margin tiers for the benchmark portfolio, otherwise they are ineligible.",
    views: "Per-signal independent outcomes (each signal alone, normalised quantity) and the constrained benchmark portfolio (finite capital and limits) are always reported separately.",
    metrics: "Win rate uses completed trades only; open trades are reported as unrealized; breakeven is separate and ends streaks; expectancy and profit factor require complete net results; small samples are labelled.",
    periods: "UTC calendar days, ISO weeks (Monday–Sunday), months, quarters and years. Snapshots are immutable; corrections create new revisions.",
    portfolioStatus: "The benchmark portfolio requires owner-approved capital, sizing, limits and costs. Until approved it is reported as not configured and no monetary figures are shown."
  };
  return { ...doc, documentHash: hashObject(doc) };
}
