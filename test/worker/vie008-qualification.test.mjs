import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { hashObject, protocolHash, s05ProtocolV1, syntheticS05Fixture } from "../../packages/research/dist/index.js";
import { assessCosts, roundTripBps } from "../../apps/worker/dist/vie008/costs.js";
import { qualifyDataset } from "../../apps/worker/dist/vie008/dataset.js";
import { manifestFor, vie008Fixture, VIE008_FIXTURES } from "../../apps/worker/dist/vie008/fixtures.js";
import { QUALIFICATION_STATES, loadThresholds, stateOfChecks, validateThresholds, worstState } from "../../apps/worker/dist/vie008/model.js";
import { buildVie008Report } from "../../apps/worker/dist/vie008/report.js";
import { runVie008 } from "../../apps/worker/dist/vie008/cli.js";
import { validateS05 } from "../../apps/worker/dist/vie008/validation.js";

/**
 * Stage 9 (VIE-008) historical data qualification and research validation.
 * Every input here is a labelled synthetic fixture or a row-less declaration of
 * a real archive: none of it is market evidence, and no test contacts a network.
 * Where a test relabels fixture rows as "historical", it does so only to drive
 * the real-data code path and asserts that the result is still NOT qualified.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readJson = rel => JSON.parse(readFileSync(path.join(ROOT, rel), "utf8"));
const thresholds = () => loadThresholds(ROOT);
const rights = () => readJson("config/market-data-rights-register.v2.json");
const costRegister = () => readJson("config/cost-and-margin-source-register.v1.json");
const PRICE_START = Date.UTC(2019, 0, 1), PRICE_END = Date.UTC(2026, 11, 1);
const BTC_1D = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1d" };
const APPROVAL = { approvedBy: "fixture-owner", approvedAt: "2027-01-01T00:00:00Z", evidenceRef: "fixture://vie008-test-only" };
const AT = "2026-12-07T00:00:00.000Z";

let cyclesMemo;
const cycles = () => (cyclesMemo ??= syntheticS05Fixture("cycles", "BTCUSDT", "1d", PRICE_START, PRICE_END));
const syntheticManifest = (candles, declared = candles, extra = {}) =>
  ({ ...manifestFor(candles, { datasetId: "t", evidenceClass: "synthetic", series: BTC_1D, kind: "synthetic_fixture", fromMs: PRICE_START, toMs: PRICE_END, declared }), ...extra });
const check = (q, id) => q.checks.find(c => c.id === id);
const approvedThresholds = () => ({ ...thresholds(), status: "approved", approval: APPROVAL });

/** Fixture rows relabelled as an exchange archive, with every approval forged in memory (test-only). */
function forgedHistorical(candles = cycles()) {
  const rows = candles.map(c => ({ ...c, source: "exchange_archive" }));
  const register = rights();
  const entry = register.sources.find(s => s.sourceId === "B6-binance-vision-spot-klines-archive");
  entry.permissionState = "approved_private_historical_research";
  const m = manifestFor(rows, { datasetId: "forged-historical", evidenceClass: "historical", series: BTC_1D, kind: "exchange_archive", fromMs: PRICE_START, toMs: PRICE_END });
  const manifest = { ...m, source: { ...m.source, rightsState: entry.permissionState, rightsApproval: APPROVAL },
    instrument: { ...m.instrument, mappingStatus: "approved", mappingEvidence: "fixture://mapping" } };
  return { rows, manifest, register };
}

// ---------------------------------------------------------------------------
// Thresholds and states
// ---------------------------------------------------------------------------
test("[V01] tracked thresholds are proposed, unapproved, valid and pin the frozen S05 protocol", () => {
  const t = thresholds();
  assert.equal(t.status, "proposed");
  assert.equal(t.approval, null);
  assert.deepEqual(validateThresholds(t), []);
  assert.equal(t.protocol.protocolHash, protocolHash(s05ProtocolV1()));
  assert.equal(t.protocol.protocolHash, protocolHash(readJson("config/s05-real-data-protocol.v1.json")));
  assert.deepEqual([...t.evidenceClasses.accepted].sort(), ["historical", "out_of_sample"]);
  for (const item of ["funding_history", "margin_tiers", "maintenance_margin_rules_and_liquidation_semantics"]) assert.ok(t.costs.requiredItems.linear_perpetual.includes(item));
});

test("[V02] every relaxation of the thresholds is refused", () => {
  const mutations = {
    "approved without record": t => { t.status = "approved"; },
    "proposed with approval": t => { t.approval = APPROVAL; },
    "synthetic accepted": t => { t.evidenceClasses.accepted = ["historical", "synthetic"]; },
    "live not excluded": t => { t.evidenceClasses.neverQualifying = ["synthetic"]; },
    "synthetic source allowed": t => { t.dataset.allowedSourceKinds = [...t.dataset.allowedSourceKinds, "synthetic_fixture"]; },
    "options in scope": t => { t.dataset.allowedProductTypes = ["spot", "options"]; },
    "coverage below 99": t => { t.dataset.minCoveragePercent = "98.5"; },
    "coverage not decimal": t => { t.dataset.minCoveragePercent = 99.9; },
    "negative gap limit": t => { t.dataset.maxMissingCandles = -1; },
    "zero-volume share above 1": t => { t.dataset.maxZeroVolumeShare = "1.5"; },
    "rights relaxed": t => { t.dataset.requireApprovedRights = false; },
    "hash match relaxed": t => { t.dataset.requireContentHashMatch = false; },
    "unpinned protocol": t => { t.protocol.protocolHash = "abc"; },
    "unfrozen protocol": t => { t.protocol.requireFrozen = false; },
    "repeatable OOS": t => { t.protocol.oneShotFinalOos = false; },
    "single run": t => { t.protocol.reproducibilityRuns = 1; },
    "too few OOS trades": t => { t.validation.minOosClosedTrades = 10; },
    "PBO above 1": t => { t.validation.maxProbabilityOfBacktestOverfitting = "1.2"; },
    "regimes inconsistent": t => { t.validation.minPositiveRegimes = 4; },
    "VIE-001 policy relaxed": t => { t.vie001.requireApprovedPolicy = false; },
    "VIE-006 policy relaxed": t => { t.vie006.requireApprovedPolicy = false; },
    "costs unapproved": t => { t.costs.requiredStatus = "research_assumption_only"; },
    "perpetual without funding": t => { t.costs.requiredItems.linear_perpetual = t.costs.requiredItems.linear_perpetual.filter(i => i !== "funding_history"); },
    "unknown schema": t => { t.schema = "v0"; }
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const t = thresholds();
    mutate(t);
    assert.ok(validateThresholds(t).length > 0, name + " must be refused");
  }
  assert.deepEqual(validateThresholds(approvedThresholds()), []);
});

test("[V03] states order worst-first; synthetic checks can never exceed fixture_only", () => {
  assert.deepEqual(QUALIFICATION_STATES, ["rejected", "blocked", "evidence_missing", "fixture_only", "evidence_complete_pending_acceptance", "qualified"]);
  assert.equal(worstState([]), "evidence_missing");
  assert.equal(worstState(["qualified", "blocked", "fixture_only"]), "blocked");
  assert.equal(worstState(["evidence_missing", "rejected"]), "rejected");
  const pass = [{ id: "a", outcome: "pass", detail: "" }];
  assert.equal(stateOfChecks(pass, true), "fixture_only");
  assert.equal(stateOfChecks(pass, false), "evidence_complete_pending_acceptance");
  assert.equal(stateOfChecks([...pass, { id: "b", outcome: "missing", detail: "" }], false), "evidence_missing");
  assert.equal(stateOfChecks([...pass, { id: "b", outcome: "blocked", detail: "" }, { id: "c", outcome: "missing", detail: "" }], false), "blocked");
  assert.equal(stateOfChecks([{ id: "b", outcome: "blocked", detail: "" }, { id: "c", outcome: "fail", detail: "" }], false), "rejected");
  assert.ok(!QUALIFICATION_STATES.slice(0, 5).includes("qualified"));
});

// ---------------------------------------------------------------------------
// Dataset qualification
// ---------------------------------------------------------------------------
test("[V04] a clean synthetic series is complete, continuous and aligned, but only fixture_only", () => {
  const rows = cycles();
  const q = qualifyDataset(syntheticManifest(rows), rows, thresholds(), rights());
  assert.equal(q.state, "fixture_only");
  assert.equal(q.metrics.rows, 2891);
  assert.equal(q.metrics.expectedCandles, 2891);
  assert.equal(q.metrics.coveragePercent, "100");
  assert.equal(q.metrics.missingCandles, 0);
  assert.equal(check(q, "rights.approved").outcome, "not_applicable");
  assert.ok(q.checks.every(c => c.outcome === "pass" || c.outcome === "not_applicable"));
  assert.match(q.datasetHash, /^[0-9a-f]{64}$/u);
});

test("[V05] completeness and continuity use exact counts over the declared window", () => {
  const t = thresholds();
  const all = cycles();
  const oneGap = all.filter((_, i) => i !== 1000);
  const q1 = qualifyDataset(syntheticManifest(oneGap), oneGap, t, rights());
  assert.equal(q1.metrics.missingCandles, 1);
  assert.equal(q1.metrics.largestGapCandles, 1);
  assert.equal(q1.metrics.coveragePercent, "99.9654"); // floor(2890 * 100 / 2891, 4 dp)
  assert.equal(q1.state, "fixture_only", "one missing candle is within the proposed limits");

  const threeGap = all.filter((_, i) => i < 1000 || i > 1002);
  const q3 = qualifyDataset(syntheticManifest(threeGap), threeGap, t, rights());
  assert.equal(q3.metrics.missingCandles, 3);
  assert.equal(q3.metrics.largestGapCandles, 3);
  assert.equal(check(q3, "completeness.missing").outcome, "fail");
  assert.equal(check(q3, "continuity.largest_gap").outcome, "fail");
  assert.equal(check(q3, "completeness.coverage").outcome, "fail");
  assert.equal(q3.state, "rejected");

  // Missing history at the start or end of the declared window counts too.
  const truncated = all.slice(5);
  const qt = qualifyDataset(syntheticManifest(truncated), truncated, t, rights());
  assert.equal(qt.metrics.missingCandles, 5);
  assert.equal(qt.state, "rejected");
  const tail = all.slice(0, -2);
  assert.equal(qualifyDataset(syntheticManifest(tail), tail, t, rights()).metrics.missingCandles, 2);
});

test("[V06] integrity defects are each rejected and completeness fails closed when gaps are not countable", () => {
  const t = thresholds();
  const all = cycles();
  const dup = [...all.slice(0, 501), all[500], ...all.slice(501)];
  const qd = qualifyDataset(syntheticManifest(dup), dup, t, rights());
  assert.equal(check(qd, "integrity.ordered_unique").outcome, "fail");
  assert.equal(qd.metrics.coveragePercent, null, "coverage is not computed on an unordered series");
  assert.equal(check(qd, "completeness.coverage").outcome, "fail");

  const mis = all.map((c, i) => (i === 600 ? { ...c, openTimeMs: c.openTimeMs + 3_600_000, closeTimeMs: c.closeTimeMs + 3_600_000 } : c));
  const qm = qualifyDataset(syntheticManifest(mis), mis, t, rights());
  assert.equal(check(qm, "timestamps.aligned").outcome, "fail");
  assert.equal(qm.state, "rejected");

  const ohlc = all.map((c, i) => (i === 700 ? { ...c, high: c.low, low: c.high } : c));
  const qo = qualifyDataset(syntheticManifest(ohlc), ohlc, t, rights());
  assert.equal(check(qo, "integrity.valid_rows").outcome, "fail");
  assert.equal(check(qo, "integrity.valid_rows").observed, 1);

  const foreign = all.map((c, i) => (i === 10 ? { ...c, series: { ...c.series, symbol: "ETHUSDT" } } : c));
  assert.equal(check(qualifyDataset(syntheticManifest(foreign), foreign, t, rights()), "integrity.valid_rows").outcome, "fail");

  const narrow = { ...syntheticManifest(all), window: { from: "2019-01-02", to: "2026-11-30" } };
  const qn = qualifyDataset(narrow, all, t, rights());
  assert.equal(check(qn, "timestamps.within_window").outcome, "fail");
  assert.equal(check(qn, "timestamps.within_window").observed, 1);
});

test("[V07] zero-volume share is exact: 28/2891 passes and 29/2891 fails a 0.01 limit (ceiled to 6 dp)", () => {
  const t = thresholds();
  const zeroed = n => cycles().map((c, i) => (i < n ? { ...c, baseVolume: "0", quoteVolume: "0" } : c));
  const z28 = zeroed(28), z29 = zeroed(29);
  const q28 = qualifyDataset(syntheticManifest(z28), z28, t, rights());
  const q29 = qualifyDataset(syntheticManifest(z29), z29, t, rights());
  assert.equal(q28.metrics.zeroVolumeShare, "0.009686");
  assert.equal(check(q28, "integrity.zero_volume_share").outcome, "pass");
  assert.equal(q29.metrics.zeroVolumeShare, "0.010032"); // 29/2891 = 0.0100311..., ceiled
  assert.equal(check(q29, "integrity.zero_volume_share").outcome, "fail");
});

test("[V08] provenance: delivered rows must reproduce the declared row count, content hash and file list", () => {
  const t = thresholds();
  const all = cycles();
  const altered = all.map((c, i) => (i === 42 ? { ...c, close: c.open } : c));
  const q = qualifyDataset(syntheticManifest(altered, all), altered, t, rights());
  assert.equal(check(q, "provenance.content_hash").outcome, "fail");
  assert.equal(check(q, "provenance.row_count").outcome, "pass");
  const fewer = qualifyDataset({ ...syntheticManifest(all), declaredRowCount: 2890 }, all, t, rights());
  assert.equal(check(fewer, "provenance.row_count").outcome, "fail");
  const noFiles = qualifyDataset({ ...syntheticManifest(all), files: [] }, all, t, rights());
  assert.equal(check(noFiles, "provenance.files").outcome, "fail");
  const traversal = qualifyDataset({ ...syntheticManifest(all), files: [{ path: "../x", sha256: "a".repeat(64) }] }, all, t, rights());
  assert.equal(check(traversal, "provenance.files").outcome, "fail");
});

test("[V09] evidence classes are never mixed, relabelled or live", () => {
  const t = thresholds();
  const all = cycles();
  const live = qualifyDataset({ ...syntheticManifest(all), evidenceClass: "live" }, all, t, rights());
  assert.equal(check(live, "evidence_class.not_live").outcome, "fail");
  assert.equal(live.state, "rejected");
  // A synthetic source cannot be declared historical, and historical rows cannot be synthetic.
  const relabelled = qualifyDataset({ ...syntheticManifest(all), evidenceClass: "historical" }, all, t, rights());
  assert.equal(check(relabelled, "evidence_class.matches_source").outcome, "fail");
  const { manifest, register } = forgedHistorical();
  const syntheticRows = qualifyDataset(manifest, all, t, register);
  assert.equal(check(syntheticRows, "evidence_class.rows_match").outcome, "fail");
  assert.equal(syntheticRows.state, "rejected");
});

test("[V10] rights: the register is authoritative; an approved_* state needs an attributable approval", () => {
  const t = thresholds();
  const { rows, manifest, register } = forgedHistorical();
  // Tracked register: B6 is owner_acceptance_required, so a manifest claiming approval is inconsistent and blocked.
  const tracked = qualifyDataset(manifest, rows, t, rights());
  assert.equal(check(tracked, "rights.state_consistent").outcome, "fail");
  assert.equal(check(tracked, "rights.approved").outcome, "blocked");
  assert.equal(check(tracked, "rights.approved").observed, "owner_acceptance_required");
  // Forged (test-only) approval in register and manifest: rights pass.
  const ok = qualifyDataset(manifest, rows, t, register);
  assert.equal(check(ok, "rights.approved").outcome, "pass");
  assert.equal(ok.state, "evidence_complete_pending_acceptance", "complete evidence still needs owner acceptance");
  // No approval record, unknown source, no register.
  assert.equal(check(qualifyDataset({ ...manifest, source: { ...manifest.source, rightsApproval: null } }, rows, t, register), "rights.approved").outcome, "blocked");
  assert.equal(check(qualifyDataset({ ...manifest, source: { ...manifest.source, rightsSourceId: "Z9-unknown" } }, rows, t, register), "rights.register").outcome, "fail");
  const noRegister = qualifyDataset(manifest, rows, t, null);
  assert.equal(check(noRegister, "rights.register").outcome, "missing");
  assert.equal(check(noRegister, "rights.approved").outcome, "blocked");
  // A register source for another venue or dataset does not match.
  const wrongVenue = qualifyDataset({ ...manifest, source: { ...manifest.source, rightsSourceId: "Y1-bybit-spot-klines-rest" } }, rows, t, register);
  assert.equal(check(wrongVenue, "rights.register").outcome, "fail");
});

test("[V11] instrument mapping must be approved, consistent and complete for perpetuals", () => {
  const t = thresholds();
  const { rows, manifest, register } = forgedHistorical();
  const unverified = qualifyDataset({ ...manifest, instrument: { ...manifest.instrument, mappingStatus: "unverified", mappingEvidence: null } }, rows, t, register);
  assert.equal(check(unverified, "mapping.approved").outcome, "blocked");
  const inconsistent = qualifyDataset({ ...manifest, instrument: { ...manifest.instrument, baseAsset: "ETH" } }, rows, t, register);
  assert.equal(check(inconsistent, "mapping.symbol_consistent").outcome, "fail");
  const spotWithContract = qualifyDataset({ ...manifest, instrument: { ...manifest.instrument, contractSize: "1" } }, rows, t, register);
  assert.equal(check(spotWithContract, "mapping.perpetual_contract").outcome, "fail");

  const perpSeries = { ...BTC_1D, productType: "linear_perpetual" };
  const perpRows = rows.map(c => ({ ...c, series: perpSeries }));
  const perp = manifestFor(perpRows, { datasetId: "perp", evidenceClass: "historical", series: perpSeries, kind: "exchange_archive", fromMs: PRICE_START, toMs: PRICE_END });
  for (const contractSize of [null, "0", "-1", "1e3"]) {
    const q = qualifyDataset({ ...perp, instrument: { ...perp.instrument, contractSize } }, perpRows, t, rights());
    assert.equal(check(q, "mapping.perpetual_contract").outcome, "fail", "contract size " + contractSize);
  }
  assert.equal(check(qualifyDataset(perp, perpRows, t, rights()), "mapping.perpetual_contract").outcome, "pass");
});

test("[V12] a real archive declared without rows is blocked/missing, never rejected and never qualified", () => {
  const { price } = vie008Fixture("real-unapproved");
  assert.equal(price.candles.length, 0);
  const q = qualifyDataset(price.manifest, price.candles, thresholds(), rights());
  assert.equal(q.state, "blocked");
  assert.ok(!q.checks.some(c => c.outcome === "fail"), "no data-quality failure is invented");
  assert.equal(check(q, "completeness.coverage").outcome, "missing");
  assert.equal(check(q, "provenance.row_count").outcome, "missing");
  assert.equal(check(q, "rights.approved").observed, "owner_acceptance_required");
  assert.equal(check(q, "mapping.approved").outcome, "blocked");
});

// ---------------------------------------------------------------------------
// Costs, funding, margin and liquidation
// ---------------------------------------------------------------------------
test("[V13] costs: real runs are blocked by every non-approved register item; scenarios are exact", () => {
  const t = thresholds(), protocol = s05ProtocolV1();
  const spot = assessCosts(costRegister(), "binance", "spot", protocol, t, false);
  for (const item of t.costs.requiredItems.spot) assert.equal(spot.checks.find(c => c.id === "costs." + item).outcome, "blocked", item);
  assert.equal(spot.checks.find(c => c.id === "costs.funding_semantics").outcome, "pass");
  assert.match(spot.treatment.funding, /Not applicable/u);

  const perp = assessCosts(costRegister(), "bybit", "linear_perpetual", protocol, t, false);
  for (const item of t.costs.requiredItems.linear_perpetual) assert.equal(perp.checks.find(c => c.id === "costs." + item).outcome, "blocked", item);
  assert.equal(perp.checks.find(c => c.id === "costs.funding_semantics").observed, "unavailable", "perpetual funding is unavailable, never zero");
  assert.match(perp.treatment.liquidation, /no generic cross-venue formula/u);

  const fixture = assessCosts(costRegister(), "binance", "spot", protocol, t, true);
  assert.ok(fixture.checks.filter(c => c.id.startsWith("costs.") && t.costs.requiredItems.spot.includes(c.id.slice(6))).every(c => c.outcome === "not_applicable"));
  assert.ok(assessCosts(null, "binance", "spot", protocol, t, false).checks.some(c => c.outcome === "missing"));

  const approved = costRegister();
  for (const s of approved.sources) s.status = "approved";
  assert.ok(assessCosts(approved, "binance", "spot", protocol, t, false).checks.every(c => c.outcome === "pass"));
  assert.equal(assessCosts(approved, "binance", "spot", protocol, { ...t, validation: { ...t.validation, primaryCostScenario: "invented" } }, false).checks.find(c => c.id === "costs.scenario.invented").outcome, "fail");

  assert.equal(roundTripBps({ feeBpsPerSide: "7.5", halfSpreadBps: "2.5", slippageBpsPerSide: "2.5" }), "25");
  assert.equal(roundTripBps({ feeBpsPerSide: "0.1", halfSpreadBps: "0.2", slippageBpsPerSide: "0.0000001" }), "0.6000002");
  for (const s of protocol.costs.scenarios) assert.equal(spot.scenarioRoundTripBps[s.label], roundTripBps(s));
});

// ---------------------------------------------------------------------------
// S05 protocol enforcement (fast paths: no experiments run)
// ---------------------------------------------------------------------------
test("[V14] S05: an edited, unfrozen or out-of-scope protocol is rejected before any experiment runs", () => {
  const t = thresholds();
  const rows = cycles();
  const dataset = qualifyDataset(syntheticManifest(rows), rows, t, rights());
  const base = { protocolFileHash: t.protocol.protocolHash, thresholds: t, dataset, evidenceClass: "synthetic", sourceKind: "synthetic_fixture", candles: rows, priorOosEvaluations: [], runFinalOos: false };
  const edited = s05ProtocolV1();
  edited.windows.warmupCandles += 1;
  const r1 = validateS05({ ...base, protocol: edited });
  assert.equal(r1.s05.state, "rejected");
  assert.equal(r1.s05.checks.find(c => c.id === "protocol.pinned_hash").outcome, "fail");
  assert.equal(r1.oos.outputs.reason, "protocol_rejected");
  const unfrozen = { ...s05ProtocolV1(), status: "draft" };
  assert.equal(validateS05({ ...base, protocol: unfrozen }).s05.checks.find(c => c.id === "protocol.frozen").outcome, "fail");
  const fileDrift = validateS05({ ...base, protocol: s05ProtocolV1(), protocolFileHash: "0".repeat(64) });
  assert.equal(fileDrift.s05.checks.find(c => c.id === "protocol.tracked_file").outcome, "fail");
  assert.equal(fileDrift.s05.state, "rejected");
  const other = { ...dataset, series: "binance:spot:DOGEUSDT:1d" };
  assert.equal(validateS05({ ...base, protocol: s05ProtocolV1(), dataset: other }).s05.checks.find(c => c.id === "protocol.instrument").outcome, "fail");
});

test("[V15] S05 never runs on a rejected dataset", () => {
  const { price } = vie008Fixture("synthetic-defective");
  const t = thresholds();
  const dataset = qualifyDataset(price.manifest, price.candles, t, rights());
  assert.equal(dataset.state, "rejected");
  const r = validateS05({ protocol: s05ProtocolV1(), protocolFileHash: t.protocol.protocolHash, thresholds: t, dataset, evidenceClass: "synthetic", sourceKind: "synthetic_fixture",
    candles: price.candles, priorOosEvaluations: [], runFinalOos: false });
  for (const d of [r.s05, r.oos, r.robustness]) {
    assert.equal(d.state, "blocked");
    assert.equal(d.outputs.reason, "dataset_rejected");
  }
});

// ---------------------------------------------------------------------------
// End-to-end reports (each full run executes the pre-registered S05 matrix twice)
// ---------------------------------------------------------------------------
test("[V16] synthetic end-to-end: fixture_only research, suppressed OOS, gated metrics not applicable, never qualified", () => {
  const inputs = vie008Fixture("synthetic-cycles");
  const ctx = { root: ROOT, at: AT, thresholds: thresholds(), costRegister: costRegister(), rightsRegister: rights(),
    acceptance: { acceptedBy: "fixture-owner", acceptedAt: AT, evidenceRef: "fixture://x", reportHash: "0".repeat(64) } };
  const r = buildVie008Report(inputs, ctx);
  assert.equal(r.qualified, false);
  assert.equal(r.state, "blocked");
  assert.equal(r.evidenceClass, "synthetic");
  assert.deepEqual(r.evidenceByClass.historical, []);
  assert.deepEqual(r.evidenceByClass.out_of_sample, []);
  assert.deepEqual(r.evidenceByClass.live, []);
  const dim = id => r.dimensions.find(d => d.id === id);
  for (const id of ["s05_protocol_and_validation", "s05_final_oos", "robustness_and_overfitting"]) assert.equal(dim(id).state, "fixture_only", id);
  assert.equal(dim("s05_final_oos").checks[0].observed, "suppressed");
  assert.equal(dim("s05_protocol_and_validation").outputs.evidenceLabel, "fixture_not_evidence");
  assert.equal(dim("s05_protocol_and_validation").checks.find(c => c.id === "reproducibility.identical_results").outcome, "pass");
  for (const c of dim("robustness_and_overfitting").checks) assert.equal(c.outcome, "not_applicable", c.id);
  assert.equal(dim("vie001_baseline").checks.find(c => c.id === "vie001.policy_approved").outcome, "blocked");
  assert.equal(dim("vie006_features_anomalies").checks.find(c => c.id === "vie006.deterministic").outcome, "pass");
  assert.equal(dim("vie006_features_anomalies").checks.find(c => c.id === "vie006.fixture_labelled").outcome, "pass");
  // The regime split is exact and reported even on fixtures.
  const regimes = dim("robustness_and_overfitting").outputs.volatilityRegimes;
  assert.equal(regimes.regimes.length, 3);
  assert.equal(regimes.cutpoints.length, 2);
  // Hashes pin every input; the report hash covers the body.
  assert.equal(r.hashes.policies.s05Protocol, thresholds().protocol.protocolHash);
  assert.equal(r.hashes.policies.thresholds, hashObject(thresholds()));
  assert.equal(r.hashes.code.basis, "source");
  assert.match(r.hashes.code.hash, /^[0-9a-f]{64}$/u);
  const { reportHash, ...body } = r;
  assert.equal(reportHash, hashObject(body));
  assert.match(r.label, /not a performance claim/u);
  assert.deepEqual(r.blockers.map(b => b.check).sort(), ["thresholds.approved", "vie001.policy_approved", "vie006.policy_approved"]);
});

test("[V17] real-data path with forged approvals: one-shot OOS consumed, VIE-006 evidence missing, acceptance cannot qualify", () => {
  const { rows, manifest, register } = forgedHistorical();
  const approvedCosts = costRegister();
  for (const s of approvedCosts.sources) s.status = "approved";
  const series = "binance:spot:BTCUSDT:1d";
  const r = buildVie008Report({ label: "forged historical (test-only; not evidence)", price: { manifest, candles: rows }, volume: null }, {
    root: ROOT, at: AT, thresholds: approvedThresholds(), costRegister: approvedCosts, rightsRegister: register,
    priorOosEvaluations: [{ protocolHash: thresholds().protocol.protocolHash, series }],
    acceptance: { acceptedBy: "fixture-owner", acceptedAt: AT, evidenceRef: "fixture://x", reportHash: "0".repeat(64) }
  });
  assert.equal(r.qualified, false);
  assert.notEqual(r.state, "qualified");
  assert.equal(r.evidenceClass, "historical");
  assert.equal(r.datasets[0].state, "evidence_complete_pending_acceptance");
  const dim = id => r.dimensions.find(d => d.id === id);
  assert.equal(dim("s05_final_oos").evidenceClass, "out_of_sample", "the final OOS is reported in its own class");
  assert.equal(dim("s05_final_oos").checks.find(c => c.id === "oos.one_shot").outcome, "blocked");
  assert.equal(dim("vie006_features_anomalies").checks.find(c => c.id === "vie006.trade_derived_real_data").outcome, "missing");
  assert.equal(dim("vie001_baseline").checks.find(c => c.id === "vie001.dataset").outcome, "missing");
  // Real metric gates are evaluated (pass or fail), never marked not_applicable.
  for (const c of dim("robustness_and_overfitting").checks) assert.notEqual(c.outcome, "not_applicable", c.id);
  assert.deepEqual(r.evidenceByClass.synthetic, []);
  assert.deepEqual(r.evidenceByClass.out_of_sample, ["s05_final_oos"]);
  assert.equal(r.dimensions.find(d => d.id === "s05_protocol_and_validation").outputs.evidenceLabel, "real_data_research_not_validated");
});

// ---------------------------------------------------------------------------
// CLI (offline)
// ---------------------------------------------------------------------------
const quietOut = () => { const out = { text: "", err: "" }; return { out, sink: { stdout: s => { out.text += s; }, stderr: s => { out.err += s; } } }; };

test("[V18] CLI: flags are validated and the real-unapproved declaration is blocked, deterministic and written 0600", () => {
  const prior = process.exitCode;
  try {
    const dir = mkdtempSync(path.join(tmpdir(), "vie008-"));
    try {
      const file = path.join(dir, "report.json");
      const a = quietOut();
      const r1 = runVie008(new Map([["fixture", "real-unapproved"], ["format", "json"], ["output", file], ["repo-root", ROOT]]), a.sink);
      assert.equal(process.exitCode, 3);
      assert.equal(r1.state, "blocked");
      assert.equal(r1.qualified, false);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(JSON.parse(readFileSync(file, "utf8")).reportHash, r1.reportHash);
      assert.equal(JSON.parse(a.out.text).reportHash, r1.reportHash);
      const r2 = runVie008(new Map([["fixture", "real-unapproved"], ["format", "text"], ["repo-root", ROOT]]), quietOut().sink);
      assert.equal(r2.reportHash, r1.reportHash, "identical inputs and --at give an identical report");
      for (const id of ["s05_protocol_and_validation", "robustness_and_overfitting"]) assert.equal(r1.dimensions.find(d => d.id === id).state, "evidence_missing");
      assert.ok(r1.blockers.some(b => b.check === "rights.approved"));
      assert.ok(r1.blockers.some(b => b.check === "costs.spot_maker_taker_fees"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const bad = [
      [["fixture", "real-unapproved"], ["unknown", "x"]],
      [["fixture", "real-unapproved"], ["manifest", "m.json"]],
      [],
      [["fixture", "nope"]],
      [["fixture", "real-unapproved"], ["at", "yesterday"]],
      [["fixture", "real-unapproved"], ["format", "xml"]],
      [["manifest", "m.json"]]
    ];
    for (const flags of bad) assert.throws(() => runVie008(new Map(flags), quietOut().sink), JSON.stringify(flags));
    assert.deepEqual([...VIE008_FIXTURES], ["synthetic-cycles", "synthetic-whipsaw", "synthetic-perpetual", "synthetic-defective", "real-unapproved"]);
  } finally { process.exitCode = prior; }
});

test("[V19] CLI: a locally supplied dataset is evaluated offline from files; admin exit codes are 3 and 1", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vie008-"));
  try {
    const { price } = vie008Fixture("synthetic-defective");
    writeFileSync(path.join(dir, "m.json"), JSON.stringify(price.manifest));
    writeFileSync(path.join(dir, "c.json"), JSON.stringify(price.candles));
    const admin = path.join(ROOT, "apps/worker/dist/admin.js");
    const env = { PATH: process.env.PATH ?? "", HOME: dir };
    const ok = spawnSync(process.execPath, [admin, "vie:history:qualify", "--manifest", path.join(dir, "m.json"), "--candles", path.join(dir, "c.json"), "--format", "text"], { env, encoding: "utf8" });
    assert.equal(ok.status, 3, ok.stderr);
    assert.match(ok.stdout, /REJECTED \(not qualified\)/u);
    assert.match(ok.stdout, /integrity\.ordered_unique/u);
    const err = spawnSync(process.execPath, [admin, "vie:history:qualify", "--fixture", "synthetic-cycles", "--bogus", "1"], { env, encoding: "utf8" });
    assert.equal(err.status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("[V20] the Stage 9 code is offline: no network, database, Telegram or payment access", () => {
  const dir = path.join(ROOT, "apps/worker/src/vie008");
  for (const f of readdirSync(dir)) {
    const src = readFileSync(path.join(dir, f), "utf8");
    for (const forbidden of [/\bfetch\(/u, /https?:\/\//u, /from "pg"/u, /@vie-mavi\/(persistence|exchange-adapters|ingestion|notifications|publication)/u, /node:(http|https|net|dgram|tls)/u, /from "[^"]*telegram/iu, /api\.telegram/iu, /sendInvoice|createInvoiceLink/u]) {
      assert.ok(!forbidden.test(src), f + " must not match " + forbidden);
    }
  }
});
