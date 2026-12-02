import { decAdd, decCmp, decMax, decRatio, decSub, decSum } from "@vie-mavi/domain";

/**
 * Outcome statistics over COMPLETED results in chronological order
 * (definition version vie-outcomes-v1). Open, unfilled, expired, rejected
 * and watch-only items never enter these denominators.
 *
 * - win / loss / breakeven: value > 0 / < 0 / = 0;
 * - winRate = wins / completed (breakeven stays in the denominator);
 * - expectancy = mean value; profitFactor = Σ wins / |Σ losses| (null with
 *   no losses);
 * - streaks are chronological; a breakeven ends the active streak and starts
 *   neither; currentStreak is +n (wins) / −n (losses) / 0;
 * - cumulative curve = running sum of values (non-compounded); maxDrawdown is
 *   the largest peak-to-trough decline of that curve (same unit as values).
 */
export const OUTCOME_DEFINITION_VERSION = "vie-outcomes-v1";

export interface OutcomeStats {
  readonly definitionVersion: string;
  readonly completed: number;
  readonly wins: number;
  readonly losses: number;
  readonly breakeven: number;
  readonly winRate: string | null;
  readonly averageWin: string | null;
  readonly averageLoss: string | null;
  readonly expectancy: string | null;
  readonly profitFactor: string | null;
  readonly sum: string;
  /** Σ monetary P&L when supplied (portfolio); null otherwise. */
  readonly pnlSum: string | null;
  readonly averageR: string | null;
  readonly longestWinningStreak: number;
  readonly longestLosingStreak: number;
  readonly currentStreak: number;
  readonly cumulativeMaxDrawdown: string;
}

function mean(values: readonly string[]): string | null {
  return values.length === 0 ? null : decRatio(decSum(values), String(values.length));
}

export function outcomeStats(values: readonly string[], pnls: readonly string[] | null = null, rValues: readonly (string | null)[] = []): OutcomeStats {
  const wins = values.filter(v => decCmp(v, "0") > 0);
  const losses = values.filter(v => decCmp(v, "0") < 0);
  let longestWin = 0;
  let longestLoss = 0;
  let streak = 0;
  let sign = 0;
  let curve = "0";
  let peak = "0";
  let maxDd = "0";
  for (const v of values) {
    curve = decAdd(curve, v);
    peak = decMax(peak, curve);
    maxDd = decMax(maxDd, decSub(peak, curve));
    const s = decCmp(v, "0");
    if (s === 0) {
      sign = 0;
      streak = 0;
      continue;
    }
    streak = s === sign ? streak + 1 : 1;
    sign = s;
    if (s > 0) longestWin = Math.max(longestWin, streak);
    else longestLoss = Math.max(longestLoss, streak);
  }
  const sumLosses = decSum(losses);
  const r = rValues.filter((x): x is string => x !== null);
  return {
    definitionVersion: OUTCOME_DEFINITION_VERSION,
    completed: values.length,
    wins: wins.length,
    losses: losses.length,
    breakeven: values.length - wins.length - losses.length,
    winRate: values.length === 0 ? null : decRatio(String(wins.length), String(values.length)),
    averageWin: mean(wins),
    averageLoss: mean(losses),
    expectancy: mean(values),
    profitFactor: losses.length === 0 || decCmp(sumLosses, "0") === 0 ? null : decRatio(decSum(wins), decSub("0", sumLosses)),
    sum: decSum(values),
    pnlSum: pnls === null ? null : decSum(pnls),
    averageR: mean(r),
    longestWinningStreak: longestWin,
    longestLosingStreak: longestLoss,
    currentStreak: sign * streak,
    cumulativeMaxDrawdown: maxDd
  };
}

export type SampleAdequacy = "no_sample" | "statistically_insufficient" | "small_sample" | "research_sample";

/** < 30 completed: statistically insufficient; < 100: small sample. No size here implies production readiness. */
export function sampleAdequacy(completed: number): SampleAdequacy {
  if (completed === 0) return "no_sample";
  if (completed < 30) return "statistically_insufficient";
  if (completed < 100) return "small_sample";
  return "research_sample";
}
