import { decCmp } from "@vie-mavi/domain";
import { hashObject } from "@vie-mavi/research";
import { validateExecutionProfile, type ExecutionProfile } from "./execution.js";

/**
 * Benchmark-portfolio policy contract (immutable, versioned). It holds every
 * value the constrained shadow portfolio needs. Owner-only values (starting
 * capital, currency, sizing, concurrency, exposure limits, compounding, the
 * execution/cost profile) are nullable: a policy with any of them missing is
 * NOT runnable for official reporting and the portfolio reports
 * "not_configured". Nothing here supplies a default for those values.
 *
 * Purposes:
 * - "official": the canonical bot benchmark. Runnable only with status
 *   "approved", recorded owner approval and every value present.
 * - "test_only": automated-test fixtures. Status must be "test_fixture"; it
 *   can never be approved, published or used for official reports.
 */
export const BENCHMARK_POLICY_SCHEMA_VERSION = "vie-benchmark-policy-v1";
export const PORTFOLIO_ENGINE_VERSION = "vie-portfolio-engine-v1";
export const REPORTING_MODEL_VERSION = "vie-reports-v1";
/**
 * Admission ordering vie-admission-order-v1: events are processed by time;
 * at the same timestamp funding accrues first, then exits (which release
 * capacity), then not-filled records, then admissions ordered by
 * (signal issue time, signal id). Database row order, object iteration order
 * and worker scheduling never influence admission.
 */
export const ADMISSION_ORDERING_VERSION = "vie-admission-order-v1";

export type PolicyStatus = "draft" | "awaiting_owner_approval" | "approved" | "retired" | "test_fixture";
export type PolicyPurpose = "official" | "test_only";

export type SizingMethod =
  /** Cash risk per position = capital basis × riskFraction, over (entry fill − initial stop). */
  | { readonly method: "fixed_fractional_risk"; readonly riskFraction: string }
  /** Position notional = capital basis × notionalFraction. */
  | { readonly method: "fixed_notional_fraction"; readonly notionalFraction: string };

export interface ExposureLimit {
  readonly scope: "venue" | "product_type" | "symbol";
  readonly key: string;
  /** Maximum notional of open positions in this scope, as a fraction of the capital basis. */
  readonly maxFraction: string;
}

export interface BenchmarkPolicy {
  readonly schemaVersion: typeof BENCHMARK_POLICY_SCHEMA_VERSION;
  readonly policyId: string;
  readonly version: string;
  readonly status: PolicyStatus;
  readonly purpose: PolicyPurpose;
  readonly description: string;
  /** Denomination of virtual capital, e.g. the quote asset. Owner decision. */
  readonly currency: string | null;
  /** Starting virtual capital. Owner decision. */
  readonly startingCapital: string | null;
  readonly sizing: SizingMethod | null;
  /** Position quantity is rounded DOWN to this many decimals. */
  readonly quantityScale: number | null;
  readonly maxConcurrentPositions: number | null;
  /** Σ open notional ≤ fraction × capital basis. */
  readonly maxGrossExposureFraction: string | null;
  /** |Σ long − Σ short| ≤ fraction × capital basis (long-only today: equals gross). */
  readonly maxNetExposureFraction: string | null;
  /** Cash at risk to the initial stop per position ≤ fraction × capital basis. */
  readonly maxRiskFractionPerPosition: string | null;
  readonly exposureLimits: readonly ExposureLimit[];
  /** compounding: capital basis = starting capital + realized net; non_compounding: starting capital. */
  readonly compounding: "compounding" | "non_compounding" | null;
  readonly admissionOrdering: typeof ADMISSION_ORDERING_VERSION;
  readonly products: { readonly spot: boolean; readonly linearPerpetual: boolean };
  /**
   * Linear-perpetual leverage: "10" is the specified default; lower integers
   * may be declared. 25x is disabled: no approved calibrated high-probability
   * policy exists, so it can never be configured in this build.
   */
  readonly leverage: { readonly linearPerpetual: string; readonly highProbability25x: "disabled" };
  /** Perpetuals need authoritative venue margin tiers; otherwise they are ineligible. */
  readonly liquidation: "require_venue_tiers";
  /** Perpetuals need available funding history; unknown funding is never zero. */
  readonly funding: "require_available";
  readonly execution: ExecutionProfile | null;
  readonly effectiveFromMs: number | null;
  readonly calculationVersion: typeof PORTFOLIO_ENGINE_VERSION;
  readonly reportingModelVersion: typeof REPORTING_MODEL_VERSION;
  readonly approval: { readonly approvedBy: string; readonly approvedAtMs: number } | null;
}

export class BenchmarkPolicyError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BenchmarkPolicyError";
  }
}

function fraction(value: string | null, field: string, allowAboveOne = false): void {
  if (value === null) return;
  if (!/^\d+(\.\d+)?$/.test(value)) throw new BenchmarkPolicyError(field + " must be a non-negative decimal string.");
  if (decCmp(value, "0") <= 0) throw new BenchmarkPolicyError(field + " must be positive.");
  if (!allowAboveOne && decCmp(value, "1") > 0) throw new BenchmarkPolicyError(field + " must not exceed 1.");
}

/** Structural validation. Throws on malformed or forbidden configuration (e.g. 25x). */
export function validateBenchmarkPolicy(policy: BenchmarkPolicy): BenchmarkPolicy {
  if (policy.schemaVersion !== BENCHMARK_POLICY_SCHEMA_VERSION) throw new BenchmarkPolicyError("Unknown benchmark policy schema.");
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(policy.policyId)) throw new BenchmarkPolicyError("policyId must be a lowercase slug.");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(policy.version)) throw new BenchmarkPolicyError("version must be a slug.");
  if (policy.purpose === "test_only" && policy.status !== "test_fixture") {
    throw new BenchmarkPolicyError("A test-only policy must have status test_fixture; it can never be approved or production-active.");
  }
  if (policy.purpose === "official" && policy.status === "test_fixture") throw new BenchmarkPolicyError("test_fixture status is reserved for test-only policies.");
  if (policy.status === "approved" && (policy.approval === null || policy.approval.approvedBy.trim() === "")) {
    throw new BenchmarkPolicyError("An approved policy must record who approved it and when.");
  }
  if (policy.status !== "approved" && policy.approval !== null) throw new BenchmarkPolicyError("Only an approved policy carries an approval record.");
  if (policy.startingCapital !== null && (!/^\d+(\.\d+)?$/.test(policy.startingCapital) || decCmp(policy.startingCapital, "0") <= 0)) {
    throw new BenchmarkPolicyError("startingCapital must be a positive decimal string.");
  }
  if (policy.currency !== null && !/^[A-Z0-9]{2,10}$/.test(policy.currency)) throw new BenchmarkPolicyError("currency must be an asset code.");
  if (policy.sizing !== null) {
    if (policy.sizing.method === "fixed_fractional_risk") fraction(policy.sizing.riskFraction, "sizing.riskFraction");
    else if (policy.sizing.method === "fixed_notional_fraction") fraction(policy.sizing.notionalFraction, "sizing.notionalFraction", true);
    else throw new BenchmarkPolicyError("Unknown sizing method.");
  }
  if (policy.quantityScale !== null && (!Number.isInteger(policy.quantityScale) || policy.quantityScale < 0 || policy.quantityScale > 18)) {
    throw new BenchmarkPolicyError("quantityScale must be an integer in [0, 18].");
  }
  if (policy.maxConcurrentPositions !== null && (!Number.isInteger(policy.maxConcurrentPositions) || policy.maxConcurrentPositions < 1)) {
    throw new BenchmarkPolicyError("maxConcurrentPositions must be a positive integer.");
  }
  fraction(policy.maxGrossExposureFraction, "maxGrossExposureFraction", true);
  fraction(policy.maxNetExposureFraction, "maxNetExposureFraction", true);
  fraction(policy.maxRiskFractionPerPosition, "maxRiskFractionPerPosition");
  for (const limit of policy.exposureLimits) {
    if (!["venue", "product_type", "symbol"].includes(limit.scope) || limit.key.trim() === "") throw new BenchmarkPolicyError("Invalid exposure limit.");
    fraction(limit.maxFraction, "exposureLimits.maxFraction", true);
  }
  if (policy.admissionOrdering !== ADMISSION_ORDERING_VERSION) throw new BenchmarkPolicyError("Unknown admission ordering.");
  if (policy.calculationVersion !== PORTFOLIO_ENGINE_VERSION || policy.reportingModelVersion !== REPORTING_MODEL_VERSION) {
    throw new BenchmarkPolicyError("Unknown calculation or reporting model version.");
  }
  if (policy.leverage.highProbability25x !== "disabled") {
    throw new BenchmarkPolicyError("25x leverage is disabled: no approved, calibrated high-probability policy exists.");
  }
  if (!/^\d+$/.test(policy.leverage.linearPerpetual)) throw new BenchmarkPolicyError("Perpetual leverage must be an integer string.");
  const lev = Number(policy.leverage.linearPerpetual);
  if (lev === 25) throw new BenchmarkPolicyError("25x leverage is disabled: no approved, calibrated high-probability policy exists.");
  if (lev < 1 || lev > 10) throw new BenchmarkPolicyError("Perpetual leverage must be between 1 and the 10x default.");
  if (policy.liquidation !== "require_venue_tiers" || policy.funding !== "require_available") {
    throw new BenchmarkPolicyError("Liquidation and funding requirements cannot be relaxed.");
  }
  if (policy.execution !== null) validateExecutionProfile(policy.execution);
  return policy;
}

/** Owner values that are still missing (null) on the policy. */
export function missingPolicyValues(policy: BenchmarkPolicy): readonly string[] {
  const missing: string[] = [];
  if (policy.currency === null) missing.push("currency");
  if (policy.startingCapital === null) missing.push("startingCapital");
  if (policy.sizing === null) missing.push("sizing");
  if (policy.quantityScale === null) missing.push("quantityScale");
  if (policy.maxConcurrentPositions === null) missing.push("maxConcurrentPositions");
  if (policy.maxGrossExposureFraction === null) missing.push("maxGrossExposureFraction");
  if (policy.maxNetExposureFraction === null) missing.push("maxNetExposureFraction");
  if (policy.maxRiskFractionPerPosition === null) missing.push("maxRiskFractionPerPosition");
  if (policy.compounding === null) missing.push("compounding");
  if (policy.execution === null) missing.push("execution");
  if (policy.effectiveFromMs === null) missing.push("effectiveFromMs");
  return missing;
}

export type RunMode = "official" | "test";

export type PolicyReadiness =
  | { readonly runnable: true; readonly mode: RunMode }
  | { readonly runnable: false; readonly status: "not_configured" | "not_approved" | "test_policy_refused" | "official_policy_refused_in_test_mode"; readonly missing: readonly string[] };

/**
 * Whether a policy can produce monetary portfolio results in the given mode.
 * Official mode: purpose official, status approved, no missing values.
 * Test mode: purpose test_only only (never an official policy).
 */
export function policyReadiness(policy: BenchmarkPolicy, mode: RunMode): PolicyReadiness {
  validateBenchmarkPolicy(policy);
  const missing = missingPolicyValues(policy);
  if (mode === "official") {
    if (policy.purpose === "test_only") return { runnable: false, status: "test_policy_refused", missing };
    if (missing.length > 0) return { runnable: false, status: "not_configured", missing };
    if (policy.status !== "approved") return { runnable: false, status: "not_approved", missing };
    return { runnable: true, mode };
  }
  if (policy.purpose !== "test_only") return { runnable: false, status: "official_policy_refused_in_test_mode", missing };
  if (missing.length > 0) return { runnable: false, status: "not_configured", missing };
  return { runnable: true, mode };
}

export function policyHash(policy: BenchmarkPolicy): string {
  return hashObject(policy);
}

/**
 * The canonical VIE benchmark profile, as far as it is decided. Every owner
 * value is deliberately null; the profile awaits owner approval and produces
 * "not_configured" until those values are supplied and approved.
 */
export const CANONICAL_BENCHMARK_POLICY_DRAFT: BenchmarkPolicy = {
  schemaVersion: BENCHMARK_POLICY_SCHEMA_VERSION,
  policyId: "vie-benchmark",
  version: "draft-1",
  status: "awaiting_owner_approval",
  purpose: "official",
  description: "Canonical VIE constrained benchmark portfolio. Owner values pending (VIE-004 open decisions).",
  currency: null,
  startingCapital: null,
  sizing: null,
  quantityScale: null,
  maxConcurrentPositions: null,
  maxGrossExposureFraction: null,
  maxNetExposureFraction: null,
  maxRiskFractionPerPosition: null,
  exposureLimits: [],
  compounding: null,
  admissionOrdering: ADMISSION_ORDERING_VERSION,
  products: { spot: true, linearPerpetual: true },
  leverage: { linearPerpetual: "10", highProbability25x: "disabled" },
  liquidation: "require_venue_tiers",
  funding: "require_available",
  execution: null,
  effectiveFromMs: null,
  calculationVersion: PORTFOLIO_ENGINE_VERSION,
  reportingModelVersion: REPORTING_MODEL_VERSION,
  approval: null
};
