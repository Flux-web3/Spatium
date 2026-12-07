import type { SourceRightsSnapshot } from "@vie-mavi/ingestion";
import { hashObject } from "@vie-mavi/research";
import type { ProductContract } from "./contract.js";

/**
 * VIE-007 release-readiness evidence model. Collectors (offline config,
 * read-only database, built-in fixtures) produce a ReadinessEvidence value;
 * the engine evaluates it without any I/O. `null` always means "evidence not
 * available" and fails closed.
 */
export const READINESS_SCHEMA = "spatium-release-readiness-v1" as const;

/** Gate evidence states. Only a gate whose state equals its target is green. */
export type GateState = "fixture_only" | "evidence_missing" | "blocked" | "qualified" | "operationally_verified" | "owner_approved";
/** Implementation states (software only; never implies data or approval readiness). */
export type ImplementationState = "specified" | "implemented" | "tested";
export const STATE_VOCABULARY = ["implemented", "tested", "fixture_only", "evidence_missing", "blocked", "qualified", "operationally_verified", "owner_approved"] as const;

export type BlockerKind = "blocked" | "evidence_missing" | "stale" | "mismatch" | "fixture";

export interface Blocker {
  readonly code: string;
  readonly gate: GateId;
  readonly kind: BlockerKind;
  readonly critical: boolean;
  readonly reason: string;
  readonly scope: string;
  readonly evidenceNeeded: string;
  readonly issues: readonly string[];
}

export type GateId =
  | "data_rights" | "instrument_eligibility" | "feed_qualification" | "research_policy" | "research_validation"
  | "operational_durability" | "product_implementation" | "security_and_entitlements" | "release_authorization";

export type Dimension = "realDataQualification" | "researchPolicy" | "operationalReadiness" | "productReadiness" | "authorization";

export interface EvidenceRef {
  readonly id: string;
  readonly source: "repository_config" | "database" | "environment" | "code" | "fixture" | "filesystem";
  readonly ref: string;
  readonly version: string | null;
  readonly hash: string | null;
  readonly observedAt: string | null;
}

/** An owner decision with attributable evidence. No store exists yet: real collectors always pass null. */
export interface ApprovalRecord {
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly evidenceRef: string;
}

export type Capability = "collection" | "telegram_delivery" | "publication" | "payments" | "deployment";
export const CAPABILITIES: readonly Capability[] = ["collection", "telegram_delivery", "publication", "payments", "deployment"];

export interface ReleaseProfile {
  readonly profileId: string;
  readonly version: string;
  readonly status: "provisional" | "approved";
  readonly venues: readonly string[];
  readonly productTypes: readonly string[];
  readonly symbols: readonly string[];
  readonly activities: readonly ("historical_collection" | "forward_collection" | "trade_stream_validation" | "feed_quality_observation")[];
  readonly freshness: { readonly feedReportMaxAgeHours: number; readonly coverageMaxAgeHours: number; readonly metadataMaxAgeHours: number };
  readonly costItems: Readonly<Record<string, readonly string[]>>;
}

export interface MappingEvidence {
  readonly mappingId: string;
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  readonly lifecycleState: string;
  readonly approvedAtMs: number | null;
  readonly metadataCheckedAtMs: number | null;
}

export interface FeedReportEvidence {
  readonly mapping: string;
  readonly reportDate: string;
  readonly reportHash: string;
  readonly status: "observed" | "not_observed";
  readonly reason: string | null;
  readonly minuteWindows: number;
  readonly invalidWindows: number;
  readonly missingWindows: number;
  readonly gaps: number;
  readonly unrecoverableGaps: number;
}

export interface CoverageEvidence {
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly sourceKind: string;
  readonly integrityStatus: string;
  readonly dataClass: string;
  readonly asOfMs: number;
  readonly reportHash: string;
}

export interface ReadinessEvidence {
  readonly origin: "fixture" | "repository" | "database";
  readonly mode: "offline" | "database";
  readonly profile: ReleaseProfile;
  readonly refs: readonly EvidenceRef[];
  readonly rights: { readonly source: "database" | "register_file"; readonly territory: string | null; readonly snapshots: readonly SourceRightsSnapshot[] } | null;
  readonly instruments: { readonly mappings: readonly MappingEvidence[] | null; readonly allowlistApproval: ApprovalRecord | null };
  readonly feed: { readonly reports: readonly FeedReportEvidence[] | null; readonly nonFixtureAggregates: Readonly<Record<string, number>> | null; readonly thresholdApproval: ApprovalRecord | null };
  readonly researchPolicy: {
    readonly baseline: { readonly version: string; readonly status: string; readonly hasApproval: boolean; readonly hash: string } | null;
    readonly storedBaselines: readonly { readonly version: string; readonly status: string; readonly purpose: string; readonly hasApproval: boolean; readonly hash: string }[] | null;
    readonly featureRegistry: { readonly hash: string; readonly definitions: readonly { readonly featureId: string; readonly version: string; readonly hash: string; readonly parameterStatus: string }[] };
    readonly storedFeatureHashes: readonly string[] | null;
    readonly anomalyPolicy: { readonly version: string; readonly hash: string; readonly status: string };
    readonly storedAnomalyPolicies: readonly { readonly hash: string; readonly status: string }[] | null;
    readonly thresholdApproval: ApprovalRecord | null;
  };
  readonly validation: {
    readonly protocol: { readonly protocolId: string; readonly status: string; readonly hash: string | null; readonly error: string | null; readonly instruments: readonly string[]; readonly timeframe: string; readonly allowedDataClasses: readonly string[] } | null;
    readonly coverage: readonly CoverageEvidence[] | null;
    readonly costRegister: { readonly version: string; readonly hash: string; readonly items: readonly { readonly item: string; readonly venues: readonly string[]; readonly status: string }[] } | null;
    /** One-shot final out-of-sample evaluations (vie.protocol_oos_evaluations). */
    readonly oosEvaluations: readonly { readonly protocolHash: string; readonly venue: string; readonly productType: string; readonly symbol: string; readonly timeframe: string }[] | null;
    /** Owner/independent acceptance of the Stage 9 validation results. */
    readonly resultsAcceptance: ApprovalRecord | null;
  };
  readonly operations: {
    readonly environment: string;
    readonly schema: { readonly status: string; readonly problems: readonly string[] } | null;
    readonly backupConfig: { readonly ready: boolean; readonly reasons: readonly string[]; readonly maxAgeHours: number; readonly retentionDays: number };
    readonly backup: { readonly lastVerifiedBackupAtMs: number | null; readonly failedJobs: number; readonly lastRestoreTestAtMs: number | null; readonly lastRestoreTestResult: string | null } | null;
    readonly retention: readonly { readonly policyId: string; readonly version: string; readonly purpose: string; readonly status: string }[] | null;
    readonly kmsApproval: ApprovalRecord | null;
    readonly rpoRtoApproval: ApprovalRecord | null;
  };
  readonly product: {
    readonly contract: ProductContract | null;
    readonly contractHash: string | null;
    readonly contractProblems: readonly string[];
    /** Existence and hash of every module/test path the contract declares, relative to the repository root. */
    readonly files: Readonly<Record<string, { readonly exists: boolean; readonly sha256: string | null }>>;
    readonly deviceTestEvidence: ApprovalRecord | null;
  };
  readonly security: { readonly securityReview: ApprovalRecord | null; readonly publicationAuth: string | null };
  readonly authorization: {
    readonly capabilities: Readonly<Record<Capability, { readonly enabled: boolean; readonly detail: string }>>;
    readonly authorizations: Readonly<Record<Capability, ApprovalRecord | null>>;
    readonly lifecycleAcceptance: ApprovalRecord | null;
    readonly approvedBenchmarkPolicies: number | null;
  };
}

/** The release scope this command evaluates. Provisional until the owner approves it (issue #23). */
export const RELEASE_PROFILE_V1: ReleaseProfile = {
  profileId: "spatium-release-scope",
  version: "v1-proposed",
  status: "provisional",
  venues: ["binance", "bybit"],
  productTypes: ["spot", "linear_perpetual"],
  symbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT"],
  activities: ["historical_collection", "forward_collection", "trade_stream_validation", "feed_quality_observation"],
  freshness: { feedReportMaxAgeHours: 48, coverageMaxAgeHours: 168, metadataMaxAgeHours: 168 },
  costItems: {
    spot: ["spot_maker_taker_fees", "spread_assumption", "slippage_assumption"],
    linear_perpetual: ["perpetual_maker_taker_fees", "funding_history", "margin_tiers", "maintenance_margin_rules_and_liquidation_semantics", "mark_and_index_prices", "spread_assumption", "slippage_assumption"]
  }
};

export function profileHash(p: ReleaseProfile): string {
  return hashObject(p as unknown as Record<string, unknown>);
}
