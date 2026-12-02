import { TIMEFRAME_MS, type CandleTimeframe } from "@vie-mavi/domain";
import { hashObject } from "./hash.js";
import { METRIC_DEFINITION_VERSION } from "./metrics.js";
import { defaultS05Config, s05ConfigHash, validateS05Config, type S05Config } from "./s05.js";

/**
 * Frozen S05 real-data validation protocol. Written BEFORE any real data
 * exists in VIE and never tuned on it. Every research run on real data
 * (exchange or archive) must name a frozen protocol; its hash travels in the
 * run key.
 *
 * Rules encoded here:
 * - fixed calendar boundaries: train → validation → final out-of-sample;
 * - parameter selection only on train + validation (walk-forward, train-only
 *   choice per fold); nothing that touches the OOS window can select;
 * - the final OOS evaluation is one-shot per protocol and series (enforced in
 *   the database) and uses the configuration fixed before it;
 * - a series is evaluated only if its coverage report passes integrity and
 *   it has enough history after the 360-candle warm-up for every window;
 * - each venue/product/symbol is evaluated independently; cross-venue
 *   comparison happens only after the independent results exist;
 * - S05 is price-only and never uses RVOL (VIE-001 stays unresolved).
 */
export const S05_PROTOCOL_SCHEMA = "vie-s05-protocol-v1";

export interface CostScenario {
  readonly label: string;
  readonly feeBpsPerSide: string;
  readonly halfSpreadBps: string;
  readonly slippageBpsPerSide: string;
  readonly basis: string;
}

export interface S05Protocol {
  readonly schema: typeof S05_PROTOCOL_SCHEMA;
  readonly protocolId: string;
  readonly status: "frozen" | "test_fixture";
  readonly frozenAt: string;
  readonly timeframe: CandleTimeframe;
  readonly researchOnlyTimeframes: readonly CandleTimeframe[];
  readonly instruments: readonly string[];
  readonly baseConfig: S05Config;
  /** Pre-registered overrides of baseConfig evaluated by walk-forward (fixed before data). */
  readonly grid: readonly Partial<S05Config>[];
  readonly windows: {
    readonly warmupCandles: number;
    readonly trainEnd: string;
    readonly validationStart: string;
    readonly validationEnd: string;
    readonly oosStart: string;
    readonly oosEnd: string;
  };
  readonly minimums: { readonly trainCandlesAfterWarmup: number; readonly validationCandles: number; readonly oosCandles: number };
  readonly selection: {
    readonly method: "walk_forward_train_only";
    readonly objective: "net_expectancy";
    readonly costScenario: string;
    readonly trainDays: number;
    readonly testDays: number;
    readonly minimumTrainingTrades: number;
    readonly tieBreak: "lowest_grid_index";
  };
  readonly fill: { readonly model: "next-open-v1"; readonly latencyMs: number };
  readonly costs: { readonly primary: string; readonly scenarios: readonly CostScenario[] };
  readonly metrics: { readonly definitionVersion: string; readonly reported: readonly string[] };
  readonly dataRequirements: { readonly coverageIntegrity: "pass"; readonly allowedDataClasses: readonly string[] };
  readonly independence: string;
  readonly rvol: string;
}

export class ProtocolError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

const dayMs = (iso: string): number => {
  const ms = Date.parse(iso + "T00:00:00.000Z");
  if (!Number.isFinite(ms)) throw new ProtocolError("Invalid protocol date " + iso);
  return ms;
};

/** Boundaries as half-open millisecond windows. */
export function protocolWindows(p: S05Protocol): { train: { endMs: number }; validation: { startMs: number; endMs: number }; oos: { startMs: number; endMs: number } } {
  const trainEnd = dayMs(p.windows.trainEnd) + 86_400_000;
  const validation = { startMs: dayMs(p.windows.validationStart), endMs: dayMs(p.windows.validationEnd) + 86_400_000 };
  const oos = { startMs: dayMs(p.windows.oosStart), endMs: dayMs(p.windows.oosEnd) + 86_400_000 };
  if (!(trainEnd <= validation.startMs && validation.endMs <= oos.startMs && oos.startMs < oos.endMs)) {
    throw new ProtocolError("Protocol windows must be ordered train < validation < out-of-sample and must not overlap.");
  }
  return { train: { endMs: trainEnd }, validation, oos };
}

export function validateProtocol(p: S05Protocol): S05Protocol {
  if (p.schema !== S05_PROTOCOL_SCHEMA) throw new ProtocolError("Unknown protocol schema.");
  if (p.status !== "frozen" && p.status !== "test_fixture") throw new ProtocolError("A protocol must be frozen before use.");
  validateS05Config(p.baseConfig);
  for (const override of p.grid) validateS05Config({ ...p.baseConfig, ...override, strategyId: p.baseConfig.strategyId, timeframe: p.baseConfig.timeframe } as S05Config);
  if (p.baseConfig.timeframe !== p.timeframe) throw new ProtocolError("Base configuration timeframe must equal the protocol timeframe.");
  const maxLookback = Math.max(...p.baseConfig.lookbacks);
  if (p.windows.warmupCandles < maxLookback) throw new ProtocolError("Warm-up must cover the longest Donchian lookback (" + maxLookback + ").");
  protocolWindows(p);
  if (!p.costs.scenarios.some(s => s.label === p.selection.costScenario)) throw new ProtocolError("Selection cost scenario is not declared.");
  return p;
}

export function protocolHash(p: S05Protocol): string {
  return hashObject(validateProtocol(p));
}

export type ProtocolPhase = "selection" | "validation" | "final_oos";

/**
 * Refuses any window that would let out-of-sample data influence selection.
 * selection/validation windows must end at or before the validation end; the
 * final OOS window must be exactly the protocol's OOS window.
 */
export function assertProtocolWindow(p: S05Protocol, window: { startMs: number; endMs: number }, phase: ProtocolPhase): void {
  const w = protocolWindows(p);
  if (window.endMs <= window.startMs) throw new ProtocolError("Empty window.");
  if (phase === "final_oos") {
    if (window.startMs !== w.oos.startMs || window.endMs !== w.oos.endMs) throw new ProtocolError("The final out-of-sample run must use exactly the protocol OOS window.");
    return;
  }
  if (window.endMs > w.validation.endMs) {
    throw new ProtocolError("Out-of-sample data cannot enter " + phase + ": window ends after the validation end (" + p.windows.validationEnd + ").");
  }
  if (phase === "validation" && (window.startMs < w.validation.startMs)) throw new ProtocolError("Validation runs must stay inside the validation window.");
  if (phase === "selection" && window.endMs > w.validation.endMs) throw new ProtocolError("Selection cannot use data after the validation end.");
}

export interface EligibilityInput {
  readonly integrityStatus: "pass" | "fail";
  readonly integrityFailures: readonly string[];
  readonly dataClass: string;
  readonly firstCandleMs: number | null;
  readonly lastCandleMs: number | null;
  readonly timeframe: CandleTimeframe;
}

export interface Eligibility {
  readonly eligible: boolean;
  readonly reasons: readonly string[];
  readonly evaluableFromMs: number | null;
  readonly candles: { readonly warmup: number; readonly trainAfterWarmup: number; readonly validation: number; readonly oos: number };
}

/** Whether a series has the integrity and the history the protocol requires (counts are candle slots, not assumptions about gaps). */
export function assessS05Eligibility(p: S05Protocol, input: EligibilityInput): Eligibility {
  const reasons: string[] = [];
  const tf = TIMEFRAME_MS[input.timeframe];
  const w = protocolWindows(p);
  if (input.timeframe !== p.timeframe) reasons.push("timeframe_not_in_protocol:" + input.timeframe);
  if (input.integrityStatus !== "pass") reasons.push("coverage_integrity_failed:" + input.integrityFailures.join(","));
  if (!p.dataRequirements.allowedDataClasses.includes(input.dataClass)) reasons.push("data_class_not_allowed:" + input.dataClass);
  if (input.firstCandleMs === null || input.lastCandleMs === null) {
    reasons.push("no_history");
    return { eligible: false, reasons, evaluableFromMs: null, candles: { warmup: 0, trainAfterWarmup: 0, validation: 0, oos: 0 } };
  }
  const slots = (from: number, to: number): number => Math.max(0, Math.floor((Math.min(to, input.lastCandleMs! + tf) - Math.max(from, input.firstCandleMs!)) / tf));
  const evaluableFrom = input.firstCandleMs + p.windows.warmupCandles * tf;
  const trainAfterWarmup = slots(evaluableFrom, w.train.endMs);
  const validation = slots(w.validation.startMs, w.validation.endMs);
  const oos = slots(w.oos.startMs, w.oos.endMs);
  if (trainAfterWarmup < p.minimums.trainCandlesAfterWarmup) reasons.push("insufficient_training_history:" + trainAfterWarmup + "<" + p.minimums.trainCandlesAfterWarmup);
  if (validation < p.minimums.validationCandles) reasons.push("insufficient_validation_history:" + validation + "<" + p.minimums.validationCandles);
  if (oos < p.minimums.oosCandles) reasons.push("insufficient_oos_history:" + oos + "<" + p.minimums.oosCandles);
  return { eligible: reasons.length === 0, reasons, evaluableFromMs: evaluableFrom, candles: { warmup: p.windows.warmupCandles, trainAfterWarmup, validation, oos } };
}

/**
 * The frozen v1 protocol (also stored as config/s05-real-data-protocol.v1.json).
 * Boundaries and the grid were fixed on 2026-12-01 before any real data was
 * collected. Cost scenarios are labelled SENSITIVITY ASSUMPTIONS (the SFI
 * working paper stress-tested 10/25/50 bps); they are not venue costs, and a
 * primary net result needs an owner-approved venue fee schedule.
 */
export function s05ProtocolV1(): S05Protocol {
  const base = defaultS05Config("1d");
  return {
    schema: S05_PROTOCOL_SCHEMA,
    protocolId: "s05-real-data-v1",
    status: "frozen",
    frozenAt: "2026-12-01",
    timeframe: "1d",
    researchOnlyTimeframes: ["4h"],
    instruments: ["BTCUSDT", "ETHUSDT", "SOLUSDT"],
    baseConfig: base,
    grid: [
      {},
      { entryScoreThreshold: "0.75" },
      { entryScoreThreshold: "1" },
      { exitScoreThreshold: "0.25" },
      { stop: { source: "low", lookback: 60, trailing: true } },
      { entryScoreThreshold: "0.75", stop: { source: "low", lookback: 60, trailing: true } }
    ],
    windows: { warmupCandles: 360, trainEnd: "2022-12-31", validationStart: "2023-01-01", validationEnd: "2023-12-31", oosStart: "2024-01-01", oosEnd: "2026-11-30" },
    minimums: { trainCandlesAfterWarmup: 365, validationCandles: 330, oosCandles: 700 },
    selection: { method: "walk_forward_train_only", objective: "net_expectancy", costScenario: "stress-25bps-round-trip", trainDays: 730, testDays: 182, minimumTrainingTrades: 5, tieBreak: "lowest_grid_index" },
    fill: { model: "next-open-v1", latencyMs: 60_000 },
    costs: {
      primary: "owner_approved_venue_fee_schedule_required (not yet available: net results are labelled scenario-based)",
      scenarios: [
        { label: "stress-10bps-round-trip", feeBpsPerSide: "4", halfSpreadBps: "0.5", slippageBpsPerSide: "0.5", basis: "sensitivity assumption" },
        { label: "stress-25bps-round-trip", feeBpsPerSide: "10", halfSpreadBps: "1", slippageBpsPerSide: "1.5", basis: "sensitivity assumption" },
        { label: "stress-50bps-round-trip", feeBpsPerSide: "20", halfSpreadBps: "2", slippageBpsPerSide: "3", basis: "sensitivity assumption" }
      ]
    },
    metrics: {
      definitionVersion: METRIC_DEFINITION_VERSION,
      reported: ["completed", "winRate", "expectancy(net)", "profitFactor(net)", "grossExpectancy", "maxDrawdown", "streaks", "averageR", "exitReasons", "costs", "sampleAdequacy"]
    },
    dataRequirements: { coverageIntegrity: "pass", allowedDataClasses: ["exchange", "local_import"] },
    independence: "Each venue × product × symbol is evaluated separately; cross-venue comparison only after all independent results exist; no pooling.",
    rvol: "S05 is price-only; VIE-001 RVOL parameters are unresolved and are not used."
  };
}

/** Config hash of the base configuration (for manifests). */
export function protocolBaseConfigHash(p: S05Protocol): string {
  return s05ConfigHash(p.baseConfig);
}
