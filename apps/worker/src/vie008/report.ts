import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Candle } from "@vie-mavi/domain";
import { baselinePolicyHash, hashObject, protocolHash, proposedBaselinePolicy, s05ProtocolV1, sha256, type BaselinePolicyDocument, type S05Protocol } from "@vie-mavi/research";
import { anomalyPolicyHash, featureRegistryHash, proposedAnomalyPolicy } from "@vie-mavi/features";
import { assessCosts, type CostAssessment } from "./costs.js";
import { qualifyDataset, type DatasetQualification } from "./dataset.js";
import type { Vie008Inputs } from "./fixtures.js";
import { asCosts, asRights, validateCostRegister, validateRightsRegister } from "./inputs.js";
import {
  VIE008_ENGINE_VERSION, VIE008_REPORT_SCHEMA, stateOfChecks, validateThresholds, worstState,
  type Check, type DatasetManifest, type EvidenceClass, type QualificationState, type Thresholds
} from "./model.js";
import { FINAL_OOS_EXECUTION_ENABLED, validateS05, validateVie001, validateVie006, type DimensionResult } from "./validation.js";

/**
 * The Stage 9 qualification report. Deterministic for identical inputs and `at`; every input is pinned by
 * hash. The best state a run can compute is `evidence_complete_pending_acceptance`.
 *
 * Acceptance integrity: an acceptance object is never enough. It must be an attributable owner approval
 * bound to the exact `evidenceHash` of this report AND verified by a trusted mechanism. No trusted
 * verification mechanism exists in this build (`TRUSTED_ACCEPTANCE_VERIFIER` is null), so every
 * acceptance, however well formed, is `unverifiable` and `qualified` is unreachable.
 */
export interface AcceptanceRecord { readonly acceptedBy: string; readonly acceptedAt: string; readonly evidenceRef: string; readonly evidenceHash: string }

export type AcceptanceStatus =
  | "missing" | "malformed" | "evidence_hash_mismatch" | "not_applicable_synthetic" | "evidence_not_complete" | "unverifiable_no_trusted_verifier";

export interface AcceptanceAssessment {
  readonly status: AcceptanceStatus;
  readonly detail: string;
  /** Hash of the record as supplied (null when absent); the record itself is not trusted. */
  readonly recordHash: string | null;
  readonly boundEvidenceHash: string | null;
}

/** No verifier exists: there is no approval store, signing key or identity binding. Adding one is an owner decision. */
export const TRUSTED_ACCEPTANCE_VERIFIER: null = null;

export interface Vie008Context {
  readonly root: string;
  readonly at: string;
  readonly thresholds: Thresholds;
  readonly protocol?: S05Protocol;
  /** Registers as read from disk; validated at runtime, malformed = fail closed. */
  readonly costRegister: unknown;
  readonly rightsRegister: unknown;
  readonly priorOosEvaluations?: readonly { readonly protocolHash: string; readonly series: string }[];
  /** An owner acceptance as supplied (untrusted); assessed, never trusted. */
  readonly acceptance?: unknown;
  /** VIE-001 policy under evaluation; defaults to the tracked provisional policy. Never approved by this command. (The VIE-006 anomaly policy cannot be approved in this build: features fails closed.) */
  readonly vie001Policy?: BaselinePolicyDocument;
}

export class Vie008InputError extends Error {}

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
  readonly finalOosExecutionEnabled: false;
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
  readonly boundaries: readonly string[];
  /** Hash of everything above: the value an owner acceptance must be bound to. */
  readonly evidenceHash: string;
  readonly acceptance: AcceptanceAssessment;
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

const HEX64 = /^[0-9a-f]{64}$/u;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/u;

/**
 * Assess a supplied acceptance against the report's evidence hash. Never returns a verified status:
 * with no trusted verifier, the best outcome is `unverifiable_no_trusted_verifier`.
 */
export function assessAcceptance(record: unknown, evidenceHash: string, state: QualificationState, synthetic: boolean): AcceptanceAssessment {
  if (record === undefined || record === null) return { status: "missing", detail: "No owner acceptance supplied.", recordHash: null, boundEvidenceHash: null };
  const recordHash = hashObject(record);
  const r = record as Partial<Record<keyof AcceptanceRecord, unknown>>;
  const wellFormed = typeof record === "object" && !Array.isArray(record) && Object.keys(record).sort().join(",") === "acceptedAt,acceptedBy,evidenceHash,evidenceRef" &&
    typeof r.acceptedBy === "string" && r.acceptedBy.trim() !== "" && r.acceptedBy.length <= 128 && typeof r.acceptedAt === "string" && ISO.test(r.acceptedAt) && Number.isFinite(Date.parse(r.acceptedAt)) &&
    typeof r.evidenceRef === "string" && r.evidenceRef.trim() !== "" && r.evidenceRef.length <= 512 && typeof r.evidenceHash === "string" && HEX64.test(r.evidenceHash);
  if (!wellFormed) return { status: "malformed", detail: "Acceptance must be exactly {acceptedBy, acceptedAt (ISO UTC), evidenceRef, evidenceHash (SHA-256)}.", recordHash, boundEvidenceHash: null };
  const bound = r.evidenceHash as string;
  if (bound !== evidenceHash) return { status: "evidence_hash_mismatch", detail: "Acceptance is bound to evidence " + bound.slice(0, 16) + ", not this report's evidence " + evidenceHash.slice(0, 16) + ".", recordHash, boundEvidenceHash: bound };
  if (synthetic) return { status: "not_applicable_synthetic", detail: "Synthetic fixtures are never accepted as evidence.", recordHash, boundEvidenceHash: bound };
  if (state !== "evidence_complete_pending_acceptance") return { status: "evidence_not_complete", detail: "Evidence is " + state + "; an acceptance cannot lift it.", recordHash, boundEvidenceHash: bound };
  return { status: "unverifiable_no_trusted_verifier", detail: "Bound to this evidence, but no trusted verification mechanism exists to attribute it; qualification stays pending_acceptance.", recordHash, boundEvidenceHash: bound };
}

const kindOf = (m: unknown): string | undefined => (m as { datasetKind?: string } | null)?.datasetKind;
const seriesOf = (m: unknown): DatasetManifest["series"] | null => (m as { series?: DatasetManifest["series"] } | null)?.series ?? null;
const classOf = (m: unknown): unknown => (m as { evidenceClass?: unknown } | null)?.evidenceClass;

export function buildVie008Report(inputs: Vie008Inputs, ctx: Vie008Context): Vie008Report {
  const t = ctx.thresholds;
  // Malformed thresholds fail closed before anything is evaluated.
  const thresholdProblems = validateThresholds(t);
  if (thresholdProblems.length > 0 && (t === null || typeof t !== "object" || thresholdProblems.some(p => p.startsWith("thresholds section") || p.startsWith("thresholds are not")))) {
    throw new Vie008InputError("Acceptance thresholds are malformed: " + thresholdProblems.join("; "));
  }
  const protocol = ctx.protocol ?? s05ProtocolV1();
  const vie001Policy = ctx.vie001Policy ?? proposedBaselinePolicy();
  const vie006Policy = proposedAnomalyPolicy();
  const runChecks: Check[] = [];
  runChecks.push({ id: "thresholds.valid", outcome: thresholdProblems.length === 0 ? "pass" : "fail", detail: thresholdProblems.length === 0 ? "Thresholds pass validation." : thresholdProblems.join("; ") });
  runChecks.push({ id: "thresholds.approved", outcome: t.status === "approved" && t.approval !== null ? "pass" : "blocked", detail: "Acceptance thresholds " + t.version + " are " + t.status + "; results cannot be accepted against proposed thresholds.", observed: t.status, threshold: "approved" });

  // Registers are external input: malformed registers fail closed and are not used.
  const rightsProblems = validateRightsRegister(ctx.rightsRegister), costProblems = validateCostRegister(ctx.costRegister);
  runChecks.push({ id: "registers.rights_valid", outcome: ctx.rightsRegister === null || ctx.rightsRegister === undefined ? "missing" : rightsProblems.length === 0 ? "pass" : "fail", detail: rightsProblems.length === 0 ? "Rights register is structurally valid." : rightsProblems.slice(0, 5).join("; ") });
  runChecks.push({ id: "registers.costs_valid", outcome: ctx.costRegister === null || ctx.costRegister === undefined ? "missing" : costProblems.length === 0 ? "pass" : "fail", detail: costProblems.length === 0 ? "Cost register is structurally valid." : costProblems.slice(0, 5).join("; ") });
  const rights = asRights(ctx.rightsRegister), costRegister = asCosts(ctx.costRegister);

  // Inputs: price (S05), volume (VIE-001), trade aggregates (VIE-006). Each has a fixed role and kind.
  const supplied = [["price", inputs.price], ["volume", inputs.volume], ["trades", inputs.trades]] as const;
  const expectedKind = { price: "candles", volume: "candles", trades: "trade_aggregates_1m" } as const;
  for (const [role, d] of supplied) {
    if (d === null) continue;
    const k = kindOf(d.manifest);
    runChecks.push({ id: "inputs." + role + ".kind", outcome: k === expectedKind[role] ? "pass" : "fail", detail: "The " + role + " input must be a " + expectedKind[role] + " dataset.", observed: k ?? null, threshold: expectedKind[role] });
  }
  // One evidence class per run: datasets are never mixed or relabelled.
  const classes = [...new Set(supplied.filter(([, d]) => d !== null).map(([, d]) => String(classOf(d!.manifest))))];
  const evidenceClass: EvidenceClass | "mixed" = classes.length === 1 && ["synthetic", "historical", "out_of_sample", "live"].includes(classes[0]!) ? classes[0] as EvidenceClass : "mixed";
  runChecks.push({ id: "evidence.single_class", outcome: classes.length === 1 ? "pass" : "fail", detail: "Every dataset in a run has the same evidence class (" + classes.join(", ") + ").", observed: classes.join(",") });
  runChecks.push({ id: "evidence.class_accepted", outcome: evidenceClass === "historical" ? "pass" : evidenceClass === "synthetic" ? "not_applicable" : "fail",
    detail: evidenceClass === "synthetic" ? "Synthetic fixtures exercise the pipeline and are never evidence." : evidenceClass === "historical" ? "Historical datasets (the OOS window is reported separately as out_of_sample)." : "Evidence class " + evidenceClass + " cannot be a Stage 9 input." });
  const synthetic = evidenceClass === "synthetic";
  const cls: EvidenceClass = evidenceClass === "mixed" ? "live" : evidenceClass;
  // All inputs describe the same instrument (venue, product, symbol): research is never assembled from different markets.
  const instruments = [...new Set(supplied.filter(([, d]) => d !== null).map(([, d]) => { const s = seriesOf(d!.manifest); return s === null ? "invalid" : s.venue + ":" + s.productType + ":" + s.symbol; }))];
  runChecks.push({ id: "inputs.same_instrument", outcome: instruments.length === 1 && instruments[0] !== "invalid" ? "pass" : "fail", detail: "Price, volume and trade inputs describe one instrument (" + instruments.join(", ") + ").", observed: instruments.join(",") });

  // Datasets (runtime-validated inside qualifyDataset).
  const price = qualifyDataset(inputs.price.manifest, inputs.price.rows, t, rights);
  const volume = inputs.volume === null ? null : qualifyDataset(inputs.volume.manifest, inputs.volume.rows, t, rights);
  const trades = inputs.trades === null ? null : qualifyDataset(inputs.trades.manifest, inputs.trades.rows, t, rights);
  const datasets = [price, volume, trades].filter((d): d is DatasetQualification => d !== null);

  // Costs (venue and product of the price series).
  const ps = price.datasetKind === "invalid" ? null : seriesOf(inputs.price.manifest);
  const costs = ps === null
    ? { venue: "binance" as const, productType: "spot" as const, checks: [{ id: "costs.input", outcome: "missing" as const, detail: "Price input is invalid; costs not assessed." }], scenarioRoundTripBps: {}, treatment: { fees: "-", funding: "-", slippage: "-", margin: "-", liquidation: "-" } }
    : assessCosts(costRegister, ps.venue, ps.productType, protocol, t, synthetic);

  // Research dimensions.
  const protocolFile = (() => { try { return protocolHash(JSON.parse(readFileSync(path.join(ctx.root, "config/s05-real-data-protocol.v1.json"), "utf8")) as S05Protocol); } catch { return null; } })();
  const priceRows = Array.isArray(inputs.price.rows) ? inputs.price.rows as Candle[] : [];
  const missing = (id: DimensionResult["id"], ec: EvidenceClass, detail: string): DimensionResult => ({ id, evidenceClass: ec, state: "evidence_missing", checks: [{ id: id + ".input", outcome: "missing", detail }], outputs: {} });
  const noRows = "No rows: no rights-cleared history has been collected (collection requires owner authorization).";
  const s05 = priceRows.length === 0 || price.datasetKind !== "candles"
    ? null
    : validateS05({ protocol, protocolFileHash: protocolFile, thresholds: t, dataset: price, evidenceClass: cls, sourceKind: (inputs.price.manifest as DatasetManifest).source.kind, candles: priceRows,
      priorOosEvaluations: ctx.priorOosEvaluations ?? [] });
  const volumeRows = volume !== null && volume.datasetKind === "candles" && Array.isArray(inputs.volume?.rows) ? inputs.volume!.rows as Candle[] : [];
  const dimensions: DimensionResult[] = [
    s05?.s05 ?? missing("s05_protocol_and_validation", cls, price.datasetKind === "invalid" ? "Price manifest invalid." : noRows),
    s05?.oos ?? missing("s05_final_oos", synthetic ? "synthetic" : "out_of_sample", price.datasetKind === "invalid" ? "Price manifest invalid." : noRows),
    s05?.robustness ?? missing("robustness_and_overfitting", cls, price.datasetKind === "invalid" ? "Price manifest invalid." : noRows),
    validateVie001({ thresholds: t, dataset: volume, candles: volumeRows, evidenceClass: cls, policy: vie001Policy }),
    validateVie006({ thresholds: t, evidenceClass: cls, dataset: trades, manifest: inputs.trades?.manifest ?? null, rows: inputs.trades?.rows ?? null, policy: vie006Policy })
  ];
  for (const d of dimensions) {
    if (d.evidenceClass !== cls && !(d.id === "s05_final_oos" && d.evidenceClass === "out_of_sample" && cls === "historical")) {
      runChecks.push({ id: "evidence.dimension_class." + d.id, outcome: "fail", detail: "Dimension evidence class " + d.evidenceClass + " differs from the run class " + cls + "." });
    }
  }

  const evidenceByClass: Record<EvidenceClass, string[]> = { synthetic: [], historical: [], out_of_sample: [], live: [] };
  for (const d of dimensions) evidenceByClass[d.evidenceClass].push(d.id);
  for (const ds of datasets) evidenceByClass[ds.evidenceClass].push("dataset:" + ds.datasetId);

  const costState = stateOfChecks(costs.checks, synthetic);
  const runState = stateOfChecks(runChecks, synthetic);
  // Worst state wins; `qualified` is never computed here (see assessAcceptance).
  const state = worstState([runState, costState, ...datasets.map(d => d.state), ...dimensions.map(d => d.state)]);
  const stateReason = state === "evidence_complete_pending_acceptance"
    ? "Evidence complete; pending an attributable owner acceptance bound to evidenceHash and verified by a trusted mechanism (none exists in this build)."
    : state === "fixture_only" ? "Synthetic fixtures only: the pipeline ran end to end, which demonstrates software behaviour, not market validity."
      : "The worst dimension state is " + state + "; see blockers.";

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
      thresholds: hashObject(t), costRegister: costRegister === null ? null : hashObject(costRegister), rightsRegister: rights === null ? null : hashObject(rights)
    },
    code: codeHash(ctx.root)
  };
  const evidence = {
    schema: VIE008_REPORT_SCHEMA, engineVersion: VIE008_ENGINE_VERSION,
    label: "SPATIUM VIE-008 historical data qualification and research validation — an evidence assessment, not a performance claim; research results are never guaranteed performance",
    inputLabel: inputs.label, at: ctx.at, evidenceClass, state, stateReason, qualified: false, finalOosExecutionEnabled: FINAL_OOS_EXECUTION_ENABLED,
    hashes: { ...hashes, inputs: hashObject({ hashes, at: ctx.at, priorOos: ctx.priorOosEvaluations ?? [] }) },
    thresholds: { id: t.thresholdsId, version: t.version, status: t.status, problems: thresholdProblems },
    run: { checks: runChecks }, datasets, costs, dimensions, evidenceByClass, blockers,
    boundaries: ["offline: no network, no exchange or provider contact, no data collection", "no database writes", "no Telegram, publication, payments or deployment",
      "final OOS execution disabled pending owner authorization", "fixtures are labelled fixture_not_evidence",
      "real-data qualification requires rights approval, approved thresholds, policies and costs, and a verified owner acceptance bound to evidenceHash (no verifier exists)"]
  };
  const evidenceHash = hashObject(evidence);
  const acceptance = assessAcceptance(ctx.acceptance, evidenceHash, state, synthetic);
  // TRUSTED_ACCEPTANCE_VERIFIER is null: `qualified` is unreachable regardless of the acceptance supplied.
  const body = { ...evidence, evidenceHash, acceptance };
  return { ...body, reportHash: hashObject(body) };
}

export function renderVie008Text(r: Vie008Report): string {
  const lines = [
    "SPATIUM VIE-008 qualification — " + r.state.toUpperCase() + (r.qualified ? "" : " (not qualified)"),
    "input: " + r.inputLabel, "evidence class: " + r.evidenceClass, "reason: " + r.stateReason,
    "datasets: " + r.datasets.map(d => d.datasetId + "[" + d.datasetKind + "]=" + d.state).join(", "),
    "dimensions: " + r.dimensions.map(d => d.id + "[" + d.evidenceClass + "]=" + d.state).join(", "),
    "thresholds: " + r.thresholds.version + " (" + r.thresholds.status + ")   final OOS execution: disabled",
    "acceptance: " + r.acceptance.status + " — " + r.acceptance.detail,
    "evidence: " + r.evidenceHash + "  code: " + r.hashes.code.basis + " " + (r.hashes.code.hash ?? "unavailable").slice(0, 16) + "  report: " + r.reportHash.slice(0, 16),
    "blockers (" + r.blockers.length + "):", ...r.blockers.slice(0, 30).map(b => "  - [" + b.outcome + "] " + b.scope + " " + b.check + ": " + b.detail),
    ...(r.blockers.length > 30 ? ["  … " + (r.blockers.length - 30) + " more in the JSON report"] : [])
  ];
  return lines.join("\n") + "\n";
}
