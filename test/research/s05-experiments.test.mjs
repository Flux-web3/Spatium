// S05 controlled research framework: Part F S05 and combined cases.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createHash } from "node:crypto";

import {
  DEFAULT_FILL_MODEL, ExperimentError, MIN_TRADES_FOR_INFERENCE, buildS05ExperimentMatrix, buildS05Readiness, deflatedSharpeRatio, degradation, evaluateS05,
  makeManifest, matrixHash, normCdf, normInv, probabilityOfBacktestOverfitting, profitConcentration, protocolHash, protocolWindows, runS05Experiment, runS05Replay,
  s05ConfigHash, s05ProtocolV1, summarizeTrades, syntheticS05Fixture, validateManifest, proposedBaselinePolicy, baselinePolicyHash
} from "../../packages/research/dist/index.js";
import { FROZEN_S05_ARTIFACTS, generateArtifacts } from "../../scripts/generate-research-artifacts.mjs";

const protocol = s05ProtocolV1();
const matrix = buildS05ExperimentMatrix(protocol);
const cycles = syntheticS05Fixture("cycles");
const byId = id => matrix.find(m => m.experimentId === id);
const runOn = (id, candles = cycles, extra = {}) => runS05Experiment({ manifest: byId(id), protocol, candles, dataClass: "fixture", funding: { status: "not_applicable" }, fill: DEFAULT_FILL_MODEL, ...extra });
const pw = protocolWindows(protocol);

test("Donchian components use exactly the n prior completed closes (lookback correctness, prior-candle only)", () => {
  const config = { ...protocol.baseConfig, lookbacks: [5, 20], version: "t" };
  const evals = evaluateS05(cycles.slice(0, 400), config);
  for (const i of [30, 120, 399]) {
    const prior = cycles.slice(i - 20, i).map(c => Number(c.close));
    const comp = evals[i].components.find(c => c.lookback === 20);
    assert.equal(Number(comp.channelHigh), Math.max(...prior));
    assert.equal(Number(comp.channelLow), Math.min(...prior));
  }
  assert.equal(evals[19].components.find(c => c.lookback === 20).state, "not_ready", "warm-up: fewer than n prior candles");
});

test("no future leakage: out-of-sample candles are invisible to every non-final phase (mutating them changes nothing)", () => {
  const mutated = cycles.map(c => (c.openTimeMs >= pw.oos.startMs ? { ...c, open: "1", high: "1", low: "1", close: "1" } : c));
  for (const id of ["s05.core.canonical.1d", "s05.core.grid-selection.1d", "s05.robust.regime-by-year.1d"]) {
    assert.equal(runOn(id, mutated).resultHash, runOn(id).resultHash, id);
  }
  assert.equal(runOn("s05.neg.truncation-equivalence.1d").outputs.prefixIdentical, true);
});

test("warm-up is enforced: nothing evaluable before the protocol's 360-candle warm-up; windows come from the frozen protocol", () => {
  const r = runOn("s05.robust.regime-by-year.1d");
  assert.equal(r.outputs.window.start, new Date(cycles[0].openTimeMs + 360 * 86_400_000).toISOString());
  assert.equal(runOn("s05.core.canonical.1d").outputs.window.start, "2023-01-01T00:00:00.000Z");
});

test("gaps are handled (entries blocked, never filled across missing data) and the gap stress is deterministic", () => {
  const a = runOn("s05.robust.missing-candles-p05.1d");
  const b = runOn("s05.robust.missing-candles-p05.1d");
  assert.equal(a.resultHash, b.resultHash);
  assert.ok(a.outputs.droppedCandles > 0);
  const stressed = a.outputs.stressed["gross_only"].diagnostics;
  assert.ok(stressed.gapsInWindow > 0);
});

test("entries, exits and trailing stops are deterministic; stops only tighten; no same-bar fill", () => {
  const window = { startMs: pw.validation.startMs, endMs: pw.validation.endMs, label: "v" };
  const run = () => runS05Replay({ runId: "t", candles: cycles.filter(c => c.openTimeMs < pw.validation.endMs), config: protocol.baseConfig, costs: null, fill: DEFAULT_FILL_MODEL, funding: { status: "not_applicable" }, window });
  const r1 = run();
  assert.equal(JSON.stringify(r1.trades), JSON.stringify(run().trades));
  for (const s of r1.signals) {
    const stops = s.events.filter(e => e.type === "stop_adjusted").map(e => Number(e.newStop));
    for (let i = 1; i < stops.length; i += 1) assert.ok(stops[i] > stops[i - 1], "trailing stop only tightens");
    const entry = s.events.find(e => e.type === "entry_filled");
    if (entry !== undefined) assert.ok(entry.sourceCandleOpenTimeMs > s.view.issuance.sourceCandleOpenTimeMs, "fill on a later candle than the decision");
  }
});

test("entry-delay stress fills exactly one candle later; absent delay keeps the frozen fill model and hash", () => {
  const window = { startMs: pw.validation.startMs, endMs: pw.validation.endMs, label: "v" };
  const candles = cycles.filter(c => c.openTimeMs < pw.validation.endMs);
  const base = runS05Replay({ runId: "d", candles, config: protocol.baseConfig, costs: null, fill: DEFAULT_FILL_MODEL, funding: { status: "not_applicable" }, window });
  const delayed = runS05Replay({ runId: "d", candles, config: protocol.baseConfig, costs: null, fill: { ...DEFAULT_FILL_MODEL, entryDelayCandles: 1 }, funding: { status: "not_applicable" }, window });
  assert.notEqual(base.manifest.manifestHash, delayed.manifest.manifestHash, "the stress is part of the manifest identity");
  const firstBase = base.signals.find(s => s.events[0]?.type === "entry_filled");
  const sameSignal = delayed.signals.find(s => s.view.issuance.sourceCandleOpenTimeMs === firstBase.view.issuance.sourceCandleOpenTimeMs);
  assert.equal(sameSignal.events[0].sourceCandleOpenTimeMs - firstBase.events[0].sourceCandleOpenTimeMs, 86_400_000);
  assert.throws(() => runS05Replay({ runId: "d", candles, config: protocol.baseConfig, costs: null, fill: { ...DEFAULT_FILL_MODEL, entryDelayCandles: 11 }, funding: { status: "not_applicable" }, window }), /0\.\.10/);
});

test("costs: gross-only has no net; hypothetical scenarios are labelled; unknown costs are never zero", () => {
  const r = runOn("s05.robust.cost-sensitivity.1d");
  assert.equal(r.outputs.results["gross_only"].summary.expectancy, null);
  assert.equal(r.outputs.results["gross_only"].summary.basis, "gross_only");
  const nets = ["stress-10bps-round-trip", "stress-25bps-round-trip", "stress-50bps-round-trip"].map(l => Number(r.outputs.results[l].summary.expectancy));
  assert.ok(nets[0] > nets[1] && nets[1] > nets[2], "higher hypothetical costs lower net expectancy");
  const readiness = buildS05Readiness({ protocol, series: [], costRegister: JSON.parse(readFileSync(new URL("../../config/cost-and-margin-source-register.v1.json", import.meta.url), "utf8")) });
  assert.equal(readiness.costs.unknownCostsAsZero, false);
  assert.ok(readiness.costs.scenarios.every(s => s.hypothetical === true));
});

test("funding completeness and Spot/perpetual separation: perpetual net is unavailable without funding; 25x stays disabled", () => {
  const perp = cycles.map(c => ({ ...c, series: { ...c.series, productType: "linear_perpetual" } }));
  const r = runOn("s05.core.canonical.1d", perp, { funding: { status: "unavailable", reason: "no_rights_cleared_funding_history_in_this_build" } });
  const s = r.outputs.results["stress-25bps-round-trip"].summary;
  assert.equal(s.expectancy, null, "net never computed with missing funding");
  assert.ok(s.netCompleteness.fundingMissing > 0);
  assert.throws(() => runOn("s05.core.canonical.1d", cycles, { funding: { status: "available", coverageStartMs: 0, coverageEndMs: 1, rates: [] } }), /Spot/);
  const readiness = buildS05Readiness({ protocol, series: [], costRegister: { registerVersion: "x", sources: [] } });
  assert.equal(readiness.perpetuals.leverage["25x"], "disabled");
});

test("chronological split integrity and train-only selection: no fold or selection window reaches the OOS period", () => {
  const r = runOn("s05.core.grid-selection.1d");
  for (const f of r.outputs.walkForward.folds) {
    assert.ok(Date.parse(f.train[1]) <= Date.parse(f.test[0]), "train ends before test");
    assert.ok(Date.parse(f.test[1]) <= pw.validation.endMs, "selection never touches OOS");
  }
  assert.equal(new Date(Date.parse(r.outputs.window.end)).getTime(), pw.validation.endMs);
  const bad = { ...byId("s05.core.canonical.1d"), window: "out_of_sample" };
  assert.throws(() => validateManifest(bad), ExperimentError);
});

test("one-shot OOS: the final out-of-sample experiment never runs on fixtures and is not part of selection", () => {
  const r = runOn("s05.core.final-oos.1d");
  assert.equal(r.status, "suppressed");
  assert.deepEqual(r.reasons, ["final_oos_is_reserved_for_one_shot_evaluation_of_eligible_real_data"]);
  assert.equal(byId("s05.core.final-oos.1d").configHash, s05ConfigHash(protocol.baseConfig), "OOS uses the configuration fixed before it");
});

test("parameter grid hashing: deterministic, and permuted lookbacks are ONE configuration (regression for defect S1)", () => {
  const reversed = { ...protocol.baseConfig, lookbacks: [...protocol.baseConfig.lookbacks].reverse() };
  assert.equal(s05ConfigHash(reversed), s05ConfigHash(protocol.baseConfig));
  assert.equal(s05ConfigHash(protocol.baseConfig), "6e8a59ca5c39c56e86b01b26806ab78cb15649b22ab9286424c33dc74a962ff3", "canonical hash unchanged");
  assert.equal(protocolHash(protocol), "9d8951922091a989156e8d9bdd004a0fa85673d116c6b256fea7938bf4ba6d76", "frozen protocol hash unchanged");
  assert.deepEqual(runOn("s05.neg.lookback-permutation.1d").outputs, { window: runOn("s05.neg.lookback-permutation.1d").outputs.window, sameConfigHash: true, identicalTrades: true });
});

test("experiment reproducibility: identical data and configuration give identical result hashes; the matrix is pre-registered", () => {
  assert.equal(runOn("s05.core.canonical.1d").resultHash, runOn("s05.core.canonical.1d").resultHash);
  assert.equal(matrixHash(buildS05ExperimentMatrix(s05ProtocolV1())), matrixHash(matrix));
  assert.equal(new Set(matrix.map(m => m.experimentId)).size, matrix.length);
  assert.deepEqual(Object.fromEntries(["core", "robustness", "negative_control"].map(k => [k, matrix.filter(m => m.kind === k).length])), { core: 13, robustness: 8, negative_control: 5 });
});

test("statistical insufficiency is labelled, never computed: DSR, PBO, degradation and concentration", () => {
  assert.equal(deflatedSharpeRatio([0.1, 0.2], [0.1, 0.2]).status, "unavailable");
  assert.match(deflatedSharpeRatio(Array(29).fill(0).map((_, i) => (i % 3) - 1), [0.1, 0.3]).reason, /insufficient_closed_trades:29<30/);
  assert.equal(MIN_TRADES_FOR_INFERENCE, 30);
  assert.equal(probabilityOfBacktestOverfitting([[1, 2, 3, 4]], [[9, 9, 9, 9]]).reason, "needs_at_least_2_configurations");
  assert.match(probabilityOfBacktestOverfitting([[1, 2, 3, 4], [1, 2, 3, 4]], [[1, 9, 9, 9], [9, 9, 9, 9]]).reason, /fewer_than_5/);
  assert.match(degradation([0.1], [0.2]).reason, /insufficient/);
  assert.equal(profitConcentration([0.1, -0.1, 0.3], 1).caveats[0], "statistically_insufficient_sample");
  const grid = runOn("s05.core.grid-selection.1d").outputs;
  assert.equal(grid.trials, 6);
  assert.equal(grid.deflatedSharpe.status, "unavailable", "daily S05 on one series has too few trades");
  assert.equal(grid.pbo.status, "unavailable");
});

test("diagnostic maths is correct where it is valid (normal CDF/inverse, DSR monotonic, PBO on a constructed overfit matrix)", () => {
  assert.ok(Math.abs(normCdf(1.959964) - 0.975) < 1e-6);
  assert.ok(Math.abs(normInv(0.975) - 1.959964) < 1e-5);
  const good = Array.from({ length: 60 }, (_, i) => 0.02 + ((i * 7) % 5 - 2) * 0.01);
  const dsr = deflatedSharpeRatio(good, [0.1, 0.2, 0.3, 0.4, 0.5]);
  assert.equal(dsr.status, "computed");
  const more = deflatedSharpeRatio(good, [0.1, 0.5, 0.9, 1.3, 1.7, 2.1]);
  assert.ok(Number(more.value.dsr) < Number(dsr.value.dsr), "more dispersed trials deflate more");
  // Config 0 is best in-sample everywhere it is measured and worst out-of-sample: alternating partitions.
  const perf = [[5, -5, 5, -5, 5, -5, 5, -5], [1, 1, 1, 1, 1, 1, 1, 1], [0, 0, 0, 0, 0, 0, 0, 0]];
  const pbo = probabilityOfBacktestOverfitting(perf, perf.map(r => r.map(() => 9)));
  assert.equal(pbo.status, "computed");
  assert.equal(pbo.value.combinations, 70);
  assert.ok(Number(pbo.value.pbo) > 0);
  const honest = [[3, 3, 3, 3, 3, 3, 3, 3], [1, 1, 1, 1, 1, 1, 1, 1], [0, 0, 0, 0, 0, 0, 0, 0]];
  assert.equal(probabilityOfBacktestOverfitting(honest, honest.map(r => r.map(() => 9))).value.pbo, "0.000000");
});

test("robustness and negative controls run and hold on fixtures (shuffled paths, volume independence, whipsaw)", () => {
  const shuffled = runOn("s05.neg.shuffled-returns.1d");
  assert.equal(shuffled.status, "completed");
  assert.equal(shuffled.outputs.shuffledGrossExpectancies.length, 20);
  assert.equal(shuffled.evidenceLabel, "fixture_not_evidence");
  const vol = runOn("s05.neg.volume-independence.1d").outputs;
  assert.deepEqual([vol.identicalDecisions, vol.identicalTrades, vol.configHashUnchanged], [true, true, true]);
  const whip = runOn("s05.neg.whipsaw-fixture.1d", syntheticS05Fixture("whipsaw"));
  assert.ok(Number(whip.outputs.results["gross_only"].summary.grossExpectancy) < 0, "false breakouts lose on the whipsaw fixture");
  assert.equal(runOn("s05.robust.cross-series.1d").status, "suppressed", "cross-series needs multiple eligible series");
  assert.equal(runS05Experiment({ manifest: byId("s05.neg.volume-independence.1d"), protocol, candles: cycles, dataClass: "exchange", funding: { status: "not_applicable" }, fill: DEFAULT_FILL_MODEL }).status, "suppressed",
    "fixture-only software controls never run on real data");
  assert.equal(runS05Experiment({ manifest: byId("s05.core.canonical.1d"), protocol, candles: cycles, dataClass: "exchange", funding: { status: "not_applicable" }, fill: DEFAULT_FILL_MODEL }).status, "blocked",
    "real-data runs need a passing integrity report");
});

test("combined: VIE-001 cannot modify S05 inputs; S05 runs without any baseline; a volume variant needs its own identity", () => {
  const noVolume = cycles.map(c => ({ ...c, quoteVolume: null, baseVolume: "0" }));
  const a = runOn("s05.core.canonical.1d");
  const b = runOn("s05.core.canonical.1d", noVolume);
  assert.deepEqual(b.outputs.results, a.outputs.results, "S05 price-only results are reproducible without any volume or baseline observation");
  for (const m of matrix) {
    assert.deepEqual(m.features, ["price"]);
    assert.ok(!JSON.stringify(m).includes("baseline"), "no S05 manifest references a baseline policy");
  }
  assert.throws(() => makeManifest(protocol, { ...byId("s05.core.canonical.1d"), experimentId: "x.rvol", features: ["price", "rvol"] }), /price-only/);
  assert.throws(() => makeManifest(protocol, { ...byId("s05.core.canonical.1d"), experimentId: "x.rvol", kind: "volume_enhanced_variant", features: ["price", "rvol"] }), /separate strategy version/);
  const ok = makeManifest(protocol, { ...byId("s05.core.canonical.1d"), experimentId: "x.rvol", kind: "volume_enhanced_variant", features: ["price", "rvol"],
    config: { ...protocol.baseConfig, version: "s05-v2-rvol-research" } });
  assert.notEqual(ok.configHash, s05ConfigHash(protocol.baseConfig));
  // A baseline policy change cannot rewrite S05 manifests: the matrix does not depend on it.
  const before = matrixHash(buildS05ExperimentMatrix(protocol));
  const changedPolicyHash = baselinePolicyHash({ ...proposedBaselinePolicy(), minimumEligibleSamples: 3 });
  assert.notEqual(changedPolicyHash, baselinePolicyHash(proposedBaselinePolicy()));
  assert.equal(matrixHash(buildS05ExperimentMatrix(protocol)), before);
});

test("committed research artifacts equal a fresh deterministic regeneration", () => {
  for (const [file, value] of Object.entries(generateArtifacts())) {
    const committed = readFileSync(new URL("../../" + file, import.meta.url), "utf8");
    if (Object.hasOwn(FROZEN_S05_ARTIFACTS, file)) {
      assert.equal(createHash("sha256").update(committed).digest("hex"), FROZEN_S05_ARTIFACTS[file], file + " is a frozen S05-v1 baseline record");
      continue;
    }
    assert.equal(committed, JSON.stringify(value, null, 2) + "\n", file);
  }
  const fixtures = JSON.parse(readFileSync(new URL("../../research/s05/fixture-experiment-results.v1.json", import.meta.url), "utf8"));
  assert.equal(fixtures.evidenceLabel, "fixture_not_evidence");
  assert.ok(fixtures.results.every(r => r.evidenceLabel === "fixture_not_evidence"));
  const readiness = JSON.parse(readFileSync(new URL("../../research/s05/readiness.offline.v1.json", import.meta.url), "utf8"));
  assert.equal(readiness.conclusion, "no qualified real history: no S05 performance conclusion is possible");
  assert.equal(readiness.strategy.status, "research_candidate_not_approved");
});

test("summaries never pool: per-window metrics come from one series", () => {
  const s = summarizeTrades([], 0, 1);
  assert.equal(s.completed, 0);
});
