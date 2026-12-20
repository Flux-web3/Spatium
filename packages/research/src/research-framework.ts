import { ACTIVE_TRADE_TIMEFRAME_POLICY, TIMEFRAME_MS, type TradeTimeframePolicy } from "@vie-mavi/domain";
import { canonicalJson, sha256 } from "./hash.js";

/**
 * Build 19: strategy research framework controls that sit on top of the existing replay, cost, funding,
 * execution and walk-forward modules. Nothing here can approve a strategy for production: passing tests,
 * clean statistics and a good backtest all leave `productionEligible` false until an owner approval is
 * recorded outside this code (release/approvals.json), and even then this module never activates anything.
 *
 * Numbers in this file are research statistics (IEEE doubles), not accounting P&L; P&L stays in the
 * decimal-string ledger (ledger.ts / metrics.ts).
 */
export const RESEARCH_FRAMEWORK_VERSION = "spatium-research-framework-v1" as const;

// ---------------------------------------------------------------------------------------------------
// Timeframe guard
// ---------------------------------------------------------------------------------------------------

export interface StrategyTimeframePlan {
  readonly primaryDecisionTimeframe: string;
  readonly contextTimeframes: readonly string[];
  readonly executionTimeframe: string;
  /** Every other input the strategy reads (filters, regimes, risk, sizing). Each must also be a trade timeframe. */
  readonly auxiliaryInputTimeframes?: readonly string[];
}

/**
 * Rejects any plan in which a timeframe outside the active policy (today 5m–1h; 1m only if the owner
 * activates the pending v3 candidate) could influence a decision. 4h, daily and slower are refused in
 * every role, including "context only" and risk/regime filters.
 */
export function assertIntradayOnlyPlan(plan: StrategyTimeframePlan, policy: TradeTimeframePolicy = ACTIVE_TRADE_TIMEFRAME_POLICY): void {
  const roles: Array<[string, string]> = [
    ["primaryDecisionTimeframe", plan.primaryDecisionTimeframe], ["executionTimeframe", plan.executionTimeframe],
    ...plan.contextTimeframes.map(t => ["contextTimeframes", t] as [string, string]),
    ...(plan.auxiliaryInputTimeframes ?? []).map(t => ["auxiliaryInputTimeframes", t] as [string, string]),
  ];
  for (const [role, tf] of roles) {
    if (!(policy.timeframes as readonly string[]).includes(tf)) {
      throw new RangeError(role + " " + tf + " is not allowed by " + policy.version + " (" + policy.timeframes.join(", ") + "); no daily or higher timeframe may influence a decision.");
    }
  }
  if (plan.executionTimeframe !== policy.executionTimeframe) throw new RangeError("executionTimeframe must be " + policy.executionTimeframe + ".");
}

// ---------------------------------------------------------------------------------------------------
// Barrier (stop / target) precedence on OHLC bars
// ---------------------------------------------------------------------------------------------------

export interface BarrierBar { readonly openTimeMs: number; readonly open: number; readonly high: number; readonly low: number; readonly close: number }
export interface BarrierExit {
  readonly exit: "stop" | "target" | "none";
  readonly price: number | null;
  readonly gapped: boolean;
  /** Both barriers inside one bar's range: the path is unknown and the adverse (stop) outcome is applied. */
  readonly ambiguous: boolean;
}

/**
 * Pre-registered adverse-first rule. A gap through a barrier fills at the open (worse than the barrier);
 * a bar touching both barriers is a stop, flagged ambiguous; candle replay is never tick-accurate.
 */
export function resolveBarrierExit(side: "long" | "short", stop: number, target: number, bar: BarrierBar): BarrierExit {
  if (!(stop > 0 && target > 0) || (side === "long" ? !(stop < target) : !(target < stop))) throw new RangeError("stop/target are inconsistent with the position side.");
  const stopHitAtOpen = side === "long" ? bar.open <= stop : bar.open >= stop;
  const targetHitAtOpen = side === "long" ? bar.open >= target : bar.open <= target;
  if (stopHitAtOpen) return { exit: "stop", price: bar.open, gapped: bar.open !== stop, ambiguous: false };
  if (targetHitAtOpen) return { exit: "target", price: bar.open, gapped: bar.open !== target, ambiguous: false };
  const stopTouched = side === "long" ? bar.low <= stop : bar.high >= stop;
  const targetTouched = side === "long" ? bar.high >= target : bar.low <= target;
  if (stopTouched && targetTouched) return { exit: "stop", price: stop, gapped: false, ambiguous: true };
  if (stopTouched) return { exit: "stop", price: stop, gapped: false, ambiguous: false };
  if (targetTouched) return { exit: "target", price: target, gapped: false, ambiguous: false };
  return { exit: "none", price: null, gapped: false, ambiguous: false };
}

/** The first bar a decision may trade: the first execution bar opening at or after decision close + latency. */
export function nextEligibleExecutionOpen(decisionOpenTimeMs: number, decisionTimeframe: keyof typeof TIMEFRAME_MS, latencyMs: number, executionTimeframe: keyof typeof TIMEFRAME_MS = "5m"): number {
  if (!Number.isFinite(latencyMs) || latencyMs < 0) throw new RangeError("latencyMs must be non-negative.");
  const observable = decisionOpenTimeMs + TIMEFRAME_MS[decisionTimeframe] + latencyMs;
  const step = TIMEFRAME_MS[executionTimeframe];
  return Math.ceil(observable / step) * step;
}

// ---------------------------------------------------------------------------------------------------
// Risk / distribution metrics on net per-trade returns
// ---------------------------------------------------------------------------------------------------

export interface TradeOutcome {
  /** Net return of the trade on entry notional, after fees, spread, slippage and funding. */
  readonly netReturn: number;
  readonly entryMs: number;
  readonly exitMs: number;
  /** Entry notional / equity at entry (for turnover); 1 for unit sizing. */
  readonly notionalFraction?: number;
}

export interface RiskMetrics {
  readonly tradeCount: number;
  readonly expectancy: number | null;
  readonly profitFactor: number | null;
  readonly payoffRatio: number | null;
  readonly winRate: number | null;
  readonly perTradeSharpe: number | null;
  readonly perTradeSortino: number | null;
  readonly maxDrawdown: number;
  readonly worstTrade: number | null;
  /** Mean of the worst 5% of trades (expected shortfall); null below 20 trades. */
  readonly expectedShortfall5: number | null;
  readonly skew: number | null;
  readonly excessKurtosis: number | null;
  readonly exposure: number | null;
  readonly turnoverPerDay: number | null;
  readonly sampleAdequacy: "statistically_insufficient" | "small_sample" | "research_sample";
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
const meanOf = (xs: readonly number[]): number | null => (xs.length === 0 ? null : sum(xs) / xs.length);
function stdev(xs: readonly number[]): number | null {
  if (xs.length < 2) return null;
  const m = sum(xs) / xs.length;
  return Math.sqrt(sum(xs.map(x => (x - m) ** 2)) / (xs.length - 1));
}

export function riskMetrics(trades: readonly TradeOutcome[], periodStartMs: number, periodEndMs: number): RiskMetrics {
  if (!(periodEndMs > periodStartMs)) throw new RangeError("period must be non-empty.");
  const sorted = [...trades].sort((a, b) => a.exitMs - b.exitMs || a.entryMs - b.entryMs);
  for (const t of sorted) if (!Number.isFinite(t.netReturn) || !(t.exitMs >= t.entryMs)) throw new RangeError("invalid trade outcome.");
  const r = sorted.map(t => t.netReturn);
  const wins = r.filter(x => x > 0), losses = r.filter(x => x < 0);
  const grossWin = sum(wins), grossLoss = -sum(losses);
  const sd = stdev(r);
  const m = meanOf(r);
  const downside = r.length < 2 ? null : Math.sqrt(sum(r.map(x => Math.min(0, x) ** 2)) / (r.length - 1));
  // Compounded equity drawdown, trade by trade, in exit order.
  let eq = 1, peak = 1, mdd = 0;
  for (const x of r) { eq *= 1 + x; peak = Math.max(peak, eq); mdd = Math.max(mdd, 1 - eq / peak); }
  const tail = r.length >= 20 ? [...r].sort((a, b) => a - b).slice(0, Math.max(1, Math.floor(r.length * 0.05))) : null;
  let skew: number | null = null, kurt: number | null = null;
  if (sd !== null && sd > 0 && m !== null && r.length >= 3) {
    skew = sum(r.map(x => ((x - m) / sd) ** 3)) / r.length;
    kurt = sum(r.map(x => ((x - m) / sd) ** 4)) / r.length - 3;
  }
  // Exposure: union of holding intervals inside the period.
  const intervals = sorted.map(t => [Math.max(t.entryMs, periodStartMs), Math.min(t.exitMs, periodEndMs)] as const).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
  let covered = 0, curA = -Infinity, curB = -Infinity;
  for (const [a, b] of intervals) { if (a > curB) { if (curB > curA) covered += curB - curA; curA = a; curB = b; } else curB = Math.max(curB, b); }
  if (curB > curA) covered += curB - curA;
  const days = (periodEndMs - periodStartMs) / 86_400_000;
  return {
    tradeCount: r.length,
    expectancy: m,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
    payoffRatio: wins.length > 0 && losses.length > 0 ? (grossWin / wins.length) / (grossLoss / losses.length) : null,
    winRate: r.length === 0 ? null : wins.length / r.length,
    perTradeSharpe: sd !== null && sd > 0 && m !== null ? m / sd : null,
    perTradeSortino: downside !== null && downside > 0 && m !== null ? m / downside : null,
    maxDrawdown: mdd,
    worstTrade: r.length === 0 ? null : Math.min(...r),
    expectedShortfall5: tail === null ? null : sum(tail) / tail.length,
    skew, excessKurtosis: kurt,
    exposure: covered / (periodEndMs - periodStartMs),
    turnoverPerDay: days > 0 ? sum(sorted.map(t => 2 * (t.notionalFraction ?? 1))) / days : null,
    sampleAdequacy: r.length < 30 ? "statistically_insufficient" : r.length < 100 ? "small_sample" : "research_sample",
  };
}

/** Stability across walk-forward folds: how consistent the per-fold expectancy is. */
export function foldStability(foldExpectancies: readonly (number | null)[]): { readonly folds: number; readonly positiveFraction: number | null; readonly coefficientOfVariation: number | null; readonly worstFold: number | null } {
  const xs = foldExpectancies.filter((x): x is number => x !== null && Number.isFinite(x));
  const m = meanOf(xs), sd = stdev(xs);
  return { folds: xs.length, positiveFraction: xs.length === 0 ? null : xs.filter(x => x > 0).length / xs.length,
    coefficientOfVariation: m !== null && sd !== null && m !== 0 ? sd / Math.abs(m) : null, worstFold: xs.length === 0 ? null : Math.min(...xs) };
}

// ---------------------------------------------------------------------------------------------------
// Multiple-testing controls
// ---------------------------------------------------------------------------------------------------

/** Holm–Bonferroni step-down adjusted p-values (family-wise error control), returned in input order. */
export function holmAdjust(pValues: readonly number[]): number[] {
  for (const p of pValues) if (!(p >= 0 && p <= 1)) throw new RangeError("p-values must be in [0, 1].");
  const n = pValues.length;
  const order = pValues.map((p, i) => [p, i] as const).sort((a, b) => a[0] - b[0]);
  const out = new Array<number>(n);
  let running = 0;
  order.forEach(([p, i], k) => { running = Math.max(running, Math.min(1, (n - k) * p)); out[i] = running; });
  return out;
}

// The deflated Sharpe ratio (Bailey & López de Prado, 2014) is already implemented generically as
// `deflatedSharpeRatio(selectedTradeReturns, trialSharpes)` in s05-diagnostics.ts; the framework reuses it
// rather than duplicating it. Trials must include every configuration examined, including discarded ones.

// ---------------------------------------------------------------------------------------------------
// Correlation and portfolio evaluation
// ---------------------------------------------------------------------------------------------------

/** Sum trade returns into fixed UTC buckets by exit time, so strategies trading at different instants can be compared. */
export function bucketReturns(trades: readonly TradeOutcome[], startMs: number, endMs: number, bucketMs: number): number[] {
  if (!(bucketMs > 0) || !(endMs > startMs)) throw new RangeError("invalid bucket grid.");
  const n = Math.ceil((endMs - startMs) / bucketMs);
  const out = new Array<number>(n).fill(0);
  for (const t of trades) if (t.exitMs >= startMs && t.exitMs < endMs) out[Math.floor((t.exitMs - startMs) / bucketMs)]! += t.netReturn;
  return out;
}

export function pearson(a: readonly number[], b: readonly number[]): number | null {
  if (a.length !== b.length || a.length < 3) return null;
  const ma = sum(a) / a.length, mb = sum(b) / b.length;
  let num = 0, da = 0, db = 0;
  for (let k = 0; k < a.length; k++) { const x = a[k]! - ma, y = b[k]! - mb; num += x * y; da += x * x; db += y * y; }
  return da === 0 || db === 0 ? null : num / Math.sqrt(da * db);
}

export interface PortfolioEvaluation {
  readonly strategies: readonly string[];
  readonly correlation: Readonly<Record<string, Readonly<Record<string, number | null>>>>;
  readonly equalWeightMaxDrawdown: number;
  readonly standaloneMaxDrawdowns: Readonly<Record<string, number>>;
  /** Weighted mean stand-alone bucket volatility / portfolio bucket volatility (≥1 means diversification). */
  readonly diversificationRatio: number | null;
  readonly highlyCorrelatedPairs: ReadonlyArray<{ readonly a: string; readonly b: string; readonly rho: number }>;
}

export function evaluatePortfolio(series: Readonly<Record<string, readonly number[]>>, highCorrelation = 0.7): PortfolioEvaluation {
  const ids = Object.keys(series).sort();
  if (ids.length === 0) throw new RangeError("no strategies.");
  const n = series[ids[0]!]!.length;
  if (ids.some(id => series[id]!.length !== n)) throw new RangeError("bucket series must be aligned.");
  const dd = (xs: readonly number[]): number => { let eq = 1, pk = 1, m = 0; for (const x of xs) { eq *= 1 + x; pk = Math.max(pk, eq); m = Math.max(m, 1 - eq / pk); } return m; };
  const correlation: Record<string, Record<string, number | null>> = {};
  const pairs: Array<{ a: string; b: string; rho: number }> = [];
  for (const a of ids) {
    correlation[a] = {};
    for (const b of ids) {
      const rho = a === b ? 1 : pearson(series[a]!, series[b]!);
      correlation[a]![b] = rho;
      if (a < b && rho !== null && rho >= highCorrelation) pairs.push({ a, b, rho });
    }
  }
  const portfolio = Array.from({ length: n }, (_, k) => sum(ids.map(id => series[id]![k]!)) / ids.length);
  const pv = stdev(portfolio);
  const sv = ids.map(id => stdev(series[id]!)).filter((x): x is number => x !== null);
  return {
    strategies: ids, correlation, equalWeightMaxDrawdown: dd(portfolio),
    standaloneMaxDrawdowns: Object.fromEntries(ids.map(id => [id, dd(series[id]!)])),
    diversificationRatio: pv !== null && pv > 0 && sv.length === ids.length ? (sum(sv) / ids.length) / pv : null,
    highlyCorrelatedPairs: pairs,
  };
}

// ---------------------------------------------------------------------------------------------------
// Deterministic manifests and the untouched out-of-sample guard
// ---------------------------------------------------------------------------------------------------

export interface ResearchManifestInput {
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly configHash: string;
  readonly timeframePlan: StrategyTimeframePlan;
  readonly universe: ReadonlyArray<{ readonly venue: string; readonly productType: string; readonly symbol: string }>;
  readonly dataSnapshots: ReadonlyArray<{ readonly seriesKey: string; readonly hash: string }>;
  readonly costModelVersion: string;
  readonly fillModelVersion: string;
  readonly fundingSource: string;
  readonly developmentWindow: { readonly startMs: number; readonly endMs: number };
  readonly holdoutWindow: { readonly startMs: number; readonly endMs: number };
  readonly walkForward: { readonly trainMs: number; readonly testMs: number };
  /** Every configuration examined so far for this hypothesis, including discarded ones. */
  readonly trialsExamined: number;
  readonly dataClass: "REAL_MARKET" | "SYNTHETIC";
}

export interface ResearchManifest extends ResearchManifestInput {
  readonly frameworkVersion: typeof RESEARCH_FRAMEWORK_VERSION;
  readonly timeframePolicyVersion: string;
  readonly manifestHash: string;
}

export function buildResearchManifest(i: ResearchManifestInput): ResearchManifest {
  assertIntradayOnlyPlan(i.timeframePlan);
  if (!(i.developmentWindow.endMs > i.developmentWindow.startMs) || !(i.holdoutWindow.endMs > i.holdoutWindow.startMs)) throw new RangeError("windows must be non-empty.");
  if (i.holdoutWindow.startMs < i.developmentWindow.endMs) throw new RangeError("the holdout must start after the development window ends (chronological, untouched).");
  if (!(Number.isInteger(i.trialsExamined) && i.trialsExamined >= 1)) throw new RangeError("trialsExamined must count every configuration examined.");
  if (i.universe.length === 0 || i.dataSnapshots.length === 0) throw new RangeError("universe and data snapshots are required.");
  const body = {
    ...i,
    universe: [...i.universe].sort((a, b) => (a.venue + a.productType + a.symbol).localeCompare(b.venue + b.productType + b.symbol)),
    dataSnapshots: [...i.dataSnapshots].sort((a, b) => a.seriesKey.localeCompare(b.seriesKey)),
    frameworkVersion: RESEARCH_FRAMEWORK_VERSION,
    timeframePolicyVersion: ACTIVE_TRADE_TIMEFRAME_POLICY.version,
  };
  return { ...body, manifestHash: sha256(canonicalJson(body)) };
}

export interface HoldoutConsumption {
  readonly strategyId: string;
  readonly holdoutWindow: { readonly startMs: number; readonly endMs: number };
  readonly manifestHash: string;
  readonly approvedBy: string;
}

/**
 * Untouched-OOS guard. A holdout may be evaluated once, only with a recorded owner approval naming the
 * exact manifest, only on real market data, and never on a window that overlaps one already consumed
 * for the same strategy family. Synthetic data can never consume (or stand in for) a holdout.
 */
export function authorizeHoldoutEvaluation(manifest: ResearchManifest, approval: { readonly manifestHash: string; readonly approvedBy: string } | null,
  consumed: readonly HoldoutConsumption[]): HoldoutConsumption {
  if (manifest.dataClass !== "REAL_MARKET") throw new Error("Synthetic data cannot be evaluated as out-of-sample market evidence.");
  if (approval === null || approval.manifestHash !== manifest.manifestHash || approval.approvedBy.trim() === "") {
    throw new Error("Out-of-sample evaluation requires a recorded owner approval for manifest " + manifest.manifestHash + ".");
  }
  const family = manifest.strategyId.split("-")[0]!.toLowerCase();
  const clash = consumed.find(c => c.strategyId.split("-")[0]!.toLowerCase() === family
    && c.holdoutWindow.startMs < manifest.holdoutWindow.endMs && manifest.holdoutWindow.startMs < c.holdoutWindow.endMs);
  if (clash !== undefined) throw new Error("Holdout window overlaps one already consumed by " + clash.strategyId + " (manifest " + clash.manifestHash + "); it is no longer untouched.");
  return { strategyId: manifest.strategyId, holdoutWindow: manifest.holdoutWindow, manifestHash: manifest.manifestHash, approvedBy: approval.approvedBy };
}

// ---------------------------------------------------------------------------------------------------
// Research registry: hypotheses and audits (S05 successors, S01, S08, SR01, R01)
// ---------------------------------------------------------------------------------------------------

export type ResearchStatus = "IMMUTABLE_BASELINE" | "HYPOTHESIS_REGISTERED" | "AUDITED_REDESIGN_REQUIRED" | "RESEARCH_IMPLEMENTED" | "OVERLAY_DESIGN";
export interface ResearchRegistryEntry {
  readonly id: string;
  readonly role: "ENTRY_STRATEGY" | "RISK_OVERLAY";
  readonly status: ResearchStatus;
  readonly timeframePlan: StrategyTimeframePlan | null;
  readonly hypothesis: string;
  readonly falsification: readonly string[];
  readonly auditFindings: readonly string[];
  readonly preserved: string | null;
  readonly requiredBeforeProduction: readonly string[];
  readonly productionEligible: false;
}

const PRODUCTION_PREREQUISITES = Object.freeze([
  "licensed real 5m data with recorded rights (historical and forward)",
  "walk-forward on the development window with costs and funding",
  "owner-approved single use of the untouched holdout",
  "multiple-testing control (Holm on the family, deflated Sharpe on the chosen configuration)",
  "correlation and portfolio evaluation against registered strategies",
  "recorded owner approval in release/approvals.json",
]);

export const RESEARCH_REGISTRY: readonly ResearchRegistryEntry[] = Object.freeze([
  { id: "s05-v1", role: "ENTRY_STRATEGY", status: "IMMUTABLE_BASELINE", timeframePlan: null,
    hypothesis: "Original S05 broad price benchmark (1d/4h). Research baseline only.",
    falsification: [], auditFindings: ["Uses 1d/4h: prohibited from trade decisions by the intraday policy; cannot be a production signal source."],
    preserved: "Pinned config/protocol/matrix hashes in s05-policy.ts (ADR 0017); historical records retained.",
    requiredBeforeProduction: ["Not eligible: production disabled permanently for v1."], productionEligible: false },
  { id: "s05-v2-intraday-donchian", role: "ENTRY_STRATEGY", status: "RESEARCH_IMPLEMENTED",
    timeframePlan: { primaryDecisionTimeframe: "1h", contextTimeframes: [], executionTimeframe: "5m" },
    hypothesis: "A Donchian channel breakout on 1h bars, entered at the next eligible 5m open, has positive net expectancy after costs on liquid USDT pairs.",
    falsification: ["net expectancy ≤ 0 on walk-forward test folds", "fewer than 100 development trades", "Holm-adjusted p > 0.05 within the S05-successor family", "deflated Sharpe probability < 0.95"],
    auditFindings: [], preserved: null, requiredBeforeProduction: PRODUCTION_PREREQUISITES, productionEligible: false },
  { id: "s05-v3-volume-confirmed", role: "ENTRY_STRATEGY", status: "RESEARCH_IMPLEMENTED",
    timeframePlan: { primaryDecisionTimeframe: "15m", contextTimeframes: ["1h"], executionTimeframe: "5m" },
    hypothesis: "Adding a point-in-time relative-volume confirmation to the v2 breakout improves net expectancy versus a matched ablation without the volume condition.",
    falsification: ["matched ablation (same entries without the volume filter) is not worse out of sample", "improvement not significant after Holm adjustment"],
    auditFindings: [], preserved: null, requiredBeforeProduction: PRODUCTION_PREREQUISITES, productionEligible: false },
  { id: "s05-v4-adaptive-regime", role: "ENTRY_STRATEGY", status: "RESEARCH_IMPLEMENTED",
    timeframePlan: { primaryDecisionTimeframe: "15m", contextTimeframes: ["1h"], executionTimeframe: "5m", auxiliaryInputTimeframes: ["1h"] },
    hypothesis: "Gating the breakout by an intraday (≤1h) volatility/trend regime classifier, fitted only on development folds, reduces drawdown without destroying expectancy.",
    falsification: ["regime parameters change sign or rank across folds (unstable)", "drawdown not lower than v2 at equal exposure", "any regime input slower than 1h"],
    auditFindings: [], preserved: null, requiredBeforeProduction: PRODUCTION_PREREQUISITES, productionEligible: false },
  { id: "s01", role: "ENTRY_STRATEGY", status: "AUDITED_REDESIGN_REQUIRED",
    timeframePlan: { primaryDecisionTimeframe: "15m", contextTimeframes: ["1h"], executionTimeframe: "5m" },
    hypothesis: "RVOL-confirmed intraday momentum; the volume condition must beat a matched ablation.",
    falsification: ["matched ablation without RVOL is not worse out of sample"],
    auditFindings: ["Documented S01 design used 4H trend and 1D context: both removed from decisions.", "Not implemented in code; no historical S01 run exists to preserve."],
    preserved: "Original documented definition kept unchanged in docs (RESEARCH-ENGINE §8) as the baseline description.",
    requiredBeforeProduction: PRODUCTION_PREREQUISITES, productionEligible: false },
  { id: "s08", role: "ENTRY_STRATEGY", status: "RESEARCH_IMPLEMENTED",
    timeframePlan: { primaryDecisionTimeframe: "1h", contextTimeframes: [], executionTimeframe: "5m" },
    hypothesis: "After a 1h price/volume shock, short-horizon reversal has positive net expectancy.",
    falsification: ["net expectancy ≤ 0 after costs", "bucket-return correlation with S05 successors ≥ 0.7 (not a distinct return source)"],
    auditFindings: ["Already 1h; compliant with the intraday ceiling.", "Correlation with S05 successors must be measured with evaluatePortfolio before any portfolio use.", "Implemented as s08-shock-reversal-v1 (intraday-strategies.ts, Build 25): abnormal-return z-score, volatility expansion, volume shock, reversal confirmation, failed-reversal rejection, adaptive invalidation, max holding."],
    preserved: null, requiredBeforeProduction: PRODUCTION_PREREQUISITES, productionEligible: false },
  { id: "s01-intraday-v1", role: "ENTRY_STRATEGY", status: "RESEARCH_IMPLEMENTED",
    timeframePlan: { primaryDecisionTimeframe: "15m", contextTimeframes: ["1h"], executionTimeframe: "5m" },
    hypothesis: "Intraday S01: 1h EMA trend + 15m momentum + relative volume + breakout-bar quality, structural invalidation below the breakout bar, R-multiple target, capped holding, has positive net expectancy after costs.",
    falsification: ["net expectancy ≤ 0 on walk-forward test folds", "matched ablation without the RVOL condition is not worse out of sample", "Holm-adjusted p > 0.05 within the family"],
    auditFindings: ["Separate strategy id; the documented historical S01 (4H/1D) entry above stays unchanged."],
    preserved: null, requiredBeforeProduction: PRODUCTION_PREREQUISITES, productionEligible: false },
  { id: "sr01-v2", role: "ENTRY_STRATEGY", status: "RESEARCH_IMPLEMENTED",
    timeframePlan: { primaryDecisionTimeframe: "1h", contextTimeframes: [], executionTimeframe: "5m" },
    hypothesis: "Intraday support/resistance zones (1h context, ≤1h reactions) show non-random reactions versus placebo zones.",
    falsification: ["reaction rates not distinguishable from placebos after Holm adjustment"],
    auditFindings: ["v1 4h zone context removed in v2 (sr01-zone-detector.ts); detector rejects 4h/daily.", "Event-study stage only: no entries, no trades."],
    preserved: "v1 description kept in docs; v2 is a separate version.", requiredBeforeProduction: PRODUCTION_PREREQUISITES, productionEligible: false },
  { id: "r01", role: "RISK_OVERLAY", status: "OVERLAY_DESIGN",
    timeframePlan: { primaryDecisionTimeframe: "1h", contextTimeframes: [], executionTimeframe: "5m" },
    hypothesis: "An intraday realised-volatility overlay that scales or blocks exposure of entry strategies reduces tail losses at acceptable expectancy cost.",
    falsification: ["expected shortfall (5%) not reduced versus the un-overlaid strategy", "expectancy reduced by more than the drawdown improvement justifies (owner threshold)"],
    auditFindings: ["R01 is a risk overlay, not an entry strategy: it may only reduce or block exposure and never emits entries.", "Implemented as r01VolatilityOverlay (intraday-strategies.ts, Build 25): scale = min(1, target/realised vol); 0 when vol is unknown or above the block level."],
    preserved: null, requiredBeforeProduction: PRODUCTION_PREREQUISITES, productionEligible: false },
] satisfies readonly ResearchRegistryEntry[]);

export function validateResearchRegistry(entries: readonly ResearchRegistryEntry[] = RESEARCH_REGISTRY): void {
  const ids = new Set<string>();
  for (const e of entries) {
    if (ids.has(e.id)) throw new Error("duplicate registry id " + e.id);
    ids.add(e.id);
    if ((e as { productionEligible: boolean }).productionEligible !== false) throw new Error(e.id + ": the registry cannot mark anything production-eligible.");
    if (e.status !== "IMMUTABLE_BASELINE") {
      if (e.timeframePlan === null) throw new Error(e.id + ": a timeframe plan is required.");
      assertIntradayOnlyPlan(e.timeframePlan);
    }
    if ((e.status === "HYPOTHESIS_REGISTERED" || (e.status === "RESEARCH_IMPLEMENTED" && e.role === "ENTRY_STRATEGY")) && e.falsification.length === 0) throw new Error(e.id + ": hypotheses need pre-registered falsification criteria.");
  }
}
validateResearchRegistry();

/** A risk overlay can only shrink exposure; it can never create a position. */
export function applyRiskOverlay(proposedExposure: number, overlayScale: number): number {
  if (!Number.isFinite(proposedExposure) || !Number.isFinite(overlayScale)) throw new RangeError("non-finite exposure.");
  const scale = Math.min(1, Math.max(0, overlayScale));
  return proposedExposure * scale;
}
