import { readFileSync } from "node:fs";
import path from "node:path";
import { decCmp, type CandleSeriesKey, type ProductType } from "@vie-mavi/domain";

/**
 * VIE-008 (Stage 9) historical data qualification and research validation:
 * shared vocabulary. Evidence classes are never mixed. A qualification state is
 * a statement about evidence, never about expected performance.
 */
export const VIE008_REPORT_SCHEMA = "spatium-vie008-qualification-report-v1" as const;
export const VIE008_THRESHOLDS_SCHEMA = "spatium-vie008-thresholds-v1" as const;
export const VIE008_ENGINE_VERSION = "vie008-qualification-engine-v1" as const;

/** synthetic = generated fixtures; historical = rights-cleared exchange history; out_of_sample = the one-shot final OOS window; live = forward/production (never Stage 9 evidence). */
export type EvidenceClass = "synthetic" | "historical" | "out_of_sample" | "live";
export const EVIDENCE_CLASSES: readonly EvidenceClass[] = ["synthetic", "historical", "out_of_sample", "live"];

/**
 * Ordered from worst to best. `evidence_complete_pending_acceptance` is the best a run can reach:
 * `qualified` additionally needs an attributable owner acceptance record, which no Stage 9 run creates.
 */
export type QualificationState = "rejected" | "blocked" | "evidence_missing" | "fixture_only" | "evidence_complete_pending_acceptance" | "qualified";
export const QUALIFICATION_STATES: readonly QualificationState[] = ["rejected", "blocked", "evidence_missing", "fixture_only", "evidence_complete_pending_acceptance", "qualified"];

export type CheckOutcome = "pass" | "fail" | "blocked" | "missing" | "not_applicable";

export interface Check {
  readonly id: string;
  readonly outcome: CheckOutcome;
  readonly detail: string;
  /** Observed value and threshold, as exact strings where numeric. */
  readonly observed?: string | number | boolean | null;
  readonly threshold?: string | number | boolean | null;
}

export type SourceKind = "exchange_archive" | "exchange_rest" | "local_import" | "synthetic_fixture";
export const SOURCE_KINDS: readonly SourceKind[] = ["exchange_archive", "exchange_rest", "local_import", "synthetic_fixture"];

/**
 * candles: OHLCV candles (S05 price input, VIE-001 volume input);
 * trade_aggregates_1m: trade-derived one-minute aggregates (VIE-006 input).
 */
export type DatasetKind = "candles" | "trade_aggregates_1m";
export const DATASET_KINDS: readonly DatasetKind[] = ["candles", "trade_aggregates_1m"];
/** Rights-register dataset that licenses each dataset kind. */
export const RIGHTS_DATASET: Readonly<Record<DatasetKind, string>> = { candles: "klines", trade_aggregates_1m: "trades" };
export const DATASET_SCHEMA = "spatium-vie008-dataset-v2" as const;

export interface DatasetManifest {
  readonly schema: typeof DATASET_SCHEMA;
  readonly datasetId: string;
  readonly datasetKind: DatasetKind;
  readonly evidenceClass: EvidenceClass;
  /** Trade aggregates use timeframe "1m". */
  readonly series: CandleSeriesKey;
  readonly source: {
    readonly kind: SourceKind;
    readonly provider: string;
    readonly endpointOrArchive: string;
    /** sourceId in config/market-data-rights-register.v2.json, or null for fixtures. */
    readonly rightsSourceId: string | null;
    readonly rightsState: string;
    /** Attributable rights approval (who, when, document); null = not approved. */
    readonly rightsApproval: { readonly approvedBy: string; readonly approvedAt: string; readonly evidenceRef: string } | null;
  };
  readonly instrument: {
    readonly canonical: string;
    readonly mappingStatus: "approved" | "proposed" | "unverified";
    readonly mappingEvidence: string | null;
    readonly baseAsset: string;
    readonly quoteAsset: string;
    /** Linear perpetuals: exact contract size in base units; null for spot. */
    readonly contractSize: string | null;
    readonly settlementAsset: string | null;
    /** Trade aggregates: the ingestion mapping and version every row must carry; null for candles. */
    readonly mappingId: string | null;
    readonly mappingVersion: string | null;
  };
  readonly window: { readonly from: string; readonly to: string };
  readonly files: readonly { readonly path: string; readonly sha256: string }[];
  readonly declaredRowCount: number;
  /** Content hash the delivery must reproduce: candleSnapshot for candles, hashObject(rows) for trade aggregates. */
  readonly declaredContentHash: string;
  readonly fetchEvidence: { readonly invalidRows: number; readonly conflicts: number } | null;
}

export interface Thresholds {
  readonly schema: typeof VIE008_THRESHOLDS_SCHEMA;
  readonly thresholdsId: string;
  readonly version: string;
  readonly status: "proposed" | "approved";
  readonly approval: { readonly approvedBy: string; readonly approvedAt: string; readonly evidenceRef: string } | null;
  readonly evidenceClasses: { readonly accepted: readonly EvidenceClass[]; readonly neverQualifying: readonly EvidenceClass[] };
  readonly dataset: {
    readonly allowedProductTypes: readonly ProductType[];
    readonly allowedSourceKinds: readonly SourceKind[];
    readonly minCoveragePercent: string;
    readonly maxMissingCandles: number;
    readonly maxSingleGapCandles: number;
    readonly maxZeroVolumeShare: string;
    readonly maxProviderConflicts: number;
    readonly maxInvalidCandles: number;
    readonly requireDeclaredRowCountMatch: boolean;
    readonly requireContentHashMatch: boolean;
    readonly requireApprovedRights: boolean;
    readonly requireApprovedInstrumentMapping: boolean;
    readonly requirePerpetualContractSize: boolean;
  };
  readonly protocol: { readonly protocolId: string; readonly protocolHash: string; readonly requireFrozen: boolean; readonly oneShotFinalOos: boolean; readonly reproducibilityRuns: number };
  readonly validation: {
    readonly primaryCostScenario: string;
    readonly stressCostScenario: string;
    readonly minOosClosedTrades: number;
    readonly requirePositivePrimaryNetExpectancy: boolean;
    readonly requireNonNegativeStressNetExpectancy: boolean;
    readonly maxProbabilityOfBacktestOverfitting: string;
    readonly minDeflatedSharpeProbability: string;
    readonly maxTopTradeProfitShare: string;
    readonly minShuffledPercentile: string;
    readonly volatilityRegimes: number;
    readonly minPositiveRegimes: number;
    readonly maxSingleYearProfitShare: string;
  };
  readonly vie001: { readonly requireApprovedPolicy: boolean; readonly maxInsufficientSampleShare: string; readonly evaluationPoints: number };
  readonly vie006: { readonly requireApprovedPolicy: boolean; readonly requireDeterministicReplay: boolean; readonly requireTradeDerivedRealData: boolean };
  readonly tradeAggregates: { readonly minCompleteMinutePercent: string; readonly maxMissingMinutes: number; readonly maxSingleGapMinutes: number; readonly minHistoryDays: number };
  readonly costs: { readonly requiredItems: Readonly<Record<ProductType, readonly string[]>>; readonly requiredStatus: string };
}

export const THRESHOLDS_PATH = "config/vie008-qualification-thresholds.proposed.v1.json";

const DECIMAL = /^(0|[1-9]\d*)(\.\d+)?$/u;
const isDec = (v: unknown): v is string => typeof v === "string" && DECIMAL.test(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const fraction = (v: unknown): boolean => isDec(v) && decCmp(v, "1") <= 0;

/** Structural and fail-closed checks; never treats proposed thresholds as approved. */
export function validateThresholds(t: Thresholds): string[] {
  const p: string[] = [];
  const need = (ok: boolean, m: string): void => { if (!ok) p.push(m); };
  if (t === null || typeof t !== "object" || Array.isArray(t)) return ["thresholds are not an object"];
  for (const k of ["evidenceClasses", "dataset", "protocol", "validation", "vie001", "vie006", "tradeAggregates", "costs"] as const) {
    if (t[k] === null || typeof t[k] !== "object") return ["thresholds section " + k + " is missing or not an object"];
  }
  need(t.schema === VIE008_THRESHOLDS_SCHEMA, "unknown thresholds schema");
  need(t.status === "proposed" || t.status === "approved", "status must be proposed or approved");
  need(t.status !== "approved" || (t.approval !== null && typeof t.approval === "object"), "approved thresholds need an attributable approval record");
  need(t.status === "approved" || t.approval === null, "proposed thresholds must not carry an approval record");
  const ec = t.evidenceClasses;
  need(ec?.accepted?.every(c => c === "historical" || c === "out_of_sample") === true && ec.accepted.length > 0, "only historical and out_of_sample evidence can qualify");
  need(ec?.neverQualifying?.includes("synthetic") === true && ec.neverQualifying.includes("live"), "synthetic and live evidence must never qualify");
  const d = t.dataset;
  need(d?.allowedProductTypes?.every(x => x === "spot" || x === "linear_perpetual") === true, "only spot and linear_perpetual are in scope");
  need(d?.allowedSourceKinds?.includes("synthetic_fixture") === false, "synthetic fixtures can never be an allowed source for qualification");
  need(isDec(d?.minCoveragePercent) && decCmp(d.minCoveragePercent, "100") <= 0 && decCmp(d.minCoveragePercent, "99") >= 0, "minCoveragePercent must be 99..100");
  need(isCount(d?.maxMissingCandles) && isCount(d.maxSingleGapCandles) && isCount(d.maxProviderConflicts) && isCount(d.maxInvalidCandles), "dataset limits must be non-negative integers");
  need(fraction(d?.maxZeroVolumeShare), "maxZeroVolumeShare must be a fraction");
  need(d?.requireApprovedRights === true && d.requireApprovedInstrumentMapping === true && d.requireContentHashMatch === true && d.requireDeclaredRowCountMatch === true && d.requirePerpetualContractSize === true,
    "rights, mapping, content-hash, row-count and contract-size requirements cannot be relaxed");
  need(/^[0-9a-f]{64}$/u.test(t.protocol?.protocolHash ?? ""), "a pinned protocol hash is required");
  need(t.protocol?.requireFrozen === true && t.protocol.oneShotFinalOos === true, "the protocol must be frozen and the final OOS one-shot");
  need(isCount(t.protocol?.reproducibilityRuns) && t.protocol.reproducibilityRuns >= 2, "at least two reproducibility runs are required");
  const v = t.validation;
  need(isCount(v?.minOosClosedTrades) && v.minOosClosedTrades >= 30, "minOosClosedTrades must be >= 30");
  need(fraction(v?.maxProbabilityOfBacktestOverfitting) && fraction(v.minDeflatedSharpeProbability) && fraction(v.maxTopTradeProfitShare) && fraction(v.minShuffledPercentile) && fraction(v.maxSingleYearProfitShare),
    "validation probabilities and shares must be fractions");
  need(isCount(v?.volatilityRegimes) && v.volatilityRegimes >= 2 && isCount(v.minPositiveRegimes) && v.minPositiveRegimes <= v.volatilityRegimes, "regime counts are inconsistent");
  need(typeof v?.primaryCostScenario === "string" && typeof v.stressCostScenario === "string", "cost scenarios are required");
  need(t.vie001?.requireApprovedPolicy === true && t.vie006?.requireApprovedPolicy === true, "VIE-001 and VIE-006 policies must be approved to qualify");
  need(fraction(t.vie001?.maxInsufficientSampleShare) && isCount(t.vie001.evaluationPoints) && t.vie001.evaluationPoints > 0, "VIE-001 thresholds are invalid");
  need(t.vie006?.requireApprovedPolicy === true && t.vie006.requireDeterministicReplay === true && t.vie006.requireTradeDerivedRealData === true, "VIE-006 requirements cannot be relaxed");
  const ta = t.tradeAggregates;
  need(isDec(ta?.minCompleteMinutePercent) && decCmp(ta.minCompleteMinutePercent, "100") <= 0 && decCmp(ta.minCompleteMinutePercent, "95") >= 0, "minCompleteMinutePercent must be 95..100");
  need(isCount(ta?.maxMissingMinutes) && isCount(ta.maxSingleGapMinutes) && ta.maxSingleGapMinutes <= ta.maxMissingMinutes, "trade-aggregate gap limits are inconsistent");
  need(isCount(ta?.minHistoryDays) && ta.minHistoryDays >= 8, "VIE-006 needs at least 8 days (7-day baseline + evaluation day)");
  need(t.costs?.requiredStatus === "approved", "cost items must be approved to qualify");
  for (const pt of ["spot", "linear_perpetual"] as const) need(Array.isArray(t.costs?.requiredItems?.[pt]) && t.costs.requiredItems[pt].length > 0, "required cost items for " + pt + " are missing");
  for (const item of ["funding_history", "margin_tiers", "maintenance_margin_rules_and_liquidation_semantics"]) {
    need(t.costs?.requiredItems?.linear_perpetual?.includes(item) === true, "perpetual qualification requires " + item);
  }
  return p;
}

export function loadThresholds(root: string): Thresholds {
  return JSON.parse(readFileSync(path.join(root, THRESHOLDS_PATH), "utf8")) as Thresholds;
}

/** Worst state wins; an empty list means nothing was evaluated (evidence missing). */
export function worstState(states: readonly QualificationState[]): QualificationState {
  if (states.length === 0) return "evidence_missing";
  return states.reduce((a, b) => (QUALIFICATION_STATES.indexOf(a) <= QUALIFICATION_STATES.indexOf(b) ? a : b));
}

/** State of one dimension from its checks: fail => rejected; blocked => blocked; missing => evidence_missing. */
export function stateOfChecks(checks: readonly Check[], synthetic: boolean): QualificationState {
  if (checks.some(c => c.outcome === "fail")) return "rejected";
  if (checks.some(c => c.outcome === "blocked")) return "blocked";
  if (checks.some(c => c.outcome === "missing")) return "evidence_missing";
  return synthetic ? "fixture_only" : "evidence_complete_pending_acceptance";
}
