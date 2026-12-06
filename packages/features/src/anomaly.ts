import { TIMEFRAME_MS, decAbs, decCmp } from "@vie-mavi/domain";
import { hashObject } from "@vie-mavi/research";
import type { FeatureTimeframe, SeriesIdentity } from "./bars.js";
import { scopeKeyOf, type FeatureObservation } from "./engine.js";
import { featureRegistryHash } from "./registry.js";

/**
 * VIE anomaly classifier (vie-anomaly-engine-v1).
 *
 * Deterministic rules over versioned feature observations. Market anomalies
 * require eligible (available) features; data-quality warnings are a separate
 * kind and can never become market events. Severity and confidence are
 * ORDINAL rule outputs, not probabilities. All thresholds live in a hashed,
 * provisional, research-only policy; no event is ever eligible for
 * notification in this build.
 */
export const ANOMALY_POLICY_SCHEMA = "vie-anomaly-policy-v1" as const;
export const ANOMALY_ENGINE_VERSION = "vie-anomaly-engine-v1" as const;

export const MARKET_ANOMALY_CLASSES = [
  "isolated_volume_spike", "persistent_volume_expansion", "activity_drought", "turnover_acceleration", "buy_dominant_flow", "sell_dominant_flow",
  "price_volume_divergence", "flow_price_divergence", "cvd_price_divergence", "spot_perpetual_divergence", "cross_venue_divergence",
  "cross_asset_synchronized_activity", "unusual_rpi_composition", "unusual_block_activity"
] as const;
export const DATA_QUALITY_ANOMALY_CLASSES = ["ingestion_integrity_warning"] as const;
export type AnomalyClass = (typeof MARKET_ANOMALY_CLASSES)[number] | (typeof DATA_QUALITY_ANOMALY_CLASSES)[number];
export type Severity = "low" | "medium" | "high";
export type Confidence = "limited" | "moderate" | "strong";
export type AnomalyState = "detected" | "updated" | "suppressed" | "resolved" | "retracted";

/**
 * Allowed lifecycle transitions (first entry must be "detected"). A resolved
 * episode is closed for market updates, but it can still be retracted, because
 * retraction corrects the record (the evidence it relied on was superseded),
 * not the market. "retracted" is final.
 */
export const ANOMALY_TRANSITIONS: Readonly<Record<AnomalyState, readonly AnomalyState[]>> = {
  detected: ["updated", "suppressed", "resolved", "retracted"],
  updated: ["updated", "suppressed", "resolved", "retracted"],
  suppressed: ["updated", "resolved", "retracted"],
  resolved: ["retracted"],
  retracted: []
};

export interface AnomalyPolicy {
  readonly schema: typeof ANOMALY_POLICY_SCHEMA;
  readonly policyId: string;
  readonly version: string;
  readonly status: "provisional" | "approved";
  readonly use: "research_only";
  readonly notificationAllowed: false;
  readonly severityDefinition: string;
  readonly confidenceDefinition: string;
  readonly maxEpisodeWindows: number;
  /** Minimum trades in the detection window before medium or high severity is possible. */
  readonly minTradesForEvidence: number;
  readonly thresholds: Readonly<Record<string, string | number>>;
}

export function proposedAnomalyPolicy(): AnomalyPolicy {
  return {
    schema: ANOMALY_POLICY_SCHEMA, policyId: "vie-anomaly", version: "vie-anomaly-v1-proposed-1", status: "provisional", use: "research_only", notificationAllowed: false,
    severityDefinition: "Ordinal: low/medium/high from the class magnitude bands below. A single-window event is capped at medium; fewer than minTradesForEvidence trades, or trade evidence that is not reported, caps at low (cross-market classes: the smallest trade count among the contributing series). Not a probability.",
    confidenceDefinition: "Ordinal: limited = condition observed in 1 window; moderate = >= 2 consecutive eligible windows OR corroborated by an independent feature; strong = >= 3 consecutive windows AND corroborated. Not a probability.",
    maxEpisodeWindows: 48,
    minTradesForEvidence: 20,
    thresholds: {
      spikeRvol: "3", spikeMediumRvol: "4", spikeHighRvol: "6",
      sustainedMediumRun: 4, sustainedHighRun: 6, droughtRuns: 2,
      strongFlowRatio: "0.3", highFlowRatio: "0.5",
      divergenceMediumWindows: 2
    }
  };
}

export function anomalyPolicyHash(p: AnomalyPolicy): string {
  if (p.schema !== ANOMALY_POLICY_SCHEMA || p.use !== "research_only" || p.notificationAllowed !== false) throw new RangeError("Anomaly policies are research-only and never allow notification in this build.");
  // Fail closed, matching migration 012: no approval-evidence model exists, so no policy can be approved in this build.
  if (p.status !== "provisional") throw new RangeError("No anomaly policy is owner-approved in this build (no approval-evidence model).");
  return hashObject(p);
}

export type Evaluation =
  | { readonly kind: "holds"; readonly magnitude: string; readonly direction: "up" | "down" | "none"; readonly corroborated: boolean; readonly trades: number | null; readonly evidence: readonly FeatureObservation[] }
  | { readonly kind: "not_holds"; readonly evidence: readonly FeatureObservation[] }
  | { readonly kind: "ineligible"; readonly reasons: readonly string[]; readonly evidence: readonly FeatureObservation[] };

/** Feature observations available at one window for one scope, keyed by featureId. */
export type WindowFeatures = ReadonlyMap<string, FeatureObservation>;

const ok = (o: FeatureObservation | undefined): o is FeatureObservation => o !== undefined && o.availability === "available";
const inel = (evidence: (FeatureObservation | undefined)[], ...ids: string[]): Evaluation => ({
  kind: "ineligible",
  reasons: evidence.map((o, i) => (o === undefined ? "missing:" + ids[i] : o.availability === "available" ? null : o.featureId + ":" + o.availability)).filter((x): x is string => x !== null),
  evidence: evidence.filter((o): o is FeatureObservation => o !== undefined)
});
const num = (o: FeatureObservation, k: string): string => o.values[k] as string;
const tradesOf = (f: WindowFeatures): number | null => {
  const ta = f.get("vie.trade_activity");
  return ta !== undefined && typeof ta.values["tradeCount"] === "number" ? (ta.values["tradeCount"] as number) : null;
};

/** Class rules. Each returns holds / not_holds / ineligible for one window. */
export function evaluateClass(cls: AnomalyClass, f: WindowFeatures, p: AnomalyPolicy): Evaluation {
  const th = p.thresholds;
  const dq = f.get("vie.data_quality");
  if (cls === "ingestion_integrity_warning") {
    if (dq === undefined) return inel([dq], "vie.data_quality");
    return dq.values["integrityWarning"] === true
      ? { kind: "holds", magnitude: String(dq.values["state"]), direction: "none", corroborated: false, trades: null, evidence: [dq] }
      : { kind: "not_holds", evidence: [dq] };
  }
  // Market classes: the window's input integrity must be clean; otherwise ineligible (never a market event).
  if (dq !== undefined && dq.values["integrityWarning"] === true && !cls.startsWith("cross_") && cls !== "spot_perpetual_divergence") {
    return { kind: "ineligible", reasons: ["data_quality:" + String(dq.values["state"])], evidence: [dq] };
  }
  const trades = tradesOf(f);
  switch (cls) {
    case "isolated_volume_spike": {
      const d = f.get("vie.volume_dynamics");
      const r = f.get("vie.rvol");
      if (!ok(d) || !ok(r)) return inel([d, r], "vie.volume_dynamics", "vie.rvol");
      // Confirmed one window after the spike, from data up to t only: the previous window was a one-window
      // expansion of at least spikeRvol and the current window is no longer expanding.
      const prevRvol = d.values["previousRvol"] as string | null;
      const holds = d.values["regime"] !== "expanding" && d.values["previousExpansionRun"] === 1 && prevRvol !== null && decCmp(prevRvol, String(th["spikeRvol"])) >= 0;
      return holds ? { kind: "holds", magnitude: prevRvol, direction: "none", corroborated: d.values["abruptChange"] === "down", trades, evidence: [d, r] } : { kind: "not_holds", evidence: [d, r] };
    }
    case "persistent_volume_expansion": {
      const d = f.get("vie.volume_dynamics");
      const pers = f.get("vie.volume_persistence");
      if (!ok(d)) return inel([d], "vie.volume_dynamics");
      const holds = d.values["expansionKind"] === "sustained";
      const corroborated = ok(pers) && pers.values["pattern"] === "sustained";
      return holds ? { kind: "holds", magnitude: String(d.values["consecutiveExpansion"]), direction: "none", corroborated, trades, evidence: [d, ...(pers === undefined ? [] : [pers])] } : { kind: "not_holds", evidence: [d] };
    }
    case "activity_drought": {
      const d = f.get("vie.volume_dynamics");
      if (!ok(d)) return inel([d], "vie.volume_dynamics");
      const holds = d.values["regime"] === "quiet" && Number(d.values["consecutiveContraction"]) >= Number(th["droughtRuns"]);
      return holds ? { kind: "holds", magnitude: String(d.values["consecutiveContraction"]), direction: "none", corroborated: false, trades, evidence: [d] } : { kind: "not_holds", evidence: [d] };
    }
    case "turnover_acceleration": {
      const d = f.get("vie.volume_dynamics");
      if (!ok(d)) return inel([d], "vie.volume_dynamics");
      const holds = d.values["regime"] === "expanding" && d.values["abruptChange"] === "up" && d.values["acceleration"] === "accelerating";
      return holds ? { kind: "holds", magnitude: String(d.values["turnoverChange"]), direction: "none", corroborated: d.values["expansionKind"] !== "single_window_spike", trades, evidence: [d] } : { kind: "not_holds", evidence: [d] };
    }
    case "buy_dominant_flow":
    case "sell_dominant_flow": {
      const v = f.get("vie.volume_delta");
      const a = f.get("vie.aggressor_flow");
      if (!ok(v)) return inel([v], "vie.volume_delta");
      const dr = num(v, "deltaRatio");
      const k = String(th["strongFlowRatio"]);
      const holds = cls === "buy_dominant_flow" ? decCmp(dr, k) >= 0 : decCmp(dr, "-" + k) <= 0;
      return holds ? { kind: "holds", magnitude: decAbs(dr), direction: cls === "buy_dominant_flow" ? "up" : "down", corroborated: ok(a) && a.values["classificationStatus"] === "complete", trades: v.values["trades"] as number | null, evidence: [v, ...(a === undefined ? [] : [a])] }
        : { kind: "not_holds", evidence: [v] };
    }
    case "price_volume_divergence": {
      const pa = f.get("vie.price_activity");
      if (!ok(pa)) return inel([pa], "vie.price_activity");
      const flags = pa.values["flags"] as readonly string[];
      const hit = flags.find(x => x === "rise_low_activity" || x === "fall_low_activity" || x === "high_activity_limited_progress");
      return hit !== undefined ? { kind: "holds", magnitude: decAbs(num(pa, "priceReturn")), direction: hit === "rise_low_activity" ? "up" : hit === "fall_low_activity" ? "down" : "none", corroborated: false, trades, evidence: [pa] }
        : { kind: "not_holds", evidence: [pa] };
    }
    case "flow_price_divergence": {
      const fp = f.get("vie.flow_price");
      if (!ok(fp)) return inel([fp], "vie.flow_price");
      const flags = fp.values["flags"] as readonly string[];
      const hit = flags.find(x => x === "price_up_sell_flow" || x === "price_down_buy_flow");
      return hit !== undefined ? { kind: "holds", magnitude: decAbs(num(fp, "deltaRatio")), direction: hit === "price_up_sell_flow" ? "up" : "down", corroborated: fp.values["cvdDivergence"] !== "none" && fp.values["cvdDivergence"] !== "unavailable", trades, evidence: [fp] }
        : { kind: "not_holds", evidence: [fp] };
    }
    case "cvd_price_divergence": {
      const fp = f.get("vie.flow_price");
      if (!ok(fp)) return inel([fp], "vie.flow_price");
      const c = fp.values["cvdDivergence"];
      if (c === "unavailable") return { kind: "ineligible", reasons: ["cvd_unavailable"], evidence: [fp] };
      return c === "positive_cvd_falling_session" || c === "negative_cvd_rising_session"
        ? { kind: "holds", magnitude: decAbs(num(fp, "deltaRatio")), direction: c === "positive_cvd_falling_session" ? "down" : "up", corroborated: false, trades, evidence: [fp] }
        : { kind: "not_holds", evidence: [fp] };
    }
    case "unusual_rpi_composition":
    case "unusual_block_activity": {
      const id = cls === "unusual_rpi_composition" ? "vie.rpi_composition" : "vie.block_activity";
      const o = f.get(id);
      if (!ok(o)) return inel([o], id);
      return o.values["unusualShift"] === true ? { kind: "holds", magnitude: decAbs(String(o.values["shift"])), direction: "none", corroborated: false, trades, evidence: [o] } : { kind: "not_holds", evidence: [o] };
    }
    case "spot_perpetual_divergence":
    case "cross_venue_divergence": {
      const o = f.get("vie.xm_activity");
      if (!ok(o)) return inel([o], "vie.xm_activity");
      const want = cls === "spot_perpetual_divergence" ? "spot_vs_perpetual" : "venue_vs_venue";
      if (o.values["pairKind"] !== want) return { kind: "ineligible", reasons: ["pair_kind:" + String(o.values["pairKind"])], evidence: [o] };
      return o.values["divergence"] === true ? { kind: "holds", magnitude: decAbs(num(o, "rvolDifference")), direction: "none", corroborated: false, trades: crossTrades(o), evidence: [o] } : { kind: "not_holds", evidence: [o] };
    }
    case "cross_asset_synchronized_activity": {
      const o = f.get("vie.xm_synchronized");
      if (!ok(o)) return inel([o], "vie.xm_synchronized");
      return o.values["pattern"] === "synchronised" ? { kind: "holds", magnitude: String(o.values["expanding"]), direction: "none", corroborated: Number(o.values["expanding"]) >= 3, trades: crossTrades(o), evidence: [o] } : { kind: "not_holds", evidence: [o] };
    }
  }
}

/** Cross-market trade evidence: the minTradeCount carried by the cross-market observation (null = not demonstrated). */
function crossTrades(o: FeatureObservation): number | null {
  const n = o.values["minTradeCount"];
  return typeof n === "number" ? n : null;
}

function severityOf(cls: AnomalyClass, ev: Extract<Evaluation, { kind: "holds" }>, windows: number, p: AnomalyPolicy): Severity {
  const th = p.thresholds;
  let s: Severity = "low";
  switch (cls) {
    case "isolated_volume_spike":
      s = decCmp(ev.magnitude, String(th["spikeHighRvol"])) >= 0 ? "high" : decCmp(ev.magnitude, String(th["spikeMediumRvol"])) >= 0 ? "medium" : "low"; break;
    case "persistent_volume_expansion":
    case "activity_drought":
      s = Number(ev.magnitude) >= Number(th["sustainedHighRun"]) ? "high" : Number(ev.magnitude) >= Number(th["sustainedMediumRun"]) ? "medium" : "low"; break;
    case "buy_dominant_flow":
    case "sell_dominant_flow":
      s = decCmp(ev.magnitude, String(th["highFlowRatio"])) >= 0 ? "high" : "medium"; break;
    default:
      s = windows >= Number(th["divergenceMediumWindows"]) ? "medium" : "low";
  }
  // A single window is never high severity. Without demonstrated trade evidence (fewer than minTradesForEvidence,
  // or unknown) nothing exceeds low; this applies to every market class, cross-market ones included (their
  // evidence is the smallest trade count among the contributing series).
  if (windows < 2 && s === "high") s = "medium";
  if (cls !== "ingestion_integrity_warning" && (ev.trades === null || ev.trades < p.minTradesForEvidence)) s = "low";
  return s;
}

function confidenceOf(windows: number, corroborated: boolean): Confidence {
  if (windows >= 3 && corroborated) return "strong";
  if (windows >= 2 || corroborated) return "moderate";
  return "limited";
}

export interface AnomalyHistoryEntry {
  readonly seq: number;
  readonly fromState: AnomalyState | null;
  readonly toState: AnomalyState;
  readonly observationOpenTimeMs: number;
  readonly reason: string;
  readonly severity: Severity | null;
  readonly confidence: Confidence | null;
  readonly evidence: readonly { readonly featureId: string; readonly identityHash: string; readonly observationHash: string }[];
  readonly entryHash: string;
}

export interface AnomalyEvent {
  readonly schema: "vie-anomaly-event-v1";
  readonly engineVersion: typeof ANOMALY_ENGINE_VERSION;
  readonly anomalyClass: AnomalyClass;
  readonly anomalyKind: "market" | "data_quality";
  readonly scope: readonly SeriesIdentity[];
  readonly scopeKey: string;
  readonly timeframe: FeatureTimeframe;
  readonly startOpenTimeMs: number;
  readonly policyId: string;
  readonly policyVersion: string;
  readonly policyHash: string;
  readonly registryHash: string;
  readonly direction: "up" | "down" | "none";
  readonly severity: Severity;
  readonly confidence: Confidence;
  readonly magnitude: string;
  readonly detectionEvidence: readonly { readonly featureId: string; readonly identityHash: string; readonly observationHash: string; readonly values: Readonly<Record<string, unknown>> }[];
  readonly detectionEvidenceHash: string;
  readonly evidenceClass: "fixture_not_evidence" | "real_data_research_not_validated";
  readonly notificationState: "suppressed_research_only";
  readonly limitations: readonly string[];
  readonly idempotencyKey: string;
  readonly revision: number;
  readonly eventId: string;
  readonly history: readonly AnomalyHistoryEntry[];
}

const refs = (obs: readonly FeatureObservation[]) => obs.map(o => ({ featureId: o.featureId, identityHash: o.identityHash, observationHash: o.observationHash }));

const LIMITATIONS = [
  "research observation only; not a trading signal, prediction or recommendation",
  "severity and confidence are ordinal rule outputs, not calibrated probabilities",
  "thresholds are provisional engineering proposals (not owner-approved)",
  "public trade direction does not identify participants or intent"
];

/**
 * Scan one scope for one class over [fromMs, toMs). Episodes are detected at
 * their true start: before fromMs the scanner walks back (up to
 * maxEpisodeWindows) while the condition holds, so the event identity does
 * not depend on the scan range. featuresAt(t) must return only observations
 * computed from data up to window t.
 */
export function scanAnomalies(input: {
  readonly anomalyClass: AnomalyClass;
  readonly scope: readonly SeriesIdentity[];
  readonly timeframe: FeatureTimeframe;
  readonly fromMs: number;
  readonly toMs: number;
  readonly policy: AnomalyPolicy;
  readonly featuresAt: (openTimeMs: number) => WindowFeatures;
}): AnomalyEvent[] {
  const { anomalyClass: cls, policy } = input;
  const tf = TIMEFRAME_MS[input.timeframe];
  const policyHash = anomalyPolicyHash(policy);
  const registryHash = featureRegistryHash();
  const scopeKey = scopeKeyOf(input.scope);
  const kind = (DATA_QUALITY_ANOMALY_CLASSES as readonly string[]).includes(cls) ? "data_quality" : "market";
  const cache = new Map<number, Evaluation>();
  const evalAt = (t: number): Evaluation => {
    let e = cache.get(t);
    if (e === undefined) { e = evaluateClass(cls, input.featuresAt(t), policy); cache.set(t, e); }
    return e;
  };
  let start = input.fromMs;
  for (let k = 1; k <= policy.maxEpisodeWindows && evalAt(start - tf).kind === "holds"; k += 1) start -= tf;
  const events: AnomalyEvent[] = [];
  let open: { startMs: number; history: AnomalyHistoryEntry[]; state: AnomalyState; windows: number; detection: Extract<Evaluation, { kind: "holds" }>; base: Omit<AnomalyEvent, "history"> } | null = null;
  const push = (o: NonNullable<typeof open>, to: AnomalyState, t: number, reason: string, sev: Severity | null, conf: Confidence | null, evidence: readonly FeatureObservation[]): void => {
    const body = { seq: o.history.length + 1, fromState: o.history.length === 0 ? null : o.state, toState: to, observationOpenTimeMs: t, reason, severity: sev, confidence: conf, evidence: refs(evidence) };
    o.history.push({ ...body, entryHash: hashObject(body) });
    o.state = to;
  };
  const close = (): void => { if (open !== null) { events.push({ ...open.base, history: open.history }); open = null; } };
  for (let t = start; t < input.toMs; t += tf) {
    const e = evalAt(t);
    if (open === null) {
      if (e.kind !== "holds") continue;
      const sev = severityOf(cls, e, 1, policy);
      const conf = confidenceOf(1, e.corroborated);
      const detectionEvidence = e.evidence.map(o => ({ featureId: o.featureId, identityHash: o.identityHash, observationHash: o.observationHash, values: o.values }));
      const idempotencyKey = hashObject({ cls, scopeKey, timeframe: input.timeframe, startOpenTimeMs: t, policyHash, registryHash });
      const classes = [...new Set(input.scope.map(s => s.dataClass))];
      const base = {
        schema: "vie-anomaly-event-v1" as const, engineVersion: ANOMALY_ENGINE_VERSION, anomalyClass: cls, anomalyKind: kind as "market" | "data_quality",
        scope: input.scope, scopeKey, timeframe: input.timeframe, startOpenTimeMs: t, policyId: policy.policyId, policyVersion: policy.version, policyHash, registryHash,
        direction: e.direction, severity: sev, confidence: conf, magnitude: e.magnitude, detectionEvidence, detectionEvidenceHash: hashObject(detectionEvidence),
        evidenceClass: classes.length === 1 && (classes[0] === "exchange" || classes[0] === "local_import") ? "real_data_research_not_validated" as const : "fixture_not_evidence" as const,
        notificationState: "suppressed_research_only" as const, limitations: kind === "data_quality" ? ["data-quality warning: describes the input, never the market", ...LIMITATIONS.slice(2)] : LIMITATIONS,
        idempotencyKey, revision: 1, eventId: hashObject({ idempotencyKey, revision: 1 })
      };
      open = { startMs: t, history: [], state: "detected", windows: 1, detection: e, base };
      push(open, "detected", t, "condition_holds", sev, conf, e.evidence);
      continue;
    }
    const o: NonNullable<typeof open> = open;
    if ((t - o.startMs) / tf >= policy.maxEpisodeWindows) { push(o, "resolved", t, "max_episode_windows", null, null, []); close(); if (e.kind === "holds") { t -= tf; } continue; }
    if (e.kind === "holds") {
      o.windows += 1;
      push(o, "updated", t, "condition_holds", severityOf(cls, e, o.windows, policy), confidenceOf(o.windows, e.corroborated), e.evidence);
    } else if (e.kind === "not_holds") {
      push(o, "resolved", t, "condition_no_longer_holds", null, null, e.evidence);
      close();
    } else if (o.state !== "suppressed") {
      push(o, "suppressed", t, "ineligible:" + e.reasons.join(","), null, null, e.evidence);
    }
  }
  close();
  return events;
}

/** Validate a history against the transition table (application-side mirror of the database rules). */
export function validateAnomalyHistory(history: readonly AnomalyHistoryEntry[]): void {
  let state: AnomalyState | null = null;
  history.forEach((h, i) => {
    if (h.seq !== i + 1) throw new RangeError("non_contiguous_sequence");
    if (h.fromState !== state) throw new RangeError("from_state_mismatch");
    if (state === null ? h.toState !== "detected" : !ANOMALY_TRANSITIONS[state].includes(h.toState)) throw new RangeError("illegal_transition:" + String(state) + "->" + h.toState);
    state = h.toState;
  });
}
