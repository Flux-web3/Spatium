// VIE-006 anomaly classifier and Stage 7 pipeline on deterministic fixtures: taxonomy, data-quality separation,
// severity/confidence semantics, lifecycle, idempotent identity, leakage and replay determinism.
import assert from "node:assert/strict";
import test from "node:test";

import {
  FEATURE_DEFINITIONS, validateRegistry, ANOMALY_TRANSITIONS, FIXTURE_DAYS, FIXTURE_EVAL_DAY_START, FIXTURE_T0, MARKET_ANOMALY_CLASSES, anomalyPolicyHash, barsFromAggregates, evaluateClass,
  fixtureAggregates, fixtureIdentity, pairLookbackStartMs, proposedAnomalyPolicy, runStage7, scanAnomalies, stage7FixtureUniverse, stage7Report, validateAnomalyHistory, visibleUpTo
} from "../../packages/features/dist/index.js";

const H = 3_600_000;
const range = { fromMs: FIXTURE_T0, toMs: FIXTURE_T0 + FIXTURE_DAYS * 86_400_000 };
const universe = stage7FixtureUniverse();
const seriesAll = universe.map(s => barsFromAggregates(fixtureIdentity(s), fixtureAggregates(s), "1h", range));
const run = runStage7({ series: seriesAll, fromMs: FIXTURE_EVAL_DAY_START, toMs: range.toMs });
const at = h => FIXTURE_EVAL_DAY_START + h * H;
const find = (cls, ref, h) => run.events.find(e => e.anomalyClass === cls && e.scopeKey.includes(ref) && (h === undefined || e.startOpenTimeMs === at(h)));

test("policy: provisional, research-only, notification impossible; hashed", () => {
  const p = proposedAnomalyPolicy();
  assert.equal(p.status, "provisional");
  assert.match(anomalyPolicyHash(p), /^[0-9a-f]{64}$/);
  assert.throws(() => anomalyPolicyHash({ ...p, notificationAllowed: true }), /never allow notification/);
  assert.ok(run.events.every(e => e.notificationState === "suppressed_research_only" && e.evidenceClass === "fixture_not_evidence"));
});

test("the classifier describes the constructed scenarios (software behaviour on fixtures, not market evidence)", () => {
  const spot = "binance:spot:BTCUSDT";
  assert.ok(find("isolated_volume_spike", spot, 18), "one-window spike at 17:00 confirmed at 18:00 (no look-ahead)");
  assert.equal(find("isolated_volume_spike", spot, 19), undefined, "the start of a sustained expansion is not an isolated spike");
  assert.ok(find("persistent_volume_expansion", spot, 21));
  assert.ok(find("activity_drought", spot, 9));
  assert.ok(find("buy_dominant_flow", "binance:linear_perpetual:BTCUSDT", 2));
  assert.ok(find("sell_dominant_flow", "binance:linear_perpetual:BTCUSDT", 5));
  assert.ok(find("flow_price_divergence", "binance:linear_perpetual:BTCUSDT", 8), "positive delta with declining price");
  assert.equal(find("flow_price_divergence", "binance:linear_perpetual:BTCUSDT", 8).direction, "down");
  assert.ok(find("price_volume_divergence", spot, 8), "price rise on low activity");
  assert.ok(find("spot_perpetual_divergence", "binance:linear_perpetual:BTCUSDT|trade_aggregate:fixture:binance:spot:BTCUSDT", 19));
  assert.ok(run.events.some(e => e.anomalyClass === "cross_venue_divergence"));
  assert.ok(find("cross_asset_synchronized_activity", spot, 19), "BTC, ETH and SOL expand together at 19:00");
  assert.ok(find("unusual_rpi_composition", "bybit:linear_perpetual", 15));
  assert.ok(find("ingestion_integrity_warning", "bybit:spot:BTCUSDT", 8), "the outage is a data-quality warning");
});

test("data-quality problems never become market anomalies", () => {
  const dq = run.events.filter(e => e.anomalyKind === "data_quality");
  assert.ok(dq.every(e => e.anomalyClass === "ingestion_integrity_warning"));
  // No market event on the Bybit spot series starts inside its outage/incomplete windows.
  const bad = new Set([2, 3, 8, 9].map(at));
  assert.ok(!run.events.some(e => e.anomalyKind === "market" && e.scopeKey === "trade_aggregate:fixture:bybit:spot:BTCUSDT" && bad.has(e.startOpenTimeMs)));
  const warn = new Map([["vie.data_quality", { featureId: "vie.data_quality", availability: "available", values: { integrityWarning: true, state: "stale" } }]]);
  for (const cls of MARKET_ANOMALY_CLASSES.filter(c => !c.startsWith("cross_") && c !== "spot_perpetual_divergence")) {
    assert.equal(evaluateClass(cls, warn, proposedAnomalyPolicy()).kind, "ineligible", cls);
  }
});

test("severity and confidence are ordinal rules: one window is never high; too few trades caps at low", () => {
  for (const e of run.events) {
    if (e.history[0].toState === "detected") assert.notEqual(e.history[0].severity, "high", e.anomalyClass + " single-window detection");
  }
  const p = proposedAnomalyPolicy();
  const spike = (trades) => new Map([
    ["vie.volume_dynamics", { featureId: "vie.volume_dynamics", availability: "available", values: { regime: "normal", previousExpansionRun: 1, previousRvol: "9", abruptChange: "down" } }],
    ["vie.rvol", { featureId: "vie.rvol", availability: "available", values: { rvol: "1" } }],
    ["vie.trade_activity", { featureId: "vie.trade_activity", availability: "available", values: { tradeCount: trades } }]
  ]);
  const scan = trades => scanAnomalies({ anomalyClass: "isolated_volume_spike", scope: [fixtureIdentity(universe[0])], timeframe: "1h", fromMs: at(1), toMs: at(2), policy: p, featuresAt: t => (t === at(1) ? spike(trades) : new Map()) });
  assert.equal(scan(100)[0].severity, "medium", "rvol 9 single window is capped at medium");
  assert.equal(scan(3)[0].severity, "low", "a handful of trades cannot produce more than low");
});

test("lifecycle: every history validates against the transition table; resolved only to retracted, retracted is final; ineligible windows suppress (not resolve)", () => {
  for (const e of run.events) validateAnomalyHistory(e.history);
  assert.deepEqual(ANOMALY_TRANSITIONS.resolved, ["retracted"], "a resolved episode takes no market updates; only a correction may retract it");
  assert.deepEqual(ANOMALY_TRANSITIONS.retracted, []);
  assert.throws(() => validateAnomalyHistory([{ seq: 1, fromState: null, toState: "detected" }, { seq: 2, fromState: "detected", toState: "resolved" }, { seq: 3, fromState: "resolved", toState: "updated" }]), /illegal_transition/);
  assert.throws(() => validateAnomalyHistory([{ seq: 1, fromState: null, toState: "updated" }]), /illegal_transition/);
  const p = proposedAnomalyPolicy();
  const holds = new Map([["vie.volume_delta", { featureId: "vie.volume_delta", availability: "available", values: { deltaRatio: "0.6", trades: 50 } }]]);
  const gap = new Map([["vie.volume_delta", { featureId: "vie.volume_delta", availability: "stale_input", values: {} }]]);
  const seq = { [at(1)]: holds, [at(2)]: gap, [at(3)]: gap, [at(4)]: holds, [at(5)]: new Map([["vie.volume_delta", { featureId: "vie.volume_delta", availability: "available", values: { deltaRatio: "0", trades: 50 } }]]) };
  const [e] = scanAnomalies({ anomalyClass: "buy_dominant_flow", scope: [fixtureIdentity(universe[1])], timeframe: "1h", fromMs: at(1), toMs: at(6), policy: p, featuresAt: t => seq[t] ?? new Map() });
  assert.deepEqual(e.history.map(h => h.toState), ["detected", "suppressed", "updated", "resolved"]);
});

test("idempotent identity: an episode's event ID does not depend on where the scan starts; identical replay produces identical events", () => {
  const mid = runStage7({ series: seriesAll, fromMs: at(21), toMs: range.toMs });
  const full = run.events.find(e => e.anomalyClass === "persistent_volume_expansion" && e.scopeKey === "trade_aggregate:fixture:binance:spot:BTCUSDT");
  const late = mid.events.find(e => e.anomalyClass === "persistent_volume_expansion" && e.scopeKey === full.scopeKey);
  assert.equal(late.eventId, full.eventId);
  assert.deepEqual(late.history.map(h => h.entryHash), full.history.map(h => h.entryHash));
  const again = runStage7({ series: seriesAll, fromMs: FIXTURE_EVAL_DAY_START, toMs: range.toMs });
  assert.equal(again.resultHash, run.resultHash);
  const shuffled = runStage7({ series: [...seriesAll].reverse(), fromMs: FIXTURE_EVAL_DAY_START, toMs: range.toMs });
  assert.equal(shuffled.resultHash, run.resultHash, "input order does not matter");
});

test("results are self-contained: every observation an event cites (including before the range) is in the result", () => {
  for (const r of [run, runStage7({ series: seriesAll, fromMs: at(21), toMs: range.toMs }), runStage7({ series: seriesAll, fromMs: at(18), toMs: at(20) })]) {
    const have = new Set(r.observations.map(o => o.observationHash));
    for (const e of r.events) for (const ref of [...e.detectionEvidence, ...e.history.flatMap(h => h.evidence)]) assert.ok(have.has(ref.observationHash), e.anomalyClass + " cites a missing observation");
    assert.equal(new Set(r.observations.map(o => o.identityHash)).size, r.observations.length, "no duplicate identities");
  }
  const mid = runStage7({ series: seriesAll, fromMs: at(21), toMs: range.toMs });
  assert.ok(mid.observations.some(o => o.observationOpenTimeMs < at(21)), "an episode open at 21:00 brings its earlier evidence");
});

test("no future data: detection at window t is identical when every series is truncated after t", () => {
  const cut = at(12);
  const truncated = runStage7({ series: seriesAll.map(s => visibleUpTo(s, cut + H)), fromMs: FIXTURE_EVAL_DAY_START, toMs: cut + H });
  for (const e of truncated.events) {
    const same = run.events.find(x => x.eventId === e.eventId);
    assert.ok(same, "event " + e.anomalyClass + " at " + new Date(e.startOpenTimeMs).toISOString() + " also exists with full data");
    const upTo = same.history.filter(h => h.observationOpenTimeMs <= cut);
    assert.deepEqual(e.history.map(h => h.entryHash), upTo.map(h => h.entryHash).slice(0, e.history.length));
  }
  const fullObs = new Map(run.observations.filter(o => o.observationOpenTimeMs <= cut && o.featureId !== "vie.xm_lead_lag").map(o => [o.identityHash, o.observationHash]));
  for (const o of truncated.observations.filter(x => x.featureId !== "vie.xm_lead_lag")) assert.equal(o.observationHash, fullObs.get(o.identityHash), o.featureId);
});

test("report is machine-readable, labelled research-only, and identifies fixture evidence", () => {
  const r = stage7Report(run);
  assert.equal(r.evidenceClass, "fixture_not_evidence");
  assert.match(r.label, /RESEARCH OBSERVATIONS ONLY/);
  assert.equal(r.anomalies.total, run.events.length);
  assert.ok(Object.keys(r.featureAvailability).length >= 15);
});

test("[review 5] cross-market anomalies obey the minimum-trade severity cap: insufficient or missing trade evidence caps at low", () => {
  const p = proposedAnomalyPolicy();
  const spotId = fixtureIdentity(universe.find(s => s.productType === "spot" && s.venue === "binance" && s.instrument === "BTCUSDT"));
  const perpId = fixtureIdentity(universe.find(s => s.productType === "linear_perpetual" && s.venue === "binance" && s.instrument === "BTCUSDT"));
  const xm = minTradeCount => new Map([["vie.xm_activity", { featureId: "vie.xm_activity", availability: "available", observationHash: "h" + String(minTradeCount),
    values: { pairKind: "spot_vs_perpetual", divergence: true, rvolDifference: "2.5", minTradeCount } }]]);
  const scan = n => scanAnomalies({ anomalyClass: "spot_perpetual_divergence", scope: [spotId, perpId], timeframe: "1h", fromMs: at(1), toMs: at(6), policy: p,
    featuresAt: t => (t >= at(1) && t < at(5) ? xm(n) : new Map()) });
  const sev = n => { const [e] = scan(n); return e.history.map(h => h.severity).filter(Boolean); };
  assert.ok(sev(500).includes("medium"), "a multi-window divergence with adequate trades reaches medium");
  assert.ok(sev(p.minTradesForEvidence - 1).every(s => s === "low"), "insufficient trade evidence: low only");
  assert.ok(sev(null).every(s => s === "low"), "missing trade evidence: low only");
  const syncObs = minTradeCount => new Map([["vie.xm_synchronized", { featureId: "vie.xm_synchronized", availability: "available", observationHash: "s" + String(minTradeCount),
    values: { pattern: "synchronised", expanding: 3, minTradeCount } }]]);
  const syncScope = universe.filter(s => s.venue === "binance" && s.productType === "spot").map(fixtureIdentity);
  const syncSev = n => scanAnomalies({ anomalyClass: "cross_asset_synchronized_activity", scope: syncScope, timeframe: "1h", fromMs: at(1), toMs: at(6), policy: p,
    featuresAt: t => (t >= at(1) && t < at(5) ? syncObs(n) : new Map()) })[0].history.map(h => h.severity).filter(Boolean);
  assert.ok(syncSev(500).includes("medium"));
  assert.ok(syncSev(3).every(s => s === "low"));
  assert.ok(syncSev(null).every(s => s === "low"));
  // In the fixture run every cross-market event's severity respects its own carried trade evidence.
  const byHash = new Map(run.observations.map(o => [o.observationHash, o]));
  for (const e of run.events.filter(x => ["spot_perpetual_divergence", "cross_venue_divergence", "cross_asset_synchronized_activity"].includes(x.anomalyClass))) {
    for (const h of e.history.filter(x => x.severity)) {
      const n = h.evidence.map(r => byHash.get(r.observationHash)?.values.minTradeCount).find(v => v !== undefined);
      if (n === null || n === undefined || n < p.minTradesForEvidence) assert.equal(h.severity, "low", e.anomalyClass);
    }
  }
});

test("[review 6] policies and feature definitions fail closed: approved status is refused without an approval-evidence model", () => {
  assert.throws(() => anomalyPolicyHash({ ...proposedAnomalyPolicy(), status: "approved" }), /No anomaly policy is owner-approved/);
  assert.throws(() => validateRegistry([{ ...FEATURE_DEFINITIONS[0], parameterStatus: "approved" }]), /no feature parameter is owner-approved/);
  assert.doesNotThrow(() => validateRegistry());
  assert.ok(FEATURE_DEFINITIONS.every(d => d.parameterStatus === "provisional"));
  assert.throws(() => anomalyPolicyHash({ ...proposedAnomalyPolicy(), notificationAllowed: true }), /never allow notification/);
});

test("[review 7] the pair-scan lookback follows policy.maxEpisodeWindows (no hard-coded window count)", () => {
  const p = proposedAnomalyPolicy();
  assert.equal(pairLookbackStartMs(at(10), p, H), at(10) - 48 * H);
  assert.equal(pairLookbackStartMs(at(10), { ...p, maxEpisodeWindows: 72 }, H), at(10) - 72 * H);
  assert.equal(pairLookbackStartMs(at(10), { ...p, maxEpisodeWindows: 3 }, 15 * 60_000), at(10) - 45 * 60_000);
  // A policy with a different episode cap runs end to end and keeps pair-event identity independent of scan start.
  const long = { ...p, version: "vie-anomaly-v1-test-long", maxEpisodeWindows: 60 };
  const full = runStage7({ series: seriesAll, fromMs: FIXTURE_EVAL_DAY_START, toMs: range.toMs, policy: long });
  const mid = runStage7({ series: seriesAll, fromMs: at(20), toMs: range.toMs, policy: long });
  for (const e of mid.events.filter(x => x.anomalyClass === "spot_perpetual_divergence" || x.anomalyClass === "cross_venue_divergence")) {
    const f = full.events.find(x => x.eventId === e.eventId);
    assert.ok(f, e.anomalyClass + " identity is stable under a 60-window policy");
  }
  assert.notEqual(full.policyHash, run.policyHash);
});

test("[review 7] end to end: a pair episode longer than 48 windows keeps its identity and evidence when the scan starts mid-episode under a 400-window policy", () => {
  // 1m bars: the constructed spot/perpetual divergence runs 19:00-23:00 (240 windows), far beyond the old hard-coded 48.
  const M = 60_000;
  const pairSpecs = universe.filter(s => s.venue === "binance" && s.instrument === "BTCUSDT");
  const series1m = pairSpecs.map(s => barsFromAggregates(fixtureIdentity(s), fixtureAggregates(s), "1m", range));
  const long = { ...proposedAnomalyPolicy(), version: "vie-anomaly-v1-test-400", maxEpisodeWindows: 400 };
  const early = runStage7({ series: series1m, fromMs: at(18), toMs: at(23), policy: long });
  const mid = runStage7({ series: series1m, fromMs: at(21), toMs: at(22), policy: long });
  const pick = r => r.events.find(e => e.anomalyClass === "spot_perpetual_divergence" && e.startOpenTimeMs <= at(21) && e.history.some(h => h.observationOpenTimeMs >= at(21)));
  const e1 = pick(early);
  const e2 = pick(mid);
  assert.ok(e1 && e2);
  assert.equal(e1.startOpenTimeMs, at(19));
  assert.ok((at(21) - e2.startOpenTimeMs) / M > 48, "the walk-back reached beyond 48 windows");
  assert.equal(e2.startOpenTimeMs, e1.startOpenTimeMs, "same episode start regardless of scan start");
  assert.equal(e2.eventId, e1.eventId);
  assert.deepEqual(e2.history.map(h => h.entryHash), e1.history.filter(h => h.observationOpenTimeMs < at(22)).map(h => h.entryHash).slice(0, e2.history.length));
  const have = new Set(mid.observations.map(o => o.observationHash));
  for (const ref of [...e2.detectionEvidence, ...e2.history.flatMap(h => h.evidence)]) assert.ok(have.has(ref.observationHash), "evidence before the range is in the result");
  assert.equal(pairLookbackStartMs(at(21), long, M), at(21) - 400 * M);
});
