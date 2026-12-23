import { TIMEFRAME_MS, decAdd, decCmp, decDiv, decMul, decSub, decSum, type Candle, type OneMinuteAggregate } from "@vie-mavi/domain";
import {
  BASELINE_ENGINE_VERSION, buildS05ExperimentMatrix, computeBaselineV2, fundingSourceFor, hashObject, indexObservations, matrixHash, observationsFromCandles,
  protocolHash, protocolWindows, runS05Experiment, runS05Replay, baselinePolicyHash, proposedBaselinePolicy,
  type BaselinePolicyDocument, type CostModel, type DataClass, type ExperimentResult, type S05Protocol
} from "@vie-mavi/research";
import { FEATURE_DEFINITIONS, anomalyPolicyHash, barsFromAggregates, featureRegistryHash, proposedAnomalyPolicy, runStage7, type AnomalyPolicy } from "@vie-mavi/features";
import { stateOfChecks, type Check, type DatasetManifest, type EvidenceClass, type QualificationState, type SourceKind, type Thresholds } from "./model.js";
import type { DatasetQualification } from "./dataset.js";

/** Research dimensions of a Stage 9 run. Fixture metrics are computed and reported, but never accepted as evidence. */
export interface DimensionResult {
  readonly id: "s05_protocol_and_validation" | "s05_final_oos" | "robustness_and_overfitting" | "vie001_baseline" | "vie006_features_anomalies";
  /** The one evidence class this dimension's results belong to (classes are never pooled). */
  readonly evidenceClass: EvidenceClass;
  readonly state: QualificationState;
  readonly checks: readonly Check[];
  readonly outputs: Record<string, unknown>;
}

const dataClassOf = (evidence: EvidenceClass, kind: SourceKind): DataClass =>
  evidence === "synthetic" ? "synthetic" : kind === "local_import" ? "local_import" : "exchange";

/** Exact decimal comparison against a threshold; null (unavailable) is reported as missing, never as zero. */
function gate(checks: Check[], id: string, value: string | null, op: ">" | ">=" | "<=", threshold: string, detail: string, synthetic: boolean, reason?: string): void {
  if (value === null || value === "non_finite") { checks.push({ id, outcome: synthetic ? "not_applicable" : "missing", detail: detail + " Unavailable" + (reason ? " (" + reason + ")" : "") + ".", observed: null, threshold }); return; }
  const c = decCmp(value, threshold);
  const ok = op === ">" ? c > 0 : op === ">=" ? c >= 0 : c <= 0;
  checks.push({ id, outcome: synthetic ? "not_applicable" : ok ? "pass" : "fail", detail: detail + (synthetic ? " Fixture value; not evidence." : ""), observed: value, threshold: op + " " + threshold });
}

type Diag = { status: "computed"; value: Record<string, unknown> } | { status: "unavailable"; reason: string };
const diag = (o: unknown): Diag | null => (o !== null && typeof o === "object" && "status" in o ? o as Diag : null);
const field = (d: Diag | null, k: string): string | null => (d?.status === "computed" && typeof d.value[k] === "string" ? d.value[k] as string : null);
const summaryOf = (r: ExperimentResult | undefined, label: string): { expectancy: string | null; completed: number } | null => {
  const s = ((r?.outputs["results"] as Record<string, { summary: { expectancy: string | null; completed: number } }> | undefined)?.[label])?.summary;
  return s === undefined ? null : { expectancy: s.expectancy, completed: s.completed };
};

// ---------------------------------------------------------------------------
// S05: frozen protocol, reproducible experiments, one-shot OOS, acceptance
// ---------------------------------------------------------------------------
export interface S05ValidationInput {
  readonly protocol: S05Protocol;
  /** Hash of the tracked config/s05-real-data-protocol.v1.json, or null when unreadable. */
  readonly protocolFileHash: string | null;
  readonly thresholds: Thresholds;
  readonly dataset: DatasetQualification;
  readonly evidenceClass: EvidenceClass;
  readonly sourceKind: SourceKind;
  readonly candles: readonly Candle[];
  /** Recorded one-shot evaluations (vie.protocol_oos_evaluations) for this series. */
  readonly priorOosEvaluations: readonly { readonly protocolHash: string; readonly series: string }[];
}

/**
 * Final out-of-sample execution is disabled in this build: the one-shot evaluation needs explicit owner
 * authorization and a recorded evaluation (vie.protocol_oos_evaluations). There is no flag, option or
 * parameter that runs it; enabling it is a code change that requires that authorization.
 */
export const FINAL_OOS_EXECUTION_ENABLED = false as const;

export function validateS05(input: S05ValidationInput): { s05: DimensionResult; oos: DimensionResult; robustness: DimensionResult } {
  const { protocol, thresholds: t } = input;
  const synthetic = input.evidenceClass === "synthetic";
  const checks: Check[] = [];
  const oosChecks: Check[] = [];
  const ec = input.evidenceClass;
  const oosClass: EvidenceClass = synthetic ? "synthetic" : "out_of_sample";
  if (input.dataset.state === "rejected") {
    // Never run research on a dataset that failed qualification; the dataset rejection is the finding.
    const blocked = (id: DimensionResult["id"], ecl: EvidenceClass): DimensionResult => ({ id, evidenceClass: ecl, state: "blocked",
      checks: [{ id: id + ".input_dataset", outcome: "blocked", detail: "Input dataset " + input.dataset.datasetId + " was rejected; S05 not run." }], outputs: { reason: "dataset_rejected" } });
    return { s05: blocked("s05_protocol_and_validation", ec), oos: blocked("s05_final_oos", oosClass), robustness: blocked("robustness_and_overfitting", ec) };
  }
  let pHash: string | null = null;
  try { pHash = protocolHash(protocol); } catch (e) { checks.push({ id: "protocol.valid", outcome: "fail", detail: "Protocol failed validation: " + (e instanceof Error ? e.message : String(e)) }); }
  checks.push({ id: "protocol.frozen", outcome: protocol.status === "frozen" ? "pass" : "fail", detail: "Protocol status " + protocol.status + ".", observed: protocol.status, threshold: "frozen" });
  checks.push({ id: "protocol.pinned_hash", outcome: pHash === t.protocol.protocolHash ? "pass" : "fail", detail: "Protocol hash equals the pinned hash (no post-hoc edits).", observed: pHash, threshold: t.protocol.protocolHash });
  checks.push({ id: "protocol.tracked_file", outcome: input.protocolFileHash === null ? "missing" : input.protocolFileHash === pHash ? "pass" : "fail", detail: "Tracked protocol file hashes to the same protocol.", observed: input.protocolFileHash });
  checks.push({ id: "protocol.instrument", outcome: protocol.instruments.includes(input.dataset.series.split(":")[2] ?? "") ? "pass" : "fail", detail: "Series symbol is a protocol instrument." });
  checks.push({ id: "protocol.timeframe", outcome: input.dataset.series.endsWith(":" + protocol.timeframe) ? "pass" : "fail", detail: "Series timeframe equals the protocol timeframe " + protocol.timeframe + "." });
  if (checks.some(c => c.outcome === "fail" && c.id.startsWith("protocol."))) {
    return { s05: { id: "s05_protocol_and_validation", evidenceClass: ec, state: "rejected", checks, outputs: {} },
      oos: { id: "s05_final_oos", evidenceClass: oosClass, state: "evidence_missing", checks: [], outputs: { reason: "protocol_rejected" } },
      robustness: { id: "robustness_and_overfitting", evidenceClass: ec, state: "evidence_missing", checks: [], outputs: { reason: "protocol_rejected" } } };
  }

  const integrityFailures = input.dataset.checks.filter(c => c.outcome === "fail" && /^(integrity|timestamps|completeness|continuity)\./u.test(c.id)).map(c => c.id);
  const productType = input.candles[0]?.series.productType ?? "spot";
  const fill = { version: "next-open-v1" as const, latencyMs: protocol.fill.latencyMs };
  const funding = fundingSourceFor(productType, { status: "not_applicable" });
  const dataClass = dataClassOf(input.evidenceClass, input.sourceKind);
  const series = input.dataset.series;
  const consumed = input.priorOosEvaluations.some(o => o.protocolHash === pHash && o.series === series);
  const matrix = buildS05ExperimentMatrix(protocol);

  // Run every pre-registered experiment N times; a result counts only if every run hashes identically.
  const runs = new Map<string, ExperimentResult>();
  const reproducibility: { experimentId: string; status: string; resultHash: string; reproducible: boolean }[] = [];
  for (const manifest of matrix) {
    if (manifest.phase === "final_oos" && !synthetic) {
      if (consumed) { oosChecks.push({ id: "oos.one_shot", outcome: "blocked", detail: "The one-shot final OOS for this series and protocol was already consumed; read the recorded evaluation, never re-run it." }); continue; }
      if (!FINAL_OOS_EXECUTION_ENABLED) { oosChecks.push({ id: "oos.final_evaluation", outcome: "blocked", detail: "Final OOS execution is disabled in this build pending explicit owner authorization; it needs a dataset whose qualification is otherwise complete and a recorded one-shot evaluation." }); continue; }
    }
    const once = (): ExperimentResult => runS05Experiment({ manifest, protocol, candles: input.candles, dataClass, funding, fill, integrity: { status: integrityFailures.length === 0 ? "pass" : "fail", failures: integrityFailures } });
    const results = Array.from({ length: t.protocol.reproducibilityRuns }, once);
    const reproducible = results.every(r => r.resultHash === results[0]!.resultHash);
    runs.set(manifest.experimentId, results[0]!);
    reproducibility.push({ experimentId: manifest.experimentId, status: results[0]!.status, resultHash: results[0]!.resultHash, reproducible });
  }
  const irreproducible = reproducibility.filter(r => !r.reproducible).map(r => r.experimentId);
  checks.push({ id: "reproducibility.identical_results", outcome: irreproducible.length === 0 ? "pass" : "fail", detail: t.protocol.reproducibilityRuns + " independent runs per experiment hash identically.", observed: irreproducible.join(",") || "all", threshold: "all" });
  const blockedRuns = reproducibility.filter(r => r.status === "blocked").map(r => r.experimentId);
  if (blockedRuns.length > 0) checks.push({ id: "experiments.eligibility", outcome: synthetic ? "not_applicable" : "blocked", detail: "Experiments blocked by protocol eligibility: " + blockedRuns.join(", ") + ".", observed: blockedRuns.length });

  const tf = protocol.timeframe;
  const primary = t.validation.primaryCostScenario, stress = t.validation.stressCostScenario;
  const canonical = runs.get("s05.core.canonical." + tf);
  gate(checks, "validation.primary_net_expectancy", summaryOf(canonical, primary)?.expectancy ?? null, ">", "0", "Validation-window net expectancy under " + primary + " (scenario assumption).", synthetic, productType === "linear_perpetual" ? "perpetual net needs funding history" : undefined);
  if (t.validation.requireNonNegativeStressNetExpectancy) gate(checks, "validation.stress_net_expectancy", summaryOf(canonical, stress)?.expectancy ?? null, ">=", "0", "Net expectancy under " + stress + ".", synthetic);
  if (!synthetic) {
    const oos = runs.get("s05.core.final-oos." + tf);
    const s = summaryOf(oos, primary);
    if (oos !== undefined && oos.status === "completed") {
      oosChecks.push({ id: "oos.closed_trades", outcome: (s?.completed ?? 0) >= t.validation.minOosClosedTrades ? "pass" : "fail", detail: "Closed OOS trades.", observed: s?.completed ?? 0, threshold: ">= " + t.validation.minOosClosedTrades });
      gate(oosChecks, "oos.primary_net_expectancy", s?.expectancy ?? null, ">", "0", "One-shot OOS net expectancy under " + primary + ".", false);
    }
  } else {
    const oos = runs.get("s05.core.final-oos." + tf);
    oosChecks.push({ id: "oos.reserved_for_real_data", outcome: oos?.status === "suppressed" ? "pass" : "fail", detail: "The final OOS is suppressed on fixtures (reserved for one-shot real data).", observed: oos?.status ?? null, threshold: "suppressed" });
  }

  // Robustness, sensitivity and overfitting.
  const rob: Check[] = [];
  const selection = runs.get("s05.core.grid-selection." + tf);
  const dsr = diag(selection?.outputs["deflatedSharpe"]), pbo = diag(selection?.outputs["pbo"]);
  gate(rob, "overfitting.deflated_sharpe", field(dsr, "dsr"), ">=", t.validation.minDeflatedSharpeProbability, "Deflated Sharpe probability of the selected configuration.", synthetic, dsr?.status === "unavailable" ? dsr.reason : undefined);
  gate(rob, "overfitting.pbo", field(pbo, "pbo"), "<=", t.validation.maxProbabilityOfBacktestOverfitting, "Probability of backtest overfitting over the registered grid.", synthetic, pbo?.status === "unavailable" ? pbo.reason : undefined);
  const conc = diag(canonical?.outputs["concentration"]);
  gate(rob, "robustness.top_trade_share", field(conc, "topKShare"), "<=", t.validation.maxTopTradeProfitShare, "Share of gross profit from the single best trade.", synthetic, conc?.status === "unavailable" ? conc.reason : undefined);
  const shuffled = runs.get("s05.neg.shuffled-returns." + tf)?.outputs["empiricalPercentile"] as { status: string; value?: string; reason?: string } | undefined;
  gate(rob, "robustness.shuffled_percentile", shuffled?.status === "computed" ? shuffled.value ?? null : null, ">=", t.validation.minShuffledPercentile, "Real-path gross expectancy percentile among shuffled-shape paths (negative control).", synthetic, shuffled?.reason);
  const byYear = (canonical?.outputs["byYear"] as { period: string; summary: { expectancy: string | null; completed: number } }[] | undefined) ?? [];
  const yearProfit: (string | null)[] = byYear.map(y => (y.summary.expectancy === null ? null : decMul(y.summary.expectancy, String(y.summary.completed))));
  const positives = yearProfit.filter((x): x is string => x !== null && decCmp(x, "0") > 0);
  const yearShare = yearProfit.some(x => x === null) || positives.length === 0 ? null : decDiv(positives.reduce((a, b) => (decCmp(a, b) >= 0 ? a : b)), decSum(positives), 6, "ceil");
  gate(rob, "regime.single_year_profit_share", yearShare, "<=", t.validation.maxSingleYearProfitShare, "Largest single calendar year's share of positive net profit (" + primary + ").", synthetic, yearShare === null ? "net unavailable or no profitable year" : undefined);
  const regimes = volatilityRegimes(input.candles, protocol, t.validation.volatilityRegimes, primary, fill, funding);
  gate(rob, "regime.positive_volatility_regimes", regimes.positive === null ? null : String(regimes.positive), ">=", String(t.validation.minPositiveRegimes), "Volatility terciles (train + validation) with positive net P&L.", synthetic, regimes.reason ?? undefined);
  const sensitivity = Object.fromEntries(["gross_only", ...protocol.costs.scenarios.map(s => s.label)].map(l => [l, summaryOf(runs.get("s05.robust.cost-sensitivity." + tf), l)]));
  const slip = runs.get("s05.robust.slippage-x2." + tf)?.outputs["stressed"] as Record<string, { summary: { expectancy: string | null } }> | undefined;
  const base = runs.get("s05.robust.slippage-x2." + tf)?.outputs["baseline"] as Record<string, { summary: { expectancy: string | null } }> | undefined;
  const slipBase = base?.[protocol.selection.costScenario]?.summary.expectancy ?? null, slipStressed = slip?.[protocol.selection.costScenario]?.summary.expectancy ?? null;
  rob.push({ id: "sensitivity.slippage_x2_sign", outcome: synthetic ? "not_applicable" : slipBase === null || slipStressed === null ? "missing" : decCmp(slipBase, "0") > 0 && decCmp(slipStressed, "0") <= 0 ? "fail" : "pass",
    detail: "Doubling slippage does not reverse a positive net result.", observed: slipStressed, threshold: "same sign as " + String(slipBase) });

  const label = synthetic ? "fixture_not_evidence" : "real_data_research_not_validated";
  return {
    oos: { id: "s05_final_oos", evidenceClass: oosClass, state: oosChecks.length === 0 ? "evidence_missing" : stateOfChecks(oosChecks, synthetic), checks: oosChecks,
      outputs: { evidenceLabel: synthetic ? "fixture_not_evidence" : "out_of_sample_one_shot", consumedBeforeThisRun: consumed, finalOos: synthetic ? null : summaryOf(runs.get("s05.core.final-oos." + tf), primary) } },
    s05: { id: "s05_protocol_and_validation", evidenceClass: ec, state: stateOfChecks(checks, synthetic), checks,
      outputs: { evidenceLabel: label, protocolId: protocol.protocolId, protocolHash: pHash, matrixHash: matrixHash(matrix), experiments: reproducibility.length, reproducibility,
        primaryScenario: primary, canonical: { primary: summaryOf(canonical, primary), stress: summaryOf(canonical, stress) } } },
    robustness: { id: "robustness_and_overfitting", evidenceClass: ec, state: stateOfChecks(rob, synthetic), checks: rob,
      outputs: { evidenceLabel: label, deflatedSharpe: dsr, pbo, concentration: conc, shuffledPercentile: shuffled ?? null, byYear: byYear.map(y => ({ period: y.period, expectancy: y.summary.expectancy, completed: y.summary.completed })),
        volatilityRegimes: regimes, costSensitivity: sensitivity, slippageX2: { baseline: slipBase, stressed: slipStressed } } }
  };
}

/**
 * Volatility regimes: mean (high - low) / close over the preceding 20 candles, split into equal-count
 * terciles on train + validation data only (never the OOS window). Each closed trade belongs to the
 * regime at its entry; P&L per regime is summed exactly.
 */
export function volatilityRegimes(candles: readonly Candle[], protocol: S05Protocol, buckets: number, scenario: string, fill: { version: "next-open-v1"; latencyMs: number }, funding: ReturnType<typeof fundingSourceFor>):
  { positive: number | null; reason: string | null; regimes: { regime: number; trades: number; netPnl: string | null }[]; cutpoints: string[] } {
  const w = protocolWindows(protocol);
  const visible = candles.filter(c => c.openTimeMs < w.validation.endMs);
  const n = 20;
  if (visible.length <= protocol.windows.warmupCandles + n) return { positive: null, reason: "insufficient_history", regimes: [], cutpoints: [] };
  const ranges = visible.map(c => decDiv(decSub(c.high, c.low), c.close, 12, "half_even"));
  const vol = new Map<number, string>();
  let rolling = "0";
  for (let i = 0; i < visible.length; i += 1) {
    rolling = decAdd(rolling, ranges[i]!);
    if (i >= n) rolling = decSub(rolling, ranges[i - n]!);
    if (i >= n - 1 && i + 1 < visible.length) vol.set(visible[i + 1]!.openTimeMs, decDiv(rolling, String(n), 12, "half_even"));
  }
  const sorted = [...vol.values()].sort(decCmp);
  const cutpoints = Array.from({ length: buckets - 1 }, (_, k) => sorted[Math.floor(((k + 1) * sorted.length) / buckets)]!);
  const regimeOf = (ms: number): number | null => { const v = vol.get(ms); return v === undefined ? null : cutpoints.filter(c => decCmp(v, c) >= 0).length; };
  const s = protocol.costs.scenarios.find(x => x.label === scenario);
  if (s === undefined) return { positive: null, reason: "unknown_scenario", regimes: [], cutpoints };
  const costs: CostModel = { version: "scenario:" + s.label, source: "assumption", label: s.label + " (HYPOTHETICAL)", feeBpsPerSide: s.feeBpsPerSide, halfSpreadBps: s.halfSpreadBps, slippageBpsPerSide: s.slippageBpsPerSide };
  const tf = TIMEFRAME_MS[protocol.timeframe];
  const start = visible[0]!.openTimeMs + protocol.windows.warmupCandles * tf;
  const r = runS05Replay({ runId: "vie008:regimes", candles: visible, config: protocol.baseConfig, costs, fill, funding, window: { startMs: start, endMs: w.validation.endMs, label: "train_and_validation" } });
  const per = Array.from({ length: buckets }, (_, k) => ({ regime: k, trades: 0, netPnl: "0" as string | null }));
  for (const tr of r.trades) {
    if (tr.status !== "closed" || tr.entryAtMs === null) continue;
    const g = regimeOf(tr.entryAtMs - (tr.entryAtMs % tf));
    if (g === null) continue;
    const b = per[g]!;
    b.trades += 1;
    b.netPnl = b.netPnl === null || tr.realizedNetPnl === null ? null : decAdd(b.netPnl, tr.realizedNetPnl);
  }
  if (per.some(b => b.netPnl === null)) return { positive: null, reason: "net_pnl_incomplete", regimes: per, cutpoints };
  return { positive: per.filter(b => b.trades > 0 && decCmp(b.netPnl!, "0") > 0).length, reason: null, regimes: per, cutpoints };
}

// ---------------------------------------------------------------------------
// VIE-001 baseline validation
// ---------------------------------------------------------------------------
export function validateVie001(input: { readonly thresholds: Thresholds; readonly dataset: DatasetQualification | null; readonly candles: readonly Candle[]; readonly evidenceClass: EvidenceClass; readonly policy?: BaselinePolicyDocument }): DimensionResult {
  const t = input.thresholds;
  const policy = input.policy ?? proposedBaselinePolicy();
  const synthetic = input.evidenceClass === "synthetic";
  const checks: Check[] = [];
  const hash = baselinePolicyHash(policy);
  checks.push({ id: "vie001.policy_approved", outcome: policy.status === "approved" && policy.approval !== null ? "pass" : "blocked", detail: "VIE-001 policy " + policy.version + " is " + policy.status + " (issue #1).", observed: policy.status, threshold: "approved" });
  if (input.dataset !== null && (input.dataset.state === "rejected" || input.dataset.datasetKind !== "candles")) {
    // Never evaluate the baseline on rejected or wrong-kind input.
    checks.push({ id: "vie001.dataset_state", outcome: "fail", detail: "Volume dataset " + input.dataset.datasetId + " is " + input.dataset.state + " (" + input.dataset.datasetKind + "); VIE-001 not evaluated.", observed: input.dataset.state });
    return { id: "vie001_baseline", evidenceClass: input.evidenceClass, state: stateOfChecks(checks, synthetic), checks, outputs: { policyVersion: policy.version, policyHash: hash } };
  }
  if (input.dataset === null || input.candles.length === 0) {
    checks.push({ id: "vie001.dataset", outcome: "missing", detail: "No volume dataset on a VIE-001-supported timeframe." });
    return { id: "vie001_baseline", evidenceClass: input.evidenceClass, state: stateOfChecks(checks, synthetic), checks, outputs: { policyVersion: policy.version, policyHash: hash } };
  }
  const series = input.candles[0]!.series;
  // Derived intraday timeframes (10m, 45m) have no VIE-001 policy entry: treat them as unsupported, never as supported.
  const support = (policy.timeframes as Partial<Record<string, string>>)[series.timeframe] ?? "unsupported_no_policy_entry";
  checks.push({ id: "vie001.timeframe_supported", outcome: support === "supported" ? "pass" : "fail", detail: "Timeframe " + series.timeframe + " is " + support + " under the policy.", observed: support, threshold: "supported" });
  const observations = indexObservations(observationsFromCandles(input.candles, policy.volume.measure));
  const tf = TIMEFRAME_MS[series.timeframe];
  const points = input.candles.slice(-t.vie001.evaluationPoints);
  const evaluate = (): { status: string; hash: string }[] => points.map(c => {
    const o = computeBaselineV2({ series, observations, historyStartMs: input.candles[0]!.openTimeMs, observationOpenTimeMs: c.openTimeMs, evaluatedAtMs: c.openTimeMs + tf, policy });
    return { status: o.status, hash: o.observationHash };
  });
  const a = evaluate(), b = evaluate();
  checks.push({ id: "vie001.deterministic", outcome: hashObject(a) === hashObject(b) ? "pass" : "fail", detail: "Re-evaluation reproduces every observation hash." });
  const counts: Record<string, number> = {};
  for (const x of a) counts[x.status] = (counts[x.status] ?? 0) + 1;
  const insufficient = a.filter(x => x.status === "insufficient_sample" || x.status === "warmup").length;
  const share = a.length === 0 ? null : decDiv(String(insufficient), String(a.length), 6, "ceil");
  gate(checks, "vie001.insufficient_sample_share", share, "<=", t.vie001.maxInsufficientSampleShare, "Share of evaluation points without enough eligible samples.", synthetic);
  checks.push({ id: "vie001.dataset_state", outcome: input.dataset.state === "blocked" ? "blocked" : input.dataset.state === "evidence_missing" ? "missing" : "pass", detail: "Volume dataset qualification state " + input.dataset.state + ".", observed: input.dataset.state });
  return { id: "vie001_baseline", evidenceClass: input.evidenceClass, state: stateOfChecks(checks, synthetic), checks,
    outputs: { engine: BASELINE_ENGINE_VERSION, policyVersion: policy.version, policyHash: hash, provisional: policy.status !== "approved", evaluated: a.length, statusCounts: counts, observationsHash: hashObject(a) } };
}

// ---------------------------------------------------------------------------
// VIE-006 feature and anomaly validation
// ---------------------------------------------------------------------------
/**
 * VIE-006 is validated on the SUPPLIED trade-derived one-minute aggregates (one mapping), rolled up to
 * 1h bars over the declared window; the first `minHistoryDays - 1` days are the baseline history and the
 * rest is evaluated. Two replays must produce the same result hash; every observation and event must
 * carry the evidence label of its class (fixture_not_evidence / real_data_research_not_validated); no
 * event may be eligible for notification. Absent or unusable input is missing evidence, never a pass.
 */
export function validateVie006(input: {
  readonly thresholds: Thresholds; readonly evidenceClass: EvidenceClass; readonly dataset: DatasetQualification | null; readonly manifest: unknown; readonly rows: unknown; readonly policy?: AnomalyPolicy;
}): DimensionResult {
  const policy = input.policy ?? proposedAnomalyPolicy();
  const synthetic = input.evidenceClass === "synthetic";
  const checks: Check[] = [];
  checks.push({ id: "vie006.policy_approved", outcome: policy.status === "approved" ? "pass" : "blocked", detail: "Anomaly policy " + policy.version + " is " + policy.status + ".", observed: policy.status, threshold: "approved" });
  const outputs: Record<string, unknown> = { registryHash: featureRegistryHash(), featureDefinitions: FEATURE_DEFINITIONS.length, anomalyPolicyHash: anomalyPolicyHash(policy), policyVersion: policy.version };
  const done = (): DimensionResult => ({ id: "vie006_features_anomalies", evidenceClass: input.evidenceClass, state: stateOfChecks(checks, synthetic), checks, outputs });
  if (input.dataset === null) {
    checks.push({ id: "vie006.trade_derived_data", outcome: "missing", detail: "No trade-derived one-minute aggregate dataset supplied" + (synthetic ? "." : "; none is rights-cleared (issue #3).") });
    return done();
  }
  checks.push({ id: "vie006.dataset_state", outcome: input.dataset.state === "rejected" ? "fail" : input.dataset.state === "blocked" ? "blocked" : input.dataset.state === "evidence_missing" ? "missing" : "pass",
    detail: "Trade-aggregate dataset qualification state " + input.dataset.state + ".", observed: input.dataset.state });
  if (input.dataset.state === "rejected" || input.dataset.datasetKind !== "trade_aggregates_1m" || !Array.isArray(input.rows) || input.rows.length === 0) {
    if (input.dataset.datasetKind !== "trade_aggregates_1m") checks.push({ id: "vie006.dataset_kind", outcome: "fail", detail: "VIE-006 needs a trade_aggregates_1m dataset, got " + input.dataset.datasetKind + "." });
    return done();
  }
  const m = input.manifest as DatasetManifest;
  const rows = input.rows as OneMinuteAggregate[];
  const day = 86_400_000;
  const fromMs = Date.parse(m.window.from + "T00:00:00.000Z"), toMs = Date.parse(m.window.to + "T00:00:00.000Z") + day;
  const evalFrom = fromMs + (input.thresholds.tradeAggregates.minHistoryDays - 1) * day;
  if (evalFrom >= toMs) {
    checks.push({ id: "vie006.history", outcome: "missing", detail: "Declared window is shorter than the baseline history plus one evaluation day." });
    return done();
  }
  const identity = { seriesKind: "trade_aggregate" as const, seriesRef: m.instrument.mappingId!, venue: m.series.venue, productType: m.series.productType, instrument: m.series.symbol,
    quoteAsset: m.instrument.quoteAsset, mappingVersion: m.instrument.mappingVersion, dataClass: (synthetic ? "fixture" : m.source.kind === "local_import" ? "local_import" : "exchange") as DataClass };
  const run = (): ReturnType<typeof runStage7> => runStage7({ series: [barsFromAggregates(identity, rows, "1h", { fromMs, toMs })], fromMs: evalFrom, toMs, policy });
  let a: ReturnType<typeof runStage7>, b: ReturnType<typeof runStage7>;
  try { a = run(); b = run(); } catch (e) {
    checks.push({ id: "vie006.replay", outcome: "fail", detail: "Feature replay refused the input: " + (e instanceof Error ? e.message : String(e)) });
    return done();
  }
  checks.push({ id: "vie006.deterministic", outcome: a.resultHash === b.resultHash ? "pass" : "fail", detail: "Two replays of the supplied aggregates produce the same result hash.", observed: a.resultHash.slice(0, 16) });
  const label = synthetic ? "fixture_not_evidence" : "real_data_research_not_validated";
  const mislabelled = a.observations.filter(o => o.evidenceClass !== label).length + a.events.filter(e => e.evidenceClass !== label).length;
  checks.push({ id: "vie006.evidence_labelled", outcome: mislabelled === 0 ? "pass" : "fail", detail: "Every observation and anomaly event is labelled " + label + ".", observed: mislabelled, threshold: 0 });
  const notified = a.events.filter(e => e.notificationState !== "suppressed_research_only").length;
  checks.push({ id: "vie006.research_only", outcome: notified === 0 ? "pass" : "fail", detail: "No anomaly event is eligible for notification.", observed: notified, threshold: 0 });
  checks.push({ id: "vie006.registry_identity", outcome: a.registryHash === featureRegistryHash() && a.policyHash === anomalyPolicyHash(policy) ? "pass" : "fail", detail: "Results carry the current registry and policy hashes." });
  checks.push({ id: "vie006.observations", outcome: a.observations.length > 0 ? "pass" : "missing", detail: "Observations were computed for the evaluation window.", observed: a.observations.length });
  Object.assign(outputs, { evidenceLabel: label, resultHash: a.resultHash, evaluatedFrom: new Date(evalFrom).toISOString(), observations: a.observations.length, events: a.events.length,
    eventsByClass: a.events.reduce<Record<string, number>>((acc, e) => { acc[e.anomalyClass] = (acc[e.anomalyClass] ?? 0) + 1; return acc; }, {}) });
  return done();
}
