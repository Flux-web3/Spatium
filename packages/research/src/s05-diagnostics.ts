import type { SimulatedTrade } from "./ledger.js";

/**
 * S05 overfitting and robustness diagnostics (vie-s05-diagnostics-v1).
 *
 * These are research diagnostics, not financial records: they use IEEE
 * double arithmetic and report values rounded to 6 decimals. Every metric
 * returns either { status: "computed" } or { status: "unavailable", reason }.
 * A metric is never computed on a sample too small for its assumptions.
 *
 * Unit of observation: one CLOSED simulated trade's realized return. S05
 * trades of one series never overlap in time (one position at a time), so
 * they are sequential, not overlapping observations; trades from different
 * series or configurations are NOT independent and are never pooled here.
 */
export const DIAGNOSTICS_VERSION = "vie-s05-diagnostics-v1";
/** Minimum closed trades before a Sharpe-type statistic is interpreted (research constant, documented). */
export const MIN_TRADES_FOR_INFERENCE = 30;
/** Minimum closed trades per partition for CSCS / PBO. */
export const MIN_TRADES_PER_PBO_PARTITION = 5;

export type Diagnostic<T> =
  | { readonly status: "computed"; readonly value: T; readonly caveats: readonly string[] }
  | { readonly status: "unavailable"; readonly reason: string };

const r6 = (x: number): string => (Number.isFinite(x) ? x.toFixed(6) : "non_finite");

export function closedReturns(trades: readonly SimulatedTrade[], basis: "gross" | "net"): number[] {
  return trades
    .filter(t => t.status === "closed")
    .sort((a, b) => (a.entryAtMs ?? 0) - (b.entryAtMs ?? 0))
    .map(t => (basis === "gross" ? t.grossReturn : t.netReturn))
    .filter((r): r is string => r !== null)
    .map(Number);
}

export interface Moments { readonly n: number; readonly mean: number; readonly sd: number; readonly skew: number; readonly kurtosis: number; readonly sharpe: number }

export function moments(x: readonly number[]): Moments | null {
  const n = x.length;
  if (n < 2) return null;
  const mean = x.reduce((a, b) => a + b, 0) / n;
  const m2 = x.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  if (m2 === 0) return null;
  const m3 = x.reduce((a, b) => a + (b - mean) ** 3, 0) / n;
  const m4 = x.reduce((a, b) => a + (b - mean) ** 4, 0) / n;
  const sd = Math.sqrt(m2 * n / (n - 1));
  return { n, mean, sd, skew: m3 / m2 ** 1.5, kurtosis: m4 / m2 ** 2, sharpe: mean / sd };
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 via erf; |error| < 1.5e-7). */
export function normCdf(z: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-(z * z) / 2);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** Inverse standard normal CDF (Acklam's rational approximation; relative error < 1.2e-9). */
export function normInv(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError("p must be in (0, 1)");
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1); }
  if (p > 1 - lo) return -normInv(1 - p);
  const q = p - 0.5; const r = q * q;
  return (((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q / (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

/**
 * Deflated Sharpe Ratio (Bailey & López de Prado, 2014). Needs the selected
 * configuration's per-trade returns and the per-trade Sharpe ratios of ALL
 * trials evaluated on the same data (the multiple-testing count).
 */
export function deflatedSharpeRatio(selected: readonly number[], trialSharpes: readonly number[]): Diagnostic<{ sharpe: string; expectedMaxSharpe: string; dsr: string; trials: number; observations: number }> {
  if (trialSharpes.length < 2) return { status: "unavailable", reason: "needs_at_least_2_trials_on_the_same_data" };
  if (selected.length < MIN_TRADES_FOR_INFERENCE) return { status: "unavailable", reason: "insufficient_closed_trades:" + selected.length + "<" + MIN_TRADES_FOR_INFERENCE };
  const m = moments(selected);
  if (m === null) return { status: "unavailable", reason: "zero_return_variance" };
  const n = trialSharpes.length;
  const meanS = trialSharpes.reduce((a, b) => a + b, 0) / n;
  const varS = trialSharpes.reduce((a, b) => a + (b - meanS) ** 2, 0) / (n - 1);
  if (!(varS > 0)) return { status: "unavailable", reason: "trial_sharpe_variance_zero" };
  const gamma = 0.5772156649015329;
  const sr0 = Math.sqrt(varS) * ((1 - gamma) * normInv(1 - 1 / n) + gamma * normInv(1 - 1 / (n * Math.E)));
  const denom = 1 - m.skew * m.sharpe + ((m.kurtosis - 1) / 4) * m.sharpe ** 2;
  if (!(denom > 0)) return { status: "unavailable", reason: "non_positive_variance_correction" };
  const z = ((m.sharpe - sr0) * Math.sqrt(m.n - 1)) / Math.sqrt(denom);
  return {
    status: "computed",
    value: { sharpe: r6(m.sharpe), expectedMaxSharpe: r6(sr0), dsr: r6(normCdf(z)), trials: n, observations: m.n },
    caveats: ["per_trade_sharpe_not_annualised", "trials_counted_are_the_registered_grid_only", "double_precision_diagnostic"]
  };
}

/**
 * Probability of Backtest Overfitting via combinatorially symmetric
 * cross-validation (Bailey, Borwein, López de Prado & Zhu). `performance[c][s]`
 * is configuration c's mean trade return in contiguous time partition s (the
 * same partitions for every configuration); `tradeCounts` the trades behind it.
 */
export function probabilityOfBacktestOverfitting(performance: readonly (readonly (number | null)[])[], tradeCounts: readonly (readonly number[])[]): Diagnostic<{ pbo: string; combinations: number; configurations: number; partitions: number }> {
  const configs = performance.length;
  const parts = performance[0]?.length ?? 0;
  if (configs < 2) return { status: "unavailable", reason: "needs_at_least_2_configurations" };
  if (parts < 4 || parts % 2 !== 0 || parts > 16) return { status: "unavailable", reason: "partitions_must_be_even_between_4_and_16:" + parts };
  for (let c = 0; c < configs; c += 1) {
    for (let s = 0; s < parts; s += 1) {
      if (performance[c]![s] === null || (tradeCounts[c]?.[s] ?? 0) < MIN_TRADES_PER_PBO_PARTITION) {
        return { status: "unavailable", reason: "partition_with_fewer_than_" + MIN_TRADES_PER_PBO_PARTITION + "_trades" };
      }
    }
  }
  const half = parts / 2;
  let combos = 0;
  let overfit = 0;
  const choose = (start: number, picked: number[]): void => {
    if (picked.length === half) {
      combos += 1;
      const inSet = new Set(picked);
      const score = (c: number, inSample: boolean): number => {
        let sum = 0;
        for (let s = 0; s < parts; s += 1) if (inSet.has(s) === inSample) sum += performance[c]![s]!;
        return sum / half;
      };
      let best = 0;
      for (let c = 1; c < configs; c += 1) if (score(c, true) > score(best, true)) best = c;
      const oos = performance.map((_, c) => score(c, false));
      const rank = oos.filter(v => v < oos[best]!).length + 1; // 1 = worst
      const omega = rank / (configs + 1);
      if (Math.log(omega / (1 - omega)) <= 0) overfit += 1;
      return;
    }
    for (let s = start; s < parts; s += 1) choose(s + 1, [...picked, s]);
  };
  choose(0, []);
  return { status: "computed", value: { pbo: r6(overfit / combos), combinations: combos, configurations: configs, partitions: parts }, caveats: ["partitions_are_contiguous_time_blocks_by_trade_entry", "double_precision_diagnostic"] };
}

/** Share of total positive gross profit contributed by the largest k trades (concentration / few-trade dependence). */
export function profitConcentration(returns: readonly number[], k = 1): Diagnostic<{ topKShare: string; k: number; trades: number }> {
  const gains = returns.filter(r => r > 0).sort((a, b) => b - a);
  const total = gains.reduce((a, b) => a + b, 0);
  if (returns.length === 0 || total === 0) return { status: "unavailable", reason: "no_profitable_closed_trades" };
  const caveats = returns.length < MIN_TRADES_FOR_INFERENCE ? ["statistically_insufficient_sample"] : [];
  return { status: "computed", value: { topKShare: r6(gains.slice(0, k).reduce((a, b) => a + b, 0) / total), k, trades: returns.length }, caveats };
}

/** Degradation between two stages of the same configuration (e.g. train → validation mean trade return). */
export function degradation(from: readonly number[], to: readonly number[]): Diagnostic<{ fromMean: string; toMean: string; ratio: string | null }> {
  if (from.length < MIN_TRADES_FOR_INFERENCE || to.length < MIN_TRADES_FOR_INFERENCE) {
    return { status: "unavailable", reason: "insufficient_closed_trades:" + from.length + "/" + to.length + " (minimum " + MIN_TRADES_FOR_INFERENCE + " each)" };
  }
  const a = from.reduce((x, y) => x + y, 0) / from.length;
  const b = to.reduce((x, y) => x + y, 0) / to.length;
  return { status: "computed", value: { fromMean: r6(a), toMean: r6(b), ratio: a === 0 ? null : r6(b / a) }, caveats: [] };
}

/** Parameter-neighbourhood stability: for each grid point, the spread of its neighbours' objective values. */
export function neighbourhoodStability(objectives: readonly (number | null)[], neighbours: readonly (readonly number[])[]): Diagnostic<{ perConfiguration: readonly { index: number; objective: string | null; neighbourMin: string | null; neighbourMax: string | null }[] }> {
  if (objectives.every(o => o === null)) return { status: "unavailable", reason: "no_configuration_has_an_objective_value" };
  const perConfiguration = objectives.map((o, index) => {
    const vals = (neighbours[index] ?? []).map(j => objectives[j]).filter((v): v is number => v !== null && v !== undefined);
    return { index, objective: o === null ? null : r6(o), neighbourMin: vals.length === 0 ? null : r6(Math.min(...vals)), neighbourMax: vals.length === 0 ? null : r6(Math.max(...vals)) };
  });
  return { status: "computed", value: { perConfiguration }, caveats: ["grid_is_pre_registered_and_small; neighbourhood = configurations differing in exactly one parameter"] };
}

/** Deterministic seeded PRNG (mulberry32) for negative controls; never Math.random. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
