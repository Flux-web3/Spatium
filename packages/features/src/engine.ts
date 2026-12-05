import {
  TIMEFRAME_MS,
  dec,
  decAbs,
  decAdd,
  decCmp,
  decIsZero,
  decRatio,
  decSub,
  decSum
} from "@vie-mavi/domain";
import {
  baselinePolicyHash,
  computeBaselineV2,
  hashObject,
  proposedBaselinePolicy,
  type BaselinePolicyDocument,
  type BaselineV2Observation,
  type ObservationFlag,
  type VolumeObservation
} from "@vie-mavi/research";
import type { FeatureBar, FeatureSeries, SeriesIdentity, DataClass, FeatureTimeframe } from "./bars.js";
import { FEATURE_ENGINE_VERSION, featureDefinitionHash, getFeature, type FeatureDefinition } from "./registry.js";

export type Availability =
  | "available"
  | "missing_input"
  | "insufficient_history"
  | "stale_input"
  | "incomplete_input"
  | "degraded_input"
  | "sequence_gap"
  | "unverified_mapping"
  | "unsupported_timeframe"
  | "invalid_provenance"
  | "not_reported"
  | "zero_denominator"
  | "below_floor"
  | "classification_insufficient"
  | "insufficient_trades"
  | "missing_counterpart"
  | "incompatible_pair"
  | "mixed_data_class"
  | "not_in_allowlist"
  | "insufficient_qualified_series"
  | "insufficient_aligned_observations";

export type FeatureValue = string | number | boolean | null | readonly string[] | readonly Record<string, unknown>[];

export interface InputRef {
  readonly kind: "trade_aggregate_bars" | "candle_bars" | "feature_observation" | "baseline_observation";
  readonly ref: string;
  readonly firstOpenTimeMs: number | null;
  readonly lastOpenTimeMs: number | null;
  readonly count: number;
  readonly hash: string;
}

export interface BaselineRef {
  readonly policyId: string;
  readonly policyVersion: string;
  readonly policyHash: string;
  readonly provisional: boolean;
  readonly status: string;
  readonly observationHash: string;
  readonly inputHash: string;
}

export interface FeatureObservation {
  readonly schema: "vie-feature-observation-v1";
  readonly engineVersion: typeof FEATURE_ENGINE_VERSION;
  readonly featureId: string;
  readonly featureVersion: string;
  readonly definitionHash: string;
  readonly series: readonly SeriesIdentity[];
  readonly scopeKey: string;
  readonly timeframe: FeatureTimeframe;
  readonly observationOpenTimeMs: number;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly availability: Availability;
  readonly reasons: readonly string[];
  readonly values: Readonly<Record<string, FeatureValue>>;
  readonly inputs: readonly InputRef[];
  readonly baseline: BaselineRef | null;
  readonly dataClass: DataClass | "mixed";
  readonly evidenceClass: "fixture_not_evidence" | "real_data_research_not_validated";
  /** Deterministic calculation identity: definition × scope × timeframe × window. */
  readonly identityHash: string;
  /** Hash of the complete observation (values, inputs, availability). */
  readonly observationHash: string;
}

const STATE_AVAILABILITY: Record<FeatureBar["state"], Availability> = {
  complete: "available", degraded: "degraded_input", incomplete: "incomplete_input", missing: "missing_input", stale: "stale_input",
  sequence_gap: "sequence_gap", unverified_mapping: "unverified_mapping"
};

export function evidenceClassOf(dc: DataClass | "mixed"): FeatureObservation["evidenceClass"] {
  return dc === "exchange" || dc === "local_import" ? "real_data_research_not_validated" : "fixture_not_evidence";
}

export function scopeKeyOf(series: readonly SeriesIdentity[]): string {
  return series.map(s => s.seriesKind + ":" + s.seriesRef).sort().join("|");
}

/** Assemble an observation with deterministic identity and hash. */
export function makeObservation(input: {
  readonly definition: FeatureDefinition;
  readonly series: readonly SeriesIdentity[];
  readonly timeframe: FeatureTimeframe;
  readonly openTimeMs: number;
  readonly availability: Availability;
  readonly reasons: readonly string[];
  readonly values: Readonly<Record<string, FeatureValue>>;
  readonly inputs: readonly InputRef[];
  readonly baseline: BaselineRef | null;
}): FeatureObservation {
  const definitionHash = featureDefinitionHash(input.definition);
  const classes = [...new Set(input.series.map(s => s.dataClass))];
  const dataClass: DataClass | "mixed" = classes.length === 1 ? classes[0]! : "mixed";
  const scopeKey = scopeKeyOf(input.series);
  const identityHash = hashObject({ definitionHash, scopeKey, timeframe: input.timeframe, openTimeMs: input.openTimeMs });
  const tf = TIMEFRAME_MS[input.timeframe];
  const body = {
    schema: "vie-feature-observation-v1" as const, engineVersion: FEATURE_ENGINE_VERSION, featureId: input.definition.featureId, featureVersion: input.definition.version,
    definitionHash, series: [...input.series].sort((a, b) => scopeKeyOf([a]).localeCompare(scopeKeyOf([b]))), scopeKey, timeframe: input.timeframe,
    observationOpenTimeMs: input.openTimeMs, windowStartMs: input.openTimeMs, windowEndMs: input.openTimeMs + tf,
    availability: input.availability, reasons: [...new Set(input.reasons)].sort(), values: input.availability === "available" ? input.values : input.values,
    inputs: input.inputs, baseline: input.baseline, dataClass, evidenceClass: evidenceClassOf(dataClass), identityHash
  };
  return { ...body, observationHash: hashObject(body) };
}

export function tradeDerivedBaselinePolicy(): BaselinePolicyDocument {
  const p = proposedBaselinePolicy();
  return { ...p, version: p.version + "-trade-derived", volume: { measure: "quote_turnover", provenance: "trade_derived" } };
}

/** The VIE-001 policy that matches a series' provenance (never substituted). */
export function baselinePolicyFor(identity: SeriesIdentity): BaselinePolicyDocument {
  return identity.seriesKind === "trade_aggregate" ? tradeDerivedBaselinePolicy() : proposedBaselinePolicy();
}

const ratio = (a: string, b: string): string | null => (decIsZero(b) ? null : dec(decRatio(a, b)));
const returnOf = (bar: FeatureBar): string | null => (bar.open === null || bar.close === null || decIsZero(bar.open) ? null : dec(decSub(decRatio(bar.close, bar.open), "1")));
const ge = (a: string, b: string | number): boolean => decCmp(a, String(b)) >= 0;
const le = (a: string, b: string | number): boolean => decCmp(a, String(b)) <= 0;

interface RvolResult {
  readonly availability: Availability;
  readonly reasons: string[];
  readonly rvol: string | null;
  readonly baseline: BaselineV2Observation | null;
}

/**
 * Feature computation for ONE series. Every evaluation at open time t sees
 * only bars with open time <= t (enforced by `bar()`); results are therefore
 * identical when later data is appended or the history is truncated after t.
 */
export class SeriesFeatureEngine {
  private readonly tf: number;
  private readonly rvolMemo = new Map<number, RvolResult>();
  private readonly policy: BaselinePolicyDocument;

  public constructor(public readonly series: FeatureSeries, policy?: BaselinePolicyDocument) {
    this.tf = TIMEFRAME_MS[series.timeframe];
    this.policy = policy ?? baselinePolicyFor(series.identity);
    if (this.policy.volume.provenance !== (series.identity.seriesKind === "trade_aggregate" ? "trade_derived" : "candle")) {
      throw new RangeError("Baseline policy provenance " + this.policy.volume.provenance + " does not match the series kind " + series.identity.seriesKind + " (never substituted).");
    }
  }

  private bar(t: number, asOf: number): FeatureBar | undefined {
    if (t > asOf) throw new Error("Future data access refused: " + t + " > " + asOf);
    return this.series.bars.get(t);
  }

  private barsInput(bars: readonly FeatureBar[]): InputRef {
    const sorted = [...bars].sort((a, b) => a.openTimeMs - b.openTimeMs);
    return {
      kind: this.series.identity.seriesKind === "trade_aggregate" ? "trade_aggregate_bars" : "candle_bars",
      ref: this.series.identity.seriesRef,
      firstOpenTimeMs: sorted[0]?.openTimeMs ?? null,
      lastOpenTimeMs: sorted.at(-1)?.openTimeMs ?? null,
      count: sorted.length,
      hash: hashObject(sorted.map(b => b.inputHash))
    };
  }

  private obs(id: string, t: number, availability: Availability, reasons: readonly string[], values: Record<string, FeatureValue>, bars: readonly FeatureBar[], baseline: BaselineV2Observation | null = null, extraInputs: readonly InputRef[] = []): FeatureObservation {
    const definition = getFeature(id);
    const supported = definition.timeframes.includes(this.series.timeframe);
    const kindOk = definition.inputKinds.includes(this.series.identity.seriesKind);
    const finalAvailability: Availability = !supported ? "unsupported_timeframe" : !kindOk ? "invalid_provenance" : availability;
    const finalReasons = !supported ? ["timeframe_not_supported:" + this.series.timeframe] : !kindOk ? ["requires_" + definition.inputKinds.join("_or_") + "_input"] : reasons;
    const inputs: InputRef[] = [this.barsInput(bars), ...extraInputs];
    const bRef: BaselineRef | null = baseline === null ? null : {
      policyId: baseline.policyId, policyVersion: baseline.policyVersion, policyHash: baseline.policyHash, provisional: baseline.provisional,
      status: baseline.status, observationHash: baseline.observationHash, inputHash: baseline.inputHash
    };
    if (baseline !== null) inputs.push({ kind: "baseline_observation", ref: baseline.policyVersion, firstOpenTimeMs: baseline.observationOpenTimeMs, lastOpenTimeMs: baseline.observationOpenTimeMs, count: baseline.sampleCount, hash: baseline.observationHash });
    return makeObservation({ definition, series: [this.series.identity], timeframe: this.series.timeframe, openTimeMs: t,
      availability: finalAvailability, reasons: finalReasons, values: finalAvailability === "available" ? values : nullValues(values), inputs, baseline: bRef });
  }

  /** Current-bar eligibility common to all window features. */
  private barCheck(bar: FeatureBar | undefined, t: number): { availability: Availability; reasons: string[] } {
    if (bar === undefined) return { availability: "missing_input", reasons: ["no_bar_at_" + new Date(t).toISOString()] };
    const a = STATE_AVAILABILITY[bar.state];
    return { availability: a, reasons: a === "available" ? [] : ["bar_state:" + bar.state, ...bar.reasons] };
  }

  // --------------------------------------------------------------- A1 RVOL
  public rvolAt(t: number): RvolResult {
    const memo = this.rvolMemo.get(t);
    if (memo !== undefined) return memo;
    const id = this.series.identity;
    const key = { venue: id.venue, productType: id.productType, symbol: id.instrument, timeframe: this.series.timeframe };
    const DAY = 86_400_000;
    // Only the current window and its seven aligned candidates are passed: the baseline engine cannot see anything else.
    const observations = new Map<number, VolumeObservation>();
    for (const at of [t, ...[1, 2, 3, 4, 5, 6, 7].map(k => t - k * DAY)]) {
      const b = this.bar(at, t);
      if (b === undefined || b.state === "missing") continue;
      const flags: ObservationFlag[] = b.state === "stale" ? ["stale"] : b.state === "sequence_gap" ? ["sequence_gap"] : b.state === "unverified_mapping" ? ["unverified_mapping"] : b.state === "degraded" ? ["degraded"] : [];
      observations.set(at, { series: key, openTimeMs: at, closeTimeMs: at + this.tf, measure: "quote_turnover", provenance: this.policy.volume.provenance,
        value: b.quoteTurnover, final: b.state !== "incomplete", flags });
    }
    const baseline = computeBaselineV2({ series: key, observations, historyStartMs: this.series.historyStartMs, observationOpenTimeMs: t, evaluatedAtMs: t + this.tf, policy: this.policy });
    const map: Record<string, Availability> = {
      ready: "available", warmup: "insufficient_history", insufficient_sample: "insufficient_history", current_missing: "missing_input",
      current_volume_unreported: "not_reported", current_incomplete: "incomplete_input", current_stale: "stale_input", current_maintenance: "missing_input",
      current_unverified_mapping: "unverified_mapping", zero_baseline: "zero_denominator", below_floor: "below_floor", unsupported_timeframe: "unsupported_timeframe"
    };
    let availability = map[baseline.status] ?? "missing_input";
    const reasons = availability === "available" ? [] : ["baseline:" + baseline.status + (baseline.statusReason === null ? "" : ":" + baseline.statusReason)];
    // A degraded or gap-affected current bar is never "available" even if the baseline engine had a value.
    const cur = this.bar(t, t);
    if (availability === "available" && cur !== undefined && cur.state !== "complete") {
      availability = STATE_AVAILABILITY[cur.state];
      reasons.push("bar_state:" + cur.state);
    }
    const result: RvolResult = { availability, reasons, rvol: availability === "available" ? baseline.relativeVolume : null, baseline };
    this.rvolMemo.set(t, result);
    return result;
  }

  public rvol(t: number): FeatureObservation {
    const d = getFeature("vie.rvol");
    const r = this.rvolAt(t);
    const cur = this.bar(t, t);
    const values: Record<string, FeatureValue> = {
      rvol: r.rvol, currentTurnover: r.baseline?.rawVolume ?? null, baselineMean: r.baseline?.baselineMean ?? null, sampleCount: r.baseline?.sampleCount ?? 0,
      requiredSamples: r.baseline?.requiredSamples ?? 0,
      // Trade sample of the current window (null when not measured): evidence for the minimum-trade severity cap downstream.
      tradeCount: r.rvol === null ? null : cur?.tradeCount ?? null,
      activityState: r.rvol === null ? null : ge(r.rvol, d.parameters["highRvol"]!) ? "high" : le(r.rvol, d.parameters["lowRvol"]!) ? "low" : "normal"
    };
    const used = [cur, ...(r.baseline?.sampleOpenTimes ?? []).map(s => this.bar(s, t))].filter((b): b is FeatureBar => b !== undefined);
    return this.obs("vie.rvol", t, r.availability, r.reasons, values, used, r.baseline);
  }

  private regimeOf(rvol: string, p: FeatureDefinition["parameters"]): "quiet" | "contracting" | "normal" | "expanding" {
    if (ge(rvol, p["expansionRvol"]!)) return "expanding";
    if (le(rvol, p["quietRvol"]!)) return "quiet";
    if (le(rvol, p["contractionRvol"]!)) return "contracting";
    return "normal";
  }

  // --------------------------------------------------------------- A2 dynamics
  public volumeDynamics(t: number): FeatureObservation {
    const p = getFeature("vie.volume_dynamics").parameters;
    const r = this.rvolAt(t);
    const cur = this.bar(t, t);
    if (r.availability !== "available" || r.rvol === null) return this.obs("vie.volume_dynamics", t, r.availability, r.reasons, emptyDynamics(), cur === undefined ? [] : [cur], r.baseline);
    const regime = this.regimeOf(r.rvol, p);
    const used: FeatureBar[] = [cur!];
    let runExp = 0;
    let runCon = 0;
    let truncated = false;
    const maxLook = Number(p["maxRunLookback"]);
    // Expansion and contraction runs ending at t.
    for (const side of ["expanding", "contracting"] as const) {
      let n = 0;
      for (let k = 0; k < maxLook; k += 1) {
        const rr = this.rvolAt(t - k * this.tf);
        if (rr.availability !== "available" || rr.rvol === null) { if (k > 0 && n === k) truncated = true; break; }
        const g = this.regimeOf(rr.rvol, p);
        const match = side === "expanding" ? g === "expanding" : g === "contracting" || g === "quiet";
        if (!match) break;
        n += 1;
      }
      if (side === "expanding") runExp = n; else runCon = n;
    }
    const prev = this.rvolAt(t - this.tf);
    const prevBar = this.bar(t - this.tf, t);
    if (prevBar !== undefined) used.push(prevBar);
    const previousRegime = prev.availability === "available" && prev.rvol !== null ? this.regimeOf(prev.rvol, p) : null;
    let previousExpansionRun: number | null = null;
    if (previousRegime !== null) {
      let n = 0;
      for (let k = 1; k <= maxLook; k += 1) {
        const q = this.rvolAt(t - k * this.tf);
        if (q.availability !== "available" || q.rvol === null || this.regimeOf(q.rvol, p) !== "expanding") break;
        n += 1;
      }
      previousExpansionRun = n;
    }
    let turnoverChange: string | null = null;
    const reasons: string[] = [];
    if (prevBar !== undefined && prevBar.state === "complete" && prevBar.quoteTurnover !== null && cur!.quoteTurnover !== null) {
      turnoverChange = ratio(cur!.quoteTurnover, prevBar.quoteTurnover);
      if (turnoverChange === null) reasons.push("previous_turnover_zero");
    } else reasons.push("previous_window_unavailable");
    const abrupt = turnoverChange === null ? null : ge(turnoverChange, p["abruptUpRatio"]!) ? "up" : le(turnoverChange, p["abruptDownRatio"]!) ? "down" : "none";
    const sustained = Number(p["sustainedRuns"]);
    const expansionKind = regime !== "expanding" ? "none" : runExp === 1 ? "single_window_spike" : runExp >= sustained ? "sustained" : "developing";
    const acceleration = regime !== "expanding" || previousRegime === null || prev.rvol === null ? null
      : decCmp(r.rvol, prev.rvol) > 0 ? "accelerating" : decCmp(r.rvol, prev.rvol) < 0 ? "decelerating" : "steady";
    let decay = false;
    if (regime !== "expanding") {
      for (let k = 1; k <= Number(p["decayLookback"]) && !decay; k += 1) {
        const back = this.rvolAt(t - k * this.tf);
        if (back.availability !== "available" || back.rvol === null) break;
        if (ge(back.rvol, p["spikeRvol"]!)) decay = true;
        else if (this.regimeOf(back.rvol, p) === "expanding") {
          let n = 0;
          for (let j = k; j < k + maxLook; j += 1) {
            const q = this.rvolAt(t - j * this.tf);
            if (q.availability !== "available" || q.rvol === null || this.regimeOf(q.rvol, p) !== "expanding") break;
            n += 1;
          }
          if (n >= sustained) decay = true;
        }
      }
    }
    return this.obs("vie.volume_dynamics", t, "available", reasons, {
      regime, previousRegime, previousRvol: prev.availability === "available" ? prev.rvol : null, previousExpansionRun, transition: previousRegime !== null && previousRegime !== regime, consecutiveExpansion: runExp, consecutiveContraction: runCon,
      runTruncated: truncated, expansionKind, turnoverChange, abruptChange: abrupt, acceleration, decayAfterSurge: decay
    }, used, r.baseline);
  }

  // --------------------------------------------------------------- A3 persistence
  public volumePersistence(t: number): FeatureObservation {
    const p = getFeature("vie.volume_persistence").parameters;
    const w = Number(p["persistenceWindow"]);
    const used: FeatureBar[] = [];
    const states: ("high" | "low" | "unavailable")[] = [];
    for (let k = w - 1; k >= 0; k -= 1) {
      const at = t - k * this.tf;
      const b = this.bar(at, t);
      if (b !== undefined) used.push(b);
      const rr = this.rvolAt(at);
      states.push(rr.availability !== "available" || rr.rvol === null ? "unavailable" : ge(rr.rvol, p["expansionRvol"]!) ? "high" : "low");
    }
    const eligible = states.filter(s => s !== "unavailable").length;
    const values = { eligibleWindows: eligible, unavailableWindows: w - eligible, highWindows: states.filter(s => s === "high").length };
    if (t - (w - 1) * this.tf < this.series.historyStartMs) return this.obs("vie.volume_persistence", t, "insufficient_history", ["history_shorter_than_window"], { ...values, runs: null, longestRun: null, failedBursts: null, pattern: null }, used);
    if (decCmp(decRatio(String(eligible), String(w)), String(p["minEligibleFraction"])) < 0) {
      return this.obs("vie.volume_persistence", t, "incomplete_input", ["eligible_fraction_below_" + String(p["minEligibleFraction"])], { ...values, runs: null, longestRun: null, failedBursts: null, pattern: null }, used);
    }
    const runs: { start: number; len: number }[] = [];
    let i = 0;
    while (i < states.length) {
      if (states[i] === "high") {
        let j = i;
        while (j < states.length && states[j] === "high") j += 1;
        runs.push({ start: i, len: j - i });
        i = j;
      } else i += 1;
    }
    const failed = runs.filter(r => r.len <= Number(p["failedBurstMaxRun"]) && states[r.start + r.len] === "low").length;
    const last = runs.at(-1);
    const sustainedNow = last !== undefined && last.start + last.len === states.length && last.len >= Number(p["sustainedRuns"]);
    const pattern = sustainedNow ? "sustained" : failed >= Number(p["repeatedBurstMin"]) ? "repeated_failed_bursts" : runs.length >= 2 ? "recurring" : runs.length === 1 ? "isolated" : "none";
    return this.obs("vie.volume_persistence", t, "available", [], { ...values, runs: runs.length, longestRun: Math.max(0, ...runs.map(r => r.len)), failedBursts: failed, pattern }, used);
  }

  // --------------------------------------------------------------- trade activity
  public tradeActivity(t: number): FeatureObservation {
    const p = getFeature("vie.trade_activity").parameters;
    const cur = this.bar(t, t);
    const c = this.barCheck(cur, t);
    const empty = { tradeCount: null, tradeCountChange: null, turnoverChange: null, avgTradeNotional: null, previousAvgTradeNotional: null, driver: null };
    if (c.availability !== "available") return this.obs("vie.trade_activity", t, c.availability, c.reasons, empty, cur === undefined ? [] : [cur]);
    if (cur!.tradeCount === null || cur!.quoteTurnover === null) return this.obs("vie.trade_activity", t, "not_reported", ["trade_count_or_turnover_not_reported"], empty, [cur!]);
    const prev = this.bar(t - this.tf, t);
    const avg = cur!.tradeCount === 0 ? null : ratio(cur!.quoteTurnover, String(cur!.tradeCount));
    if (prev === undefined || prev.state !== "complete" || prev.tradeCount === null || prev.quoteTurnover === null) {
      return this.obs("vie.trade_activity", t, "insufficient_history", ["previous_window_unavailable"], { ...empty, tradeCount: cur!.tradeCount, avgTradeNotional: avg }, prev === undefined ? [cur!] : [cur!, prev]);
    }
    const tc = prev.tradeCount === 0 ? null : ratio(String(cur!.tradeCount), String(prev.tradeCount));
    const qc = ratio(cur!.quoteTurnover, prev.quoteTurnover);
    const reasons = [...(tc === null ? ["previous_trade_count_zero"] : []), ...(qc === null ? ["previous_turnover_zero"] : [])];
    const th = p["changeRatio"]!;
    const driver = tc === null || qc === null ? null : ge(qc, th) && !ge(tc, th) ? "turnover_led" : ge(tc, th) && !ge(qc, th) ? "trade_count_led" : ge(tc, th) && ge(qc, th) ? "both" : "neither";
    return this.obs("vie.trade_activity", t, "available", reasons, {
      tradeCount: cur!.tradeCount, tradeCountChange: tc, turnoverChange: qc, avgTradeNotional: avg,
      previousAvgTradeNotional: prev.tradeCount === 0 ? null : ratio(prev.quoteTurnover, String(prev.tradeCount)), driver
    }, [cur!, prev]);
  }

  // --------------------------------------------------------------- B1-B3, B6 flow
  public aggressorFlow(t: number): FeatureObservation {
    const cur = this.bar(t, t);
    const c = this.barCheck(cur, t);
    const empty = { buyTurnover: null, sellTurnover: null, unknownTurnover: null, buyTrades: null, sellTrades: null, unknownTrades: null, coverage: null, unknownShare: null, buyShareOfKnown: null, sellShareOfKnown: null, classificationStatus: null };
    if (c.availability !== "available") return this.obs("vie.aggressor_flow", t, c.availability, c.reasons, empty, cur === undefined ? [] : [cur]);
    const f = cur!.flow;
    if (f.status === "not_reported" || f.positive === null || f.negative === null || f.unknown === null) return this.obs("vie.aggressor_flow", t, "not_reported", ["aggressor_breakdown_not_reported"], empty, [cur!]);
    const known = decAdd(f.positive, f.negative);
    const total = decAdd(known, f.unknown);
    const reasons = [...(decIsZero(total) ? ["zero_turnover"] : []), ...(decIsZero(known) && !decIsZero(total) ? ["no_classified_turnover"] : [])];
    return this.obs("vie.aggressor_flow", t, "available", reasons, {
      buyTurnover: f.positive, sellTurnover: f.negative, unknownTurnover: f.unknown, buyTrades: f.positiveCount, sellTrades: f.negativeCount, unknownTrades: f.unknownCount,
      coverage: ratio(known, total), unknownShare: ratio(f.unknown, total), buyShareOfKnown: ratio(f.positive, known), sellShareOfKnown: ratio(f.negative, known),
      classificationStatus: f.status
    }, [cur!]);
  }

  /** Eligibility of one window's delta (shared by delta, CVD and flow/price). */
  private deltaWindow(b: FeatureBar | undefined, t: number, minCoverage: string, minTrades: number | null): { availability: Availability; reasons: string[]; delta: string | null; known: string | null; coverage: string | null; trades: number | null } {
    const c = this.barCheck(b, t);
    if (c.availability !== "available") return { ...c, delta: null, known: null, coverage: null, trades: null };
    const f = b!.flow;
    if (f.status === "not_reported" || f.positive === null || f.negative === null || f.unknown === null) return { availability: "not_reported", reasons: ["aggressor_breakdown_not_reported"], delta: null, known: null, coverage: null, trades: null };
    const known = decAdd(f.positive, f.negative);
    const total = decAdd(known, f.unknown);
    const coverage = ratio(known, total);
    const delta = dec(decSub(f.positive, f.negative));
    const trades = b!.tradeCount;
    if (coverage === null) return { availability: "zero_denominator", reasons: ["zero_turnover"], delta, known, coverage, trades };
    if (decCmp(coverage, minCoverage) < 0) return { availability: "classification_insufficient", reasons: ["classification_coverage_" + coverage + "_below_" + minCoverage], delta, known, coverage, trades };
    if (minTrades !== null && (trades === null || trades < minTrades)) return { availability: "insufficient_trades", reasons: ["trades_" + String(trades) + "_below_" + minTrades], delta, known, coverage, trades };
    if (decIsZero(known)) return { availability: "zero_denominator", reasons: ["no_classified_turnover"], delta, known, coverage, trades };
    return { availability: "available", reasons: [], delta, known, coverage, trades };
  }

  // --------------------------------------------------------------- B4/B5
  public volumeDelta(t: number): FeatureObservation {
    const p = getFeature("vie.volume_delta").parameters;
    const cur = this.bar(t, t);
    const d = this.deltaWindow(cur, t, String(p["minClassificationCoverage"]), Number(p["minTrades"]));
    const deltaRatio = d.availability === "available" ? ratio(d.delta!, d.known!) : null;
    const dominance = deltaRatio === null ? null : ge(deltaRatio, p["dominanceRatio"]!) ? "buy_dominant" : le(deltaRatio, "-" + String(p["dominanceRatio"])) ? "sell_dominant" : "balanced";
    return this.obs("vie.volume_delta", t, d.availability, d.reasons, { delta: d.delta, deltaRatio, knownTurnover: d.known, coverage: d.coverage, dominance, trades: d.trades }, cur === undefined ? [] : [cur]);
  }

  // --------------------------------------------------------------- B7 CVD
  private cvd(id: "vie.cvd_session" | "vie.cvd_rolling", t: number): FeatureObservation {
    const p = getFeature(id).parameters;
    const DAY = 86_400_000;
    const scopeStart = id === "vie.cvd_session" ? t - (t % DAY) : t - (Number(p["rollingWindows"]) - 1) * this.tf;
    const empty = { cvd: null, cvdNormalised: null, windowsInScope: 0, scopeStart: new Date(scopeStart).toISOString(), scopeReturn: null };
    if (scopeStart < this.series.historyStartMs) return this.obs(id, t, "insufficient_history", ["scope_starts_before_history"], empty, []);
    const used: FeatureBar[] = [];
    const deltas: string[] = [];
    const knowns: string[] = [];
    for (let w = scopeStart; w <= t; w += this.tf) {
      const b = this.bar(w, t);
      if (b !== undefined) used.push(b);
      const d = this.deltaWindow(b, w, String(p["minClassificationCoverage"]), null);
      // Zero known turnover in a complete window is a measured zero delta, not a gap.
      if (d.availability !== "available" && !(d.availability === "zero_denominator" && d.delta !== null)) {
        return this.obs(id, t, d.availability, ["scope_broken_at:" + new Date(w).toISOString(), ...d.reasons], { ...empty, windowsInScope: used.length }, used);
      }
      deltas.push(d.delta!);
      knowns.push(d.known!);
    }
    const cvd = decSum(deltas);
    const known = decSum(knowns);
    const first = this.bar(scopeStart, t);
    const last = this.bar(t, t);
    const scopeReturn = first?.open == null || last?.close == null ? null : dec(decSub(decRatio(last.close, first.open), "1"));
    return this.obs(id, t, "available", [], { cvd: dec(cvd), cvdNormalised: ratio(cvd, known), windowsInScope: deltas.length, scopeStart: new Date(scopeStart).toISOString(), scopeReturn }, used);
  }
  public cvdSession(t: number): FeatureObservation { return this.cvd("vie.cvd_session", t); }
  public cvdRolling(t: number): FeatureObservation { return this.cvd("vie.cvd_rolling", t); }

  // --------------------------------------------------------------- A4 price/activity
  public priceActivity(t: number): FeatureObservation {
    const p = getFeature("vie.price_activity").parameters;
    const r = this.rvolAt(t);
    const cur = this.bar(t, t);
    const empty = { priceReturn: null, move: null, rvol: null, flags: [] as string[] };
    if (r.availability !== "available" || r.rvol === null) return this.obs("vie.price_activity", t, r.availability, r.reasons, empty, cur === undefined ? [] : [cur], r.baseline);
    const ret = returnOf(cur!);
    if (ret === null) return this.obs("vie.price_activity", t, "missing_input", ["price_unavailable"], empty, [cur!], r.baseline);
    const m = String(p["minMove"]);
    const move = ge(ret, m) ? "up" : le(ret, "-" + m) ? "down" : "flat";
    const high = ge(r.rvol, p["expansionRvol"]!);
    const low = le(r.rvol, p["contractionRvol"]!);
    const flags = [
      ...(move === "up" && high ? ["rise_high_activity"] : []), ...(move === "down" && high ? ["fall_high_activity"] : []),
      ...(move === "up" && low ? ["rise_low_activity"] : []), ...(move === "down" && low ? ["fall_low_activity"] : []),
      ...(move === "flat" && high ? ["high_activity_limited_progress"] : [])
    ];
    return this.obs("vie.price_activity", t, "available", [], { priceReturn: ret, move, rvol: r.rvol, flags }, [cur!], r.baseline);
  }

  // --------------------------------------------------------------- B8 flow/price
  public flowPrice(t: number): FeatureObservation {
    const p = getFeature("vie.flow_price").parameters;
    const dp = getFeature("vie.volume_delta").parameters;
    const cur = this.bar(t, t);
    const d = this.deltaWindow(cur, t, String(dp["minClassificationCoverage"]), Number(dp["minTrades"]));
    const empty = { priceReturn: null, deltaRatio: null, flags: [] as string[], cvdDivergence: null };
    if (d.availability !== "available") return this.obs("vie.flow_price", t, d.availability, d.reasons, empty, cur === undefined ? [] : [cur]);
    const ret = returnOf(cur!);
    if (ret === null) return this.obs("vie.flow_price", t, "missing_input", ["price_unavailable"], empty, [cur!]);
    const dr = ratio(d.delta!, d.known!)!;
    const m = String(p["minMove"]);
    const k = String(p["strongDeltaRatio"]);
    const up = ge(ret, m);
    const down = le(ret, "-" + m);
    const buy = ge(dr, k);
    const sell = le(dr, "-" + k);
    const flags = [
      ...(up && sell ? ["price_up_sell_flow"] : []), ...(down && buy ? ["price_down_buy_flow"] : []),
      ...(!up && !down && buy ? ["buy_flow_limited_progress"] : []), ...(!up && !down && sell ? ["sell_flow_limited_progress"] : []),
      ...((up && buy) || (down && sell) ? ["flow_price_aligned"] : [])
    ];
    const cvd = this.cvdSession(t);
    let cvdDivergence = "unavailable";
    if (cvd.availability === "available") {
      const n = cvd.values["cvdNormalised"] as string | null;
      const sr = cvd.values["scopeReturn"] as string | null;
      cvdDivergence = n === null || sr === null ? "unavailable" : ge(n, k) && le(sr, "-" + m) ? "positive_cvd_falling_session" : le(n, "-" + k) && ge(sr, m) ? "negative_cvd_rising_session" : "none";
    }
    return this.obs("vie.flow_price", t, "available", cvd.availability === "available" ? [] : ["cvd:" + cvd.availability], { priceReturn: ret, deltaRatio: dr, flags, cvdDivergence }, [cur!],
      null, [{ kind: "feature_observation", ref: cvd.identityHash, firstOpenTimeMs: t, lastOpenTimeMs: t, count: 1, hash: cvd.observationHash }]);
  }

  // --------------------------------------------------------------- B9 classification diagnostics
  private composition(id: "vie.rpi_composition" | "vie.block_activity", t: number): FeatureObservation {
    const p = getFeature(id).parameters;
    const pick = (b: FeatureBar): FeatureBar["rpi"] => (id === "vie.rpi_composition" ? b.rpi : b.block);
    const cur = this.bar(t, t);
    const c = this.barCheck(cur, t);
    const prefix = id === "vie.rpi_composition" ? "rpi" : "block";
    const empty: Record<string, FeatureValue> = { status: null, [prefix + "Turnover"]: null, [id === "vie.rpi_composition" ? "nonRpiTurnover" : "nonBlockTurnover"]: null, unclassifiedTurnover: null,
      [prefix + "Share"]: null, unclassifiedShare: null, shift: null, unusualShift: false, ...(id === "vie.block_activity" ? { blockTradeCount: "not_recorded" } : {}) };
    if (c.availability !== "available") return this.obs(id, t, c.availability, c.reasons, empty, cur === undefined ? [] : [cur]);
    const s = pick(cur!);
    if (s.status === "not_reported" || s.positive === null || s.negative === null || s.unknown === null) return this.obs(id, t, "not_reported", [prefix + "_classification_not_reported"], empty, [cur!]);
    const total = decSum([s.positive, s.negative, s.unknown]);
    const share = ratio(s.positive, total);
    const prev = this.bar(t - this.tf, t);
    let shift: string | null = null;
    const used = [cur!];
    if (prev !== undefined && prev.state === "complete") {
      used.push(prev);
      const ps = pick(prev);
      if (ps.status !== "not_reported" && ps.positive !== null && ps.negative !== null && ps.unknown !== null) {
        const pshare = ratio(ps.positive, decSum([ps.positive, ps.negative, ps.unknown]));
        if (share !== null && pshare !== null) shift = dec(decSub(share, pshare));
      }
    }
    const unusual = shift !== null && s.status === "complete" && ge(decAbs(shift), p["shiftThreshold"]!);
    return this.obs(id, t, "available", shift === null ? ["no_comparable_previous_window"] : [], {
      status: s.status, [prefix + "Turnover"]: s.positive, [id === "vie.rpi_composition" ? "nonRpiTurnover" : "nonBlockTurnover"]: s.negative, unclassifiedTurnover: s.unknown,
      [prefix + "Share"]: share, unclassifiedShare: ratio(s.unknown, total), shift, unusualShift: unusual, ...(id === "vie.block_activity" ? { blockTradeCount: "not_recorded" } : {})
    }, used);
  }
  public rpiComposition(t: number): FeatureObservation { return this.composition("vie.rpi_composition", t); }
  public blockActivity(t: number): FeatureObservation { return this.composition("vie.block_activity", t); }

  public dataQuality(t: number): FeatureObservation {
    const p = getFeature("vie.data_quality").parameters;
    const cur = this.bar(t, t);
    if (cur === undefined) {
      return this.obs("vie.data_quality", t, "available", [], { state: "missing", reasons: ["no_bar"], constituentsPresent: 0, constituentsExpected: this.tf / 60_000, unknownAggressorShare: null, duplicateEvents: null, integrityWarning: true }, []);
    }
    const f = cur.flow;
    const unknownShare = f.status === "not_reported" || f.unknown === null || f.positive === null || f.negative === null ? null : ratio(f.unknown, decSum([f.positive, f.negative, f.unknown]));
    const warning = cur.state !== "complete" || (unknownShare !== null && decCmp(unknownShare, String(p["maxUnknownAggressorShare"])) > 0);
    return this.obs("vie.data_quality", t, "available", [], {
      state: cur.state, reasons: [...cur.reasons], constituentsPresent: cur.constituentsPresent, constituentsExpected: cur.constituentsExpected,
      unknownAggressorShare: unknownShare, duplicateEvents: cur.duplicateEvents, integrityWarning: warning
    }, [cur]);
  }

  /** All single-series features at t (deterministic order). */
  public computeAll(t: number): FeatureObservation[] {
    return [this.rvol(t), this.volumeDynamics(t), this.volumePersistence(t), this.tradeActivity(t), this.aggressorFlow(t), this.volumeDelta(t),
      this.cvdSession(t), this.cvdRolling(t), this.priceActivity(t), this.flowPrice(t), this.rpiComposition(t), this.blockActivity(t), this.dataQuality(t)];
  }

  public get baselinePolicy(): { version: string; hash: string } {
    return { version: this.policy.version, hash: baselinePolicyHash(this.policy) };
  }
}

export const SINGLE_SERIES_FEATURES = ["vie.rvol", "vie.volume_dynamics", "vie.volume_persistence", "vie.trade_activity", "vie.aggressor_flow", "vie.volume_delta",
  "vie.cvd_session", "vie.cvd_rolling", "vie.price_activity", "vie.flow_price", "vie.rpi_composition", "vie.block_activity", "vie.data_quality"] as const;

function emptyDynamics(): Record<string, FeatureValue> {
  return { regime: null, previousRegime: null, previousRvol: null, previousExpansionRun: null, transition: false, consecutiveExpansion: 0, consecutiveContraction: 0, runTruncated: false, expansionKind: null,
    turnoverChange: null, abruptChange: null, acceleration: null, decayAfterSurge: false };
}

/** An unavailable observation never carries measurements: numeric/text values become null (counts kept). */
function nullValues(values: Record<string, FeatureValue>): Record<string, FeatureValue> {
  const out: Record<string, FeatureValue> = {};
  for (const [k, v] of Object.entries(values)) out[k] = typeof v === "string" && /^-?\d/u.test(v) ? null : v;
  return out;
}
