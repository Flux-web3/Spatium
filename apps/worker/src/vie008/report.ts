import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { baselinePolicyHash, hashObject, protocolHash, proposedBaselinePolicy, s05ProtocolV1, sha256, type BaselinePolicyDocument, type S05Protocol } from "@vie-mavi/research";
import { anomalyPolicyHash, featureRegistryHash, proposedAnomalyPolicy } from "@vie-mavi/features";
import { assessCosts, type CostAssessment, type CostRegister } from "./costs.js";
import { qualifyDataset, type DatasetQualification, type RightsRegisterLike } from "./dataset.js";
import type { Vie008Inputs } from "./fixtures.js";
import {
  VIE008_ENGINE_VERSION, VIE008_REPORT_SCHEMA, stateOfChecks, validateThresholds, worstState,
  type Check, type EvidenceClass, type QualificationState, type Thresholds
} from "./model.js";
import { validateS05, validateVie001, validateVie006, type DimensionResult } from "./validation.js";

/**
 * The Stage 9 qualification report. Deterministic for identical inputs and `at`;
 * every input is pinned by hash. The best state a run can reach is
 * `evidence_complete_pending_acceptance`: `qualified` additionally needs an
 * attributable owner acceptance of these results on real data.
 */
export interface AcceptanceRecord { readonly acceptedBy: string; readonly acceptedAt: string; readonly evidenceRef: string; readonly reportHash: string }

export interface Vie008Context {
  readonly root: string;
  readonly at: string;
  readonly thresholds: Thresholds;
  readonly protocol?: S05Protocol;
  readonly costRegister: CostRegister | null;
  readonly rightsRegister: RightsRegisterLike | null;
  readonly priorOosEvaluations?: readonly { readonly protocolHash: string; readonly series: string }[];
  readonly runFinalOos?: boolean;
  /** VIE-001 policy under evaluation; defaults to the tracked provisional policy. Never approved by this command. (The VIE-006 anomaly policy cannot be approved in this build: features fails closed.) */
  readonly vie001Policy?: BaselinePolicyDocument;
  /** Owner acceptance of an earlier report's results; never created by this command. */
  readonly acceptance?: AcceptanceRecord | null;
}

export interface Vie008Report {
  readonly schema: typeof VIE008_REPORT_SCHEMA;
  readonly engineVersion: typeof VIE008_ENGINE_VERSION;
  readonly label: string;
  readonly inputLabel: string;
  readonly at: string;
  readonly evidenceClass: EvidenceClass | "mixed";
  readonly state: QualificationState;
  readonly stateReason: string;
  readonly qualified: boolean;
  readonly hashes: {
    readonly sources: string;
    readonly datasets: Readonly<Record<string, string>>;
    readonly policies: {
      readonly s05Protocol: string | null; readonly vie001Policy: string; readonly vie006AnomalyPolicy: string; readonly vie006FeatureRegistry: string;
      readonly thresholds: string; readonly costRegister: string | null; readonly rightsRegister: string | null;
    };
    readonly code: { readonly basis: "source" | "dist" | "unavailable"; readonly files: number; readonly hash: string | null };
    readonly inputs: string;
  };
  readonly thresholds: { readonly id: string; readonly version: string; readonly status: string; readonly problems: readonly string[] };
  readonly run: { readonly checks: readonly Check[] };
  readonly datasets: readonly DatasetQualification[];
  readonly costs: CostAssessment;
  readonly dimensions: readonly DimensionResult[];
  readonly evidenceByClass: Readonly<Record<EvidenceClass, readonly string[]>>;
  readonly blockers: readonly { readonly scope: string; readonly check: string; readonly outcome: string; readonly detail: string }[];
  readonly acceptance: AcceptanceRecord | null;
  readonly boundaries: readonly string[];
  readonly reportHash: string;
}

const CODE_DIRS = ["apps/worker/src/vie008", "packages/research/src", "packages/features/src", "packages/domain/src"];

/** Hash of the exact code that produced the report: sources when present (repository), compiled output otherwise (container image). */
export function codeHash(root: string): Vie008Report["hashes"]["code"] {
  for (const basis of ["source", "dist"] as const) {
    const dirs = CODE_DIRS.map(d => path.join(root, basis === "source" ? d : d.replace(/src(\/vie008)?$/u, "dist$1")));
    if (!dirs.every(d => existsSync(d))) continue;
    const files = dirs.flatMap(d => readdirSync(d).filter(f => (basis === "source" ? f.endsWith(".ts") : f.endsWith(".js"))).sort().map(f => path.join(d, f)));
    const rows = files.map(f => [path.relative(root, f), sha256(readFileSync(f, "utf8"))]);
    return { basis, files: files.length, hash: hashObject(rows) };
  }
  return { basis: "unavailable", files: 0, hash: null };
}

function fileHash(root: string, rel: string): string | null {
  try { return sha256(readFileSync(path.join(root, rel), "utf8")); } catch { return null; }
}

export function buildVie008Report(inputs: Vie008Inputs, ctx: Vie008Context): Vie008Report {
  const t = ctx.thresholds;
  const protocol = ctx.protocol ?? s05ProtocolV1();
  const vie001Policy = ctx.vie001Policy ?? proposedBaselinePolicy();
  const vie006Policy = proposedAnomalyPolicy();
  const runChecks: Check[] = [];
  const thresholdProblems = validateThresholds(t);
  runChecks.push({ id: "thresholds.valid", outcome: thresholdProblems.length === 0 ? "pass" : "fail", detail: thresholdProblems.length === 0 ? "Thresholds pass validation." : thresholdProblems.join("; ") });
  runChecks.push({ id: "thresholds.approved", outcome: t.status === "approved" && t.approval !== null ? "pass" : "blocked", detail: "Acceptance thresholds " + t.version + " are " + t.status + "; results cannot be accepted against proposed thresholds.", observed: t.status, threshold: "approved" });

  // One evidence class per run: datasets are never mixed or relabelled.
  const classes = [...new Set([inputs.price.manifest.evidenceClass, ...(inputs.volume === null ? [] : [inputs.volume.manifest.evidenceClass])])];
  const evidenceClass: EvidenceClass | "mixed" = classes.length === 1 ? classes[0]! : "mixed";
  runChecks.push({ id: "evidence.single_class", outcome: classes.length === 1 ? "pass" : "fail", detail: "Every dataset in a run has the same evidence class (" + classes.join(", ") + ").", observed: classes.join(",") });
  runChecks.push({ id: "evidence.class_accepted", outcome: evidenceClass === "historical" ? "pass" : evidenceClass === "synthetic" ? "not_applicable" : "fail",
    detail: evidenceClass === "synthetic" ? "Synthetic fixtures exercise the pipeline and are never evidence." : evidenceClass === "historical" ? "Historical datasets (the OOS window is reported separately as out_of_sample)." : "Evidence class " + evidenceClass + " cannot be a Stage 9 input." });
  const synthetic = evidenceClass === "synthetic";
  const cls: EvidenceClass = evidenceClass === "mixed" ? "live" : evidenceClass;

  // Datasets.
  const price = qualifyDataset(inputs.price.manifest, inputs.price.candles, t, ctx.rightsRegister);
  const volume = inputs.volume === null ? null : qualifyDataset(inputs.volume.manifest, inputs.volume.candles, t, ctx.rightsRegister);
  const datasets = volume === null ? [price] : [price, volume];

  // Costs (venue and product of the price series).
  const costs = assessCosts(ctx.costRegister, inputs.price.manifest.series.venue, inputs.price.manifest.series.productType, protocol, t, synthetic);

  // Research dimensions.
  const protocolFile = (() => { try { return protocolHash(JSON.parse(readFileSync(path.join(ctx.root, "config/s05-real-data-protocol.v1.json"), "utf8")) as S05Protocol); } catch { return null; } })();
  const s05 = inputs.price.candles.length === 0
    ? null
    : validateS05({ protocol, protocolFileHash: protocolFile, thresholds: t, dataset: price, evidenceClass: cls, sourceKind: inputs.price.manifest.source.kind, candles: inputs.price.candles,
      priorOosEvaluations: ctx.priorOosEvaluations ?? [], runFinalOos: ctx.runFinalOos === true });
  const missing = (id: DimensionResult["id"], ec: EvidenceClass, detail: string): DimensionResult => ({ id, evidenceClass: ec, state: "evidence_missing", checks: [{ id: id + ".input", outcome: "missing", detail }], outputs: {} });
  const noRows = "No rows: no rights-cleared history has been collected (collection requires owner authorization).";
  const dimensions: DimensionResult[] = [
    s05?.s05 ?? missing("s05_protocol_and_validation", cls, noRows),
    s05?.oos ?? missing("s05_final_oos", synthetic ? "synthetic" : "out_of_sample", noRows),
    s05?.robustness ?? missing("robustness_and_overfitting", cls, noRows),
    validateVie001({ thresholds: t, dataset: volume, candles: inputs.volume?.candles ?? [], evidenceClass: cls, policy: vie001Policy }),
    validateVie006({ thresholds: t, evidenceClass: cls, policy: vie006Policy })
  ];
  for (const d of dimensions) {
    if (d.evidenceClass !== cls && !(d.id === "s05_final_oos" && d.evidenceClass === "out_of_sample" && cls === "historical")) {
      runChecks.push({ id: "evidence.dimension_class." + d.id, outcome: "fail", detail: "Dimension evidence class " + d.evidenceClass + " differs from the run class " + cls + "." });
    }
  }

  const evidenceByClass: Record<EvidenceClass, string[]> = { synthetic: [], historical: [], out_of_sample: [], live: [] };
  for (const d of dimensions) evidenceByClass[d.evidenceClass].push(d.id);
  for (const ds of datasets) evidenceByClass[ds.evidenceClass].push("dataset:" + ds.datasetId);

  const acceptance = ctx.acceptance ?? null;
  const costState = stateOfChecks(costs.checks, synthetic);
  const runState = stateOfChecks(runChecks, synthetic);
  let state = worstState([runState, costState, ...datasets.map(d => d.state), ...dimensions.map(d => d.state)]);
  let stateReason: string;
  if (state === "evidence_complete_pending_acceptance") {
    if (acceptance !== null && !synthetic) { state = "qualified"; stateReason = "Real-data evidence complete and accepted by " + acceptance.acceptedBy + "."; }
    else stateReason = "Evidence complete; an attributable owner acceptance of these results is required.";
  } else if (state === "fixture_only") stateReason = "Synthetic fixtures only: the pipeline ran end to end, which demonstrates software behaviour, not market validity.";
  else stateReason = "The worst dimension state is " + state + "; see blockers.";

  const blockers = [
    ...runChecks.map(c => ({ scope: "run", c })), ...costs.checks.map(c => ({ scope: "costs:" + costs.venue + ":" + costs.productType, c })),
    ...datasets.flatMap(d => d.checks.map(c => ({ scope: "dataset:" + d.datasetId, c }))), ...dimensions.flatMap(d => d.checks.map(c => ({ scope: d.id, c })))
  ].filter(x => x.c.outcome === "fail" || x.c.outcome === "blocked" || x.c.outcome === "missing").map(x => ({ scope: x.scope, check: x.c.id, outcome: x.c.outcome, detail: x.c.detail }));

  const hashes = {
    sources: hashObject(datasets.map(d => d.manifestHash)),
    datasets: Object.fromEntries(datasets.map(d => [d.datasetId, d.datasetHash])),
    policies: {
      s05Protocol: (() => { try { return protocolHash(protocol); } catch { return null; } })(),
      vie001Policy: baselinePolicyHash(vie001Policy), vie006AnomalyPolicy: anomalyPolicyHash(vie006Policy), vie006FeatureRegistry: featureRegistryHash(),
      thresholds: hashObject(t), costRegister: ctx.costRegister === null ? null : hashObject(ctx.costRegister), rightsRegister: ctx.rightsRegister === null ? null : hashObject(ctx.rightsRegister)
    },
    code: codeHash(ctx.root)
  };
  const body = {
    schema: VIE008_REPORT_SCHEMA, engineVersion: VIE008_ENGINE_VERSION,
    label: "SPATIUM VIE-008 historical data qualification and research validation — an evidence assessment, not a performance claim; research results are never guaranteed performance",
    inputLabel: inputs.label, at: ctx.at, evidenceClass, state, stateReason, qualified: state === "qualified",
    hashes: { ...hashes, inputs: hashObject({ hashes, at: ctx.at, priorOos: ctx.priorOosEvaluations ?? [], runFinalOos: ctx.runFinalOos === true }) },
    thresholds: { id: t.thresholdsId, version: t.version, status: t.status, problems: thresholdProblems },
    run: { checks: runChecks }, datasets, costs, dimensions, evidenceByClass, blockers, acceptance,
    boundaries: ["offline: no network, no exchange or provider contact, no data collection", "no database writes", "no Telegram, publication, payments or deployment",
      "fixtures are labelled fixture_not_evidence", "real-data qualification requires rights approval, approved thresholds, policies and costs, and an owner acceptance record"]
  };
  return { ...body, reportHash: hashObject(body) };
}

export function renderVie008Text(r: Vie008Report): string {
  const lines = [
    "SPATIUM VIE-008 qualification — " + r.state.toUpperCase() + (r.qualified ? "" : " (not qualified)"),
    "input: " + r.inputLabel, "evidence class: " + r.evidenceClass, "reason: " + r.stateReason,
    "datasets: " + r.datasets.map(d => d.datasetId + "=" + d.state).join(", "),
    "dimensions: " + r.dimensions.map(d => d.id + "[" + d.evidenceClass + "]=" + d.state).join(", "),
    "thresholds: " + r.thresholds.version + " (" + r.thresholds.status + ")",
    "code: " + r.hashes.code.basis + " " + (r.hashes.code.hash ?? "unavailable").slice(0, 16) + "  report: " + r.reportHash.slice(0, 16),
    "blockers (" + r.blockers.length + "):", ...r.blockers.slice(0, 25).map(b => "  - [" + b.outcome + "] " + b.scope + " " + b.check + ": " + b.detail),
    ...(r.blockers.length > 25 ? ["  … " + (r.blockers.length - 25) + " more in the JSON report"] : [])
  ];
  return lines.join("\n") + "\n";
}
