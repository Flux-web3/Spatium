import { TIMEFRAME_MS } from "@vie-mavi/domain";
import { hashObject } from "@vie-mavi/research";
import type { FeatureSeries, FeatureTimeframe } from "./bars.js";
import { MARKET_ANOMALY_CLASSES, DATA_QUALITY_ANOMALY_CLASSES, anomalyPolicyHash, proposedAnomalyPolicy, scanAnomalies, type AnomalyClass, type AnomalyEvent, type AnomalyPolicy } from "./anomaly.js";
import { crossMarketActivity, crossMarketFlow, crossMarketLeadLag, crossMarketSynchronized, pairKind, type LeadLagReturn } from "./cross-market.js";
import { SeriesFeatureEngine, scopeKeyOf, type FeatureObservation } from "./engine.js";
import { FEATURE_DEFINITIONS, FEATURE_ENGINE_VERSION, featureRegistryHash } from "./registry.js";

/**
 * Stage 7 orchestration over a set of SEPARATE series of one timeframe:
 * single-series features per window, cross-market comparisons for every
 * compatible pair (spot/perpetual, venue/venue, asset/asset), synchronised
 * activity per venue × product, lead/lag diagnostics against BTC, and the
 * anomaly scan. Deterministic: same inputs -> same observations, events and
 * hashes. Evaluating window t never uses data after t.
 */
const SERIES_CLASSES: readonly AnomalyClass[] = [
  "isolated_volume_spike", "persistent_volume_expansion", "activity_drought", "turnover_acceleration", "buy_dominant_flow", "sell_dominant_flow",
  "price_volume_divergence", "flow_price_divergence", "cvd_price_divergence", "unusual_rpi_composition", "unusual_block_activity", "ingestion_integrity_warning"
];

export interface Stage7Result {
  readonly timeframe: FeatureTimeframe;
  readonly fromMs: number;
  readonly toMs: number;
  readonly registryHash: string;
  readonly policyHash: string;
  readonly inputSnapshots: readonly { readonly series: string; readonly snapshotHash: string }[];
  readonly observations: readonly FeatureObservation[];
  readonly events: readonly AnomalyEvent[];
  readonly resultHash: string;
}

/**
 * Earliest window a pair scan may read: an episode open at fromMs can have started up to policy.maxEpisodeWindows
 * windows earlier (the classifier's identity walk-back), so the lookback follows the policy, never a constant.
 */
export function pairLookbackStartMs(fromMs: number, policy: AnomalyPolicy, tfMs: number): number {
  return fromMs - policy.maxEpisodeWindows * tfMs;
}

export function runStage7(input: { readonly series: readonly FeatureSeries[]; readonly fromMs: number; readonly toMs: number; readonly policy?: AnomalyPolicy }): Stage7Result {
  const policy = input.policy ?? proposedAnomalyPolicy();
  const tfs = new Set(input.series.map(s => s.timeframe));
  if (tfs.size !== 1) throw new RangeError("All series must share one timeframe.");
  const timeframe = input.series[0]!.timeframe;
  const tf = TIMEFRAME_MS[timeframe];
  if (input.fromMs % tf !== 0 || input.toMs % tf !== 0) throw new RangeError("Range must be aligned to the timeframe grid.");
  const keys = new Set<string>();
  for (const s of input.series) {
    const k = scopeKeyOf([s.identity]);
    if (keys.has(k)) throw new RangeError("Duplicate series " + k);
    keys.add(k);
  }
  const engines = [...input.series].sort((a, b) => scopeKeyOf([a.identity]).localeCompare(scopeKeyOf([b.identity]))).map(s => new SeriesFeatureEngine(s));
  // Every observation computed (in or before the range), so events can carry the exact evidence they cite.
  const computed = new Map<string, FeatureObservation>();
  const note = (o: FeatureObservation): FeatureObservation => { computed.set(o.observationHash, o); return o; };
  const perSeries = new Map<string, Map<number, Map<string, FeatureObservation>>>();
  const featuresFor = (e: SeriesFeatureEngine, t: number): Map<string, FeatureObservation> => {
    const key = scopeKeyOf([e.series.identity]);
    let byT = perSeries.get(key);
    if (byT === undefined) { byT = new Map(); perSeries.set(key, byT); }
    let m = byT.get(t);
    if (m === undefined) { m = new Map(e.computeAll(t).map(o => [o.featureId, note(o)])); byT.set(t, m); }
    return m;
  };
  const observations: FeatureObservation[] = [];
  const times: number[] = [];
  for (let t = input.fromMs; t < input.toMs; t += tf) times.push(t);
  for (const e of engines) for (const t of times) observations.push(...featuresFor(e, t).values());

  // Pairs.
  const pairs: [SeriesFeatureEngine, SeriesFeatureEngine][] = [];
  for (let i = 0; i < engines.length; i += 1) for (let j = i + 1; j < engines.length; j += 1) {
    if (pairKind(engines[i]!.series.identity, engines[j]!.series.identity) !== null) pairs.push([engines[i]!, engines[j]!]);
  }
  const pairFeatures = new Map<string, Map<number, Map<string, FeatureObservation>>>();
  const pairAt = (a: SeriesFeatureEngine, b: SeriesFeatureEngine, t: number): Map<string, FeatureObservation> => {
    const key = scopeKeyOf([a.series.identity, b.series.identity]);
    let byT = pairFeatures.get(key);
    if (byT === undefined) { byT = new Map(); pairFeatures.set(key, byT); }
    let m = byT.get(t);
    if (m === undefined) {
      const fa = featuresFor(a, t);
      const fb = featuresFor(b, t);
      const act = crossMarketActivity(a.series.identity, b.series.identity, fa.get("vie.rvol"), fb.get("vie.rvol"), timeframe, t);
      const flow = crossMarketFlow(a.series.identity, b.series.identity, fa.get("vie.flow_price"), fb.get("vie.flow_price"), timeframe, t);
      m = new Map([[act.featureId, note(act)], [flow.featureId, note(flow)]]);
      byT.set(t, m);
    }
    return m;
  };
  for (const [a, b] of pairs) for (const t of times) observations.push(...pairAt(a, b, t).values());

  // Synchronised activity per venue × product × series kind.
  const groups = new Map<string, SeriesFeatureEngine[]>();
  for (const e of engines) {
    const g = e.series.identity.venue + ":" + e.series.identity.productType + ":" + e.series.identity.seriesKind;
    groups.set(g, [...(groups.get(g) ?? []), e]);
  }
  const syncAt = new Map<string, Map<number, FeatureObservation>>();
  for (const [g, members] of groups) {
    if (members.length < 2) continue;
    const m = new Map<number, FeatureObservation>();
    for (const t of times) {
      const o = note(crossMarketSynchronized(members.map(e => ({ series: e.series.identity, rvol: featuresFor(e, t).get("vie.rvol") })), timeframe, t));
      m.set(t, o);
      observations.push(o);
    }
    syncAt.set(g, m);
  }

  // Lead/lag diagnostics: BTC vs other assets of the same venue × product (last window only; diagnostic).
  const returnsOf = (e: SeriesFeatureEngine): Map<number, LeadLagReturn> => {
    const r = new Map<number, LeadLagReturn>();
    for (const [t, b] of e.series.bars) {
      if (b.state === "complete" && b.open !== null && b.close !== null && t < input.toMs) r.set(t, { ret: String(Number(b.close) / Number(b.open) - 1), barHash: b.inputHash });
    }
    return r;
  };
  const lastT = times.at(-1);
  if (lastT !== undefined) {
    for (const [a, b] of pairs) {
      const ia = a.series.identity;
      const ib = b.series.identity;
      if (pairKind(ia, ib) !== "asset_vs_asset" || (ia.instrument !== "BTCUSDT" && ib.instrument !== "BTCUSDT")) continue;
      const [lead, other] = ia.instrument === "BTCUSDT" ? [a, b] : [b, a];
      observations.push(crossMarketLeadLag(lead.series.identity, other.series.identity, returnsOf(lead), returnsOf(other), timeframe, lastT, tf));
    }
  }

  // Anomaly scans.
  const events: AnomalyEvent[] = [];
  for (const e of engines) {
    for (const cls of SERIES_CLASSES) {
      events.push(...scanAnomalies({ anomalyClass: cls, scope: [e.series.identity], timeframe, fromMs: input.fromMs, toMs: input.toMs, policy, featuresAt: t => featuresFor(e, t) }));
    }
  }
  for (const [a, b] of pairs) {
    const k = pairKind(a.series.identity, b.series.identity);
    const cls: AnomalyClass | null = k === "spot_vs_perpetual" ? "spot_perpetual_divergence" : k === "venue_vs_venue" ? "cross_venue_divergence" : null;
    if (cls === null) continue;
    events.push(...scanAnomalies({ anomalyClass: cls, scope: [a.series.identity, b.series.identity], timeframe, fromMs: input.fromMs, toMs: input.toMs, policy,
      featuresAt: t => (t < pairLookbackStartMs(input.fromMs, policy, tf) ? new Map() : pairAt(a, b, t)) }));
  }
  for (const [g, members] of groups) {
    if (members.length < 2) continue;
    const scope = members.map(m => m.series.identity);
    events.push(...scanAnomalies({ anomalyClass: "cross_asset_synchronized_activity", scope, timeframe, fromMs: input.fromMs, toMs: input.toMs, policy,
      featuresAt: t => {
        const existing = syncAt.get(g)?.get(t);
        const o = existing ?? note(crossMarketSynchronized(members.map(e => ({ series: e.series.identity, rvol: featuresFor(e, t).get("vie.rvol") })), timeframe, t));
        return new Map([[o.featureId, o]]);
      } }));
  }
  events.sort((x, y) => (x.scopeKey + x.anomalyClass + x.startOpenTimeMs).localeCompare(y.scopeKey + y.anomalyClass + y.startOpenTimeMs));
  // An episode that began before the range (identity walks back up to maxEpisodeWindows) cites observations
  // from before fromMs. Include them so the result is self-contained and its evidence can be stored.
  const included = new Set(observations.map(o => o.observationHash));
  const support: FeatureObservation[] = [];
  for (const e of events) {
    for (const ref of [...e.detectionEvidence, ...e.history.flatMap(h => h.evidence)]) {
      if (included.has(ref.observationHash)) continue;
      const o = computed.get(ref.observationHash);
      if (o === undefined) throw new Error("Anomaly evidence " + ref.observationHash + " was not computed by this run.");
      included.add(o.observationHash);
      support.push(o);
    }
  }
  support.sort((x, y) => x.observationOpenTimeMs - y.observationOpenTimeMs || x.scopeKey.localeCompare(y.scopeKey) || x.featureId.localeCompare(y.featureId));
  observations.push(...support);
  const inputSnapshots = engines.map(e => ({ series: scopeKeyOf([e.series.identity]), snapshotHash: e.series.snapshotHash }));
  const registryHash = featureRegistryHash();
  const policyHash = anomalyPolicyHash(policy);
  return {
    timeframe, fromMs: input.fromMs, toMs: input.toMs, registryHash, policyHash, inputSnapshots, observations, events,
    resultHash: hashObject({ engine: FEATURE_ENGINE_VERSION, registryHash, policyHash, observations: observations.map(o => o.observationHash), events: events.map(e => [e.eventId, e.history.map(h => h.entryHash)]) })
  };
}

/** Concise machine-readable report of a Stage 7 run (no secrets; labelled by evidence class). */
export function stage7Report(r: Stage7Result): Record<string, unknown> {
  const byFeature = new Map<string, Record<string, number>>();
  for (const o of r.observations) {
    const m = byFeature.get(o.featureId) ?? {};
    m[o.availability] = (m[o.availability] ?? 0) + 1;
    byFeature.set(o.featureId, m);
  }
  const classes = new Set(r.observations.map(o => o.evidenceClass));
  return {
    schema: "vie-stage7-report-v1",
    label: "VIE market intelligence — RESEARCH OBSERVATIONS ONLY; not trading signals; thresholds provisional; notification disabled",
    evidenceClass: classes.size === 1 ? [...classes][0] : "mixed",
    timeframe: r.timeframe, window: { from: new Date(r.fromMs).toISOString(), to: new Date(r.toMs).toISOString() },
    registryHash: r.registryHash, anomalyPolicyHash: r.policyHash, resultHash: r.resultHash, inputSnapshots: r.inputSnapshots,
    featureDefinitions: FEATURE_DEFINITIONS.length,
    featureAvailability: Object.fromEntries([...byFeature.entries()].sort()),
    anomalies: {
      total: r.events.length,
      byClass: Object.fromEntries([...MARKET_ANOMALY_CLASSES, ...DATA_QUALITY_ANOMALY_CLASSES].map(c => [c, r.events.filter(e => e.anomalyClass === c).length])),
      events: r.events.map(e => ({
        eventId: e.eventId, class: e.anomalyClass, kind: e.anomalyKind, scope: e.scopeKey, start: new Date(e.startOpenTimeMs).toISOString(), direction: e.direction,
        severity: e.severity, confidence: e.confidence, magnitude: e.magnitude, finalState: e.history.at(-1)?.toState, windows: e.history.filter(h => h.toState === "detected" || h.toState === "updated").length,
        notificationState: e.notificationState, evidenceClass: e.evidenceClass, detectionEvidenceHash: e.detectionEvidenceHash
      }))
    }
  };
}
