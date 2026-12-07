import { activityRefusal } from "@vie-mavi/ingestion";
import { canonicalJson, hashObject } from "@vie-mavi/research";
import type { ContractComponent, Surface } from "./contract.js";
import {
  CAPABILITIES, READINESS_SCHEMA, STATE_VOCABULARY, profileHash,
  type Blocker, type BlockerKind, type Capability, type Dimension, type EvidenceRef, type GateId, type GateState, type ImplementationState, type ReadinessEvidence
} from "./model.js";

/**
 * Pure, deterministic VIE-007 release-readiness evaluation. No I/O, no clock:
 * the evaluation time is an input. Every gate fails closed: unknown, missing,
 * stale, provisional, mismatched or fixture evidence can never make it green.
 */
export interface GateResult {
  readonly id: GateId;
  readonly order: number;
  readonly title: string;
  readonly dimension: Dimension;
  readonly targetState: GateState;
  readonly state: GateState;
  readonly green: boolean;
  readonly implementation: { readonly state: ImplementationState; readonly basis: string; readonly controls: readonly string[] };
  readonly checks: number;
  readonly blockers: readonly Blocker[];
}

export interface ReadinessReport {
  readonly schema: typeof READINESS_SCHEMA;
  readonly label: string;
  readonly evaluation: { readonly status: "completed"; readonly evaluatedAt: string; readonly mode: string; readonly evidenceOrigin: string; readonly meaning: string };
  readonly releaseReady: boolean;
  readonly verdict: "READY" | "NOT_READY";
  readonly summary: { readonly gates: number; readonly green: number; readonly byState: Readonly<Record<string, number>>; readonly blockers: number; readonly criticalBlockers: number };
  readonly dimensions: Readonly<Record<Dimension | "implementation", { readonly gates: readonly GateId[]; readonly green: boolean; readonly states: readonly string[] }>>;
  readonly stateVocabulary: readonly string[];
  readonly versions: Readonly<Record<string, { readonly version: string | null; readonly hash: string | null }>>;
  readonly gates: readonly GateResult[];
  readonly blockers: readonly Blocker[];
  readonly evidence: readonly EvidenceRef[];
  readonly boundaries: readonly string[];
  readonly evidenceFingerprint: string;
  readonly reportFingerprint: string;
}

const H = 3_600_000;
const ISSUE_RIGHTS = "#3";
const ISSUE_BASELINE = "#1";
const ISSUE_OPS = "#2";
const ISSUE_PERF = "#6";
const ISSUE_LIFECYCLE = "#8";
const ISSUE_PRODUCT = "#23";

const GATES: readonly { id: GateId; title: string; dimension: Dimension; target: GateState; controls: readonly string[] }[] = [
  { id: "data_rights", title: "Provider and data rights", dimension: "realDataQualification", target: "owner_approved",
    controls: ["packages/ingestion/src/qualification/source-policy.ts", "packages/persistence/src/qualification-repository.ts", "config/market-data-rights-register.v2.json"] },
  { id: "instrument_eligibility", title: "Instrument eligibility", dimension: "realDataQualification", target: "owner_approved",
    controls: ["packages/persistence/src/registry-repository.ts", "packages/domain/src/instrument-registry.ts"] },
  { id: "feed_qualification", title: "Feed qualification", dimension: "realDataQualification", target: "qualified",
    controls: ["apps/worker/src/qualification-cli.ts", "packages/ingestion/src/qualification/trade-feed-report.ts", "packages/persistence/src/aggregate-sink.ts"] },
  { id: "research_policy", title: "Research-policy readiness (VIE-001, VIE-006)", dimension: "researchPolicy", target: "owner_approved",
    controls: ["packages/research/src/baseline-policy.ts", "packages/persistence/src/baseline-policy-repository.ts", "packages/features/src/registry.ts", "packages/features/src/anomaly.ts"] },
  { id: "research_validation", title: "Historical and statistical validation (S05, perpetual costs)", dimension: "realDataQualification", target: "qualified",
    controls: ["packages/research/src/s05-protocol.ts", "config/s05-real-data-protocol.v1.json", "config/cost-and-margin-source-register.v1.json"] },
  { id: "operational_durability", title: "Operational durability, backup, restore, KMS, retention and recovery", dimension: "operationalReadiness", target: "operationally_verified",
    controls: ["packages/persistence/src/migrations.ts", "apps/worker/src/backup/engine.ts", "apps/worker/src/backup/restore.ts", "packages/persistence/src/governance-repository.ts"] },
  { id: "product_implementation", title: "Telegram bot and Mini App implementation", dimension: "productReadiness", target: "operationally_verified",
    controls: ["config/spatium-product-contract.v1.json"] },
  { id: "security_and_entitlements", title: "Authentication, security and entitlements", dimension: "productReadiness", target: "operationally_verified",
    controls: ["config/spatium-product-contract.v1.json", "apps/publication/src/config.ts"] },
  { id: "release_authorization", title: "Publication, payment and release authorization", dimension: "authorization", target: "owner_approved",
    controls: ["packages/notifications/src/telegram.ts", "apps/publication/src/config.ts", "apps/worker/src/config.ts"] }
];

const SURFACES_BY_GATE: Partial<Record<GateId, readonly Surface[]>> = {
  product_implementation: ["bot", "miniapp", "backend"],
  security_and_entitlements: ["security", "entitlements", "payments"],
  operational_durability: ["operations"]
};

class GateBuilder {
  public readonly blockers: Blocker[] = [];
  public checks = 0;
  public constructor(public readonly gate: GateId) {}
  public check(): void { this.checks += 1; }
  public add(kind: BlockerKind, code: string, scope: string, reason: string, evidenceNeeded: string, issues: readonly string[], critical = false): void {
    this.blockers.push({ code, gate: this.gate, kind, critical, reason, scope, evidenceNeeded, issues: [...issues].sort() });
  }
}

const iso = (ms: number): string => new Date(ms).toISOString();

function componentState(k: ContractComponent, files: ReadinessEvidence["product"]["files"]): { state: ImplementationState; missing: string[] } {
  const missing = [...k.modules, ...k.tests].filter(f => files[f]?.exists !== true);
  if (k.modules.length === 0 || k.modules.some(m => files[m]?.exists !== true)) return { state: "specified", missing };
  if (k.tests.length === 0 || k.tests.some(t => files[t]?.exists !== true)) return { state: "implemented", missing };
  return { state: "tested", missing };
}

// ---------------------------------------------------------------------------
// Gate 1: provider/data rights (reuses the ingestion activity policy)
// ---------------------------------------------------------------------------
function gateRights(e: ReadinessEvidence, nowMs: number, g: GateBuilder): void {
  g.check();
  if (e.rights === null) {
    g.add("evidence_missing", "rights_evidence_unavailable", "all sources", "No rights evidence was available to evaluate.", "Rights register or vie.provider_entitlements readable by this command.", [ISSUE_RIGHTS]);
    return;
  }
  g.check();
  if (e.rights.territory === null) {
    g.add("evidence_missing", "operating_territory_not_recorded", "operating profile", "No operating territory is recorded; rights are territory-specific.", "Owner-recorded operating profile (rights:operating-profile) for the production location.", [ISSUE_RIGHTS]);
  }
  for (const venue of e.profile.venues) for (const product of e.profile.productTypes) for (const activity of e.profile.activities) {
    g.check();
    const refusal = activityRefusal({ activity, provider: venue, venue, productType: product, atMs: nowMs }, e.rights.snapshots);
    if (refusal !== null) {
      g.add("blocked", "rights_not_approved", venue + ":" + product + ":" + activity, refusal + (e.rights.source === "register_file" ? " (repository register; database entitlements not evaluated)" : ""),
        "Owner-approved entitlement for provider, venue, product, dataset, purpose and permitted use with a current review date (rights:decide); written provider clarification where required.", [ISSUE_RIGHTS]);
    }
  }
}

// ---------------------------------------------------------------------------
// Gate 2: instrument eligibility (approved allowlist + valid mappings)
// ---------------------------------------------------------------------------
function gateInstruments(e: ReadinessEvidence, nowMs: number, g: GateBuilder): void {
  g.check();
  if (e.profile.status !== "approved" || e.instruments.allowlistApproval === null) {
    g.add("blocked", "instrument_allowlist_not_owner_approved", "allowlist " + e.profile.symbols.join(","),
      "The instrument allowlist (" + e.profile.symbols.join(", ") + ") is a provisional code constant; no owner approval record exists.", "Attributable owner approval of the release instrument allowlist and venue/product scope.", [ISSUE_RIGHTS, ISSUE_PRODUCT]);
  }
  g.check();
  if (e.instruments.mappings === null) {
    g.add("evidence_missing", "mapping_evidence_unavailable", "all instruments", "Instrument mappings were not readable (offline evaluation or no database).", "Read access to vie.venue_instrument_mappings.", [ISSUE_RIGHTS]);
    return;
  }
  for (const venue of e.profile.venues) for (const product of e.profile.productTypes) for (const symbol of e.profile.symbols) {
    g.check();
    const scope = venue + ":" + product + ":" + symbol;
    const candidates = e.instruments.mappings.filter(m => m.venue === venue && m.productType === product && m.symbol === symbol);
    const usable = candidates.filter(m => (m.lifecycleState === "approved" || m.lifecycleState === "active") && m.approvedAtMs !== null);
    if (candidates.length === 0) {
      g.add("evidence_missing", "mapping_missing", scope, "No instrument mapping exists.", "Discovered, metadata-validated, unit-verified, rights-reviewed and approved mapping (registry lifecycle).", [ISSUE_RIGHTS]);
    } else if (usable.length === 0) {
      const states = [...new Set(candidates.map(m => m.lifecycleState))].sort().join(",");
      g.add("blocked", "mapping_not_approved", scope, "Mapping lifecycle state is " + states + "; approval is required.", "Mapping approved through the registry lifecycle after rights review.", [ISSUE_RIGHTS]);
    } else {
      const fresh = usable.some(m => m.metadataCheckedAtMs !== null && nowMs - m.metadataCheckedAtMs <= e.profile.freshness.metadataMaxAgeHours * H);
      if (!fresh) g.add("stale", "mapping_metadata_stale", scope, "Instrument metadata was not re-validated within " + e.profile.freshness.metadataMaxAgeHours + " h.", "Fresh refresh-metadata run for the approved mapping.", [ISSUE_RIGHTS]);
    }
  }
}

// ---------------------------------------------------------------------------
// Gate 3: feed qualification (health evidence, continuity, freshness, integrity)
// ---------------------------------------------------------------------------
function gateFeed(e: ReadinessEvidence, nowMs: number, g: GateBuilder): void {
  g.check();
  if (e.feed.thresholdApproval === null) {
    g.add("blocked", "feed_quality_thresholds_not_approved", "feed-quality policy", "Daily feed-quality reports state that no continuity/gap thresholds are approved.", "Owner-approved feed-quality thresholds proposed from observed evidence.", [ISSUE_RIGHTS]);
  }
  g.check();
  if (e.feed.reports === null || e.feed.nonFixtureAggregates === null) {
    g.add("evidence_missing", "feed_evidence_unavailable", "all feeds", "Feed-quality reports and aggregates were not readable.", "Read access to vie.feed_quality_daily and vie.market_aggregates_1m.", [ISSUE_RIGHTS]);
    return;
  }
  for (const venue of e.profile.venues) for (const product of e.profile.productTypes) for (const symbol of e.profile.symbols) {
    g.check();
    const scope = venue + ":" + product + ":" + symbol;
    const latest = e.feed.reports.filter(r => r.mapping === scope).sort((a, b) => b.reportDate.localeCompare(a.reportDate) || a.reportHash.localeCompare(b.reportHash))[0];
    if ((e.feed.nonFixtureAggregates[scope] ?? 0) <= 0) {
      g.add("evidence_missing", "no_exchange_derived_aggregates", scope, "No non-fixture trade-derived aggregates exist.", "Authorized forward collection producing exchange-derived aggregates.", [ISSUE_RIGHTS]);
    }
    if (latest === undefined) {
      g.add("evidence_missing", "feed_report_missing", scope, "No daily feed-quality report covers this instrument.", "qualify:daily-report output covering the instrument.", [ISSUE_RIGHTS]);
      continue;
    }
    const reportEndMs = Date.parse(latest.reportDate + "T00:00:00.000Z") + 24 * H;
    if (!Number.isFinite(reportEndMs) || nowMs - reportEndMs > e.profile.freshness.feedReportMaxAgeHours * H) {
      g.add("stale", "feed_report_stale", scope, "Latest feed report (" + latest.reportDate + ") is older than " + e.profile.freshness.feedReportMaxAgeHours + " h.", "A current daily feed-quality report.", [ISSUE_RIGHTS]);
    }
    if (latest.status !== "observed") {
      g.add("blocked", "feed_not_observed", scope, "Feed was not observed: " + (latest.reason ?? "unknown"), "Rights-permitted observation of the feed.", [ISSUE_RIGHTS]);
      continue;
    }
    if (latest.missingWindows > 0 || latest.gaps > 0) g.add("blocked", "feed_continuity_incomplete", scope, latest.missingWindows + " missing minute windows, " + latest.gaps + " gaps on " + latest.reportDate + ".", "Complete continuity or an owner-approved tolerance.", [ISSUE_RIGHTS]);
    if (latest.unrecoverableGaps > 0) g.add("blocked", "feed_unrecoverable_gaps", scope, latest.unrecoverableGaps + " unrecoverable gaps.", "Recovered history or an approved exclusion.", [ISSUE_RIGHTS]);
    if (latest.invalidWindows > 0) g.add("blocked", "feed_aggregation_invalid", scope, latest.invalidWindows + " invalid aggregation windows.", "Aggregation integrity with zero invalid windows.", [ISSUE_RIGHTS]);
  }
}

// ---------------------------------------------------------------------------
// Gate 4: research policy (VIE-001 baseline, VIE-006 definitions/anomaly policy)
// ---------------------------------------------------------------------------
function gateResearchPolicy(e: ReadinessEvidence, g: GateBuilder): void {
  const rp = e.researchPolicy;
  g.check();
  if (rp.baseline === null) {
    g.add("evidence_missing", "vie001_policy_missing", "VIE-001", "No VIE-001 baseline policy document was available.", "The tracked VIE-001 policy document.", [ISSUE_BASELINE]);
  } else if (rp.baseline.status !== "approved" || !rp.baseline.hasApproval) {
    g.add("blocked", "vie001_policy_provisional", "VIE-001 " + rp.baseline.version, "VIE-001 baseline policy is " + rp.baseline.status + " with no approval record.", "Owner approval of the VIE-001 window semantics, registered as an approved production_candidate policy.", [ISSUE_BASELINE]);
  }
  g.check();
  if (rp.storedBaselines === null) {
    g.add("evidence_missing", "vie001_registration_unverified", "vie.baseline_policies", "Registered baseline policies were not readable.", "Read access to vie.baseline_policies.", [ISSUE_BASELINE]);
  } else {
    if (!rp.storedBaselines.some(b => b.status === "approved" && b.purpose === "production_candidate" && b.hasApproval)) {
      g.add("blocked", "vie001_no_approved_registered_policy", "vie.baseline_policies", "No approved production_candidate baseline policy is registered.", "Approved policy registered via baseline:policy --register.", [ISSUE_BASELINE]);
    }
    if (rp.baseline !== null) {
      const same = rp.storedBaselines.find(b => b.version === rp.baseline!.version);
      if (same !== undefined && same.hash !== rp.baseline.hash) g.add("mismatch", "vie001_policy_hash_mismatch", "VIE-001 " + rp.baseline.version, "Tracked policy hash differs from the registered version.", "Identical tracked and registered policy documents.", [ISSUE_BASELINE]);
    }
  }
  g.check();
  const provisional = rp.featureRegistry.definitions.filter(d => d.parameterStatus !== "approved");
  if (provisional.length > 0 || rp.thresholdApproval === null) {
    g.add("blocked", "vie006_feature_parameters_provisional", "VIE-006 registry " + rp.featureRegistry.hash.slice(0, 12), provisional.length + " of " + rp.featureRegistry.definitions.length + " feature definitions are provisional; the schema rejects approved definitions until an approval-evidence model exists.", "Owner-approved thresholds plus a migration adding an attributable approval record.", [ISSUE_PRODUCT]);
  }
  g.check();
  if (rp.anomalyPolicy.status !== "approved" || rp.thresholdApproval === null) {
    g.add("blocked", "vie006_anomaly_policy_provisional", "anomaly policy " + rp.anomalyPolicy.version, "Anomaly policy is " + rp.anomalyPolicy.status + "; notification stays suppressed.", "Owner-approved anomaly policy with an approval-evidence model.", [ISSUE_PRODUCT]);
  }
  g.check();
  if (rp.storedFeatureHashes === null || rp.storedAnomalyPolicies === null) {
    g.add("evidence_missing", "vie006_registration_unverified", "vie.feature_definitions", "Stored feature definitions and anomaly policies were not readable.", "Read access to vie.feature_definitions and vie.anomaly_policies.", [ISSUE_PRODUCT]);
  } else {
    const stored = new Set(rp.storedFeatureHashes);
    const missing = rp.featureRegistry.definitions.filter(d => !stored.has(d.hash));
    if (missing.length > 0) g.add("mismatch", "vie006_definitions_not_registered", "VIE-006 registry", missing.length + " code definitions are not registered (" + missing.slice(0, 3).map(d => d.featureId + "@" + d.version).join(", ") + (missing.length > 3 ? ", …" : "") + ").", "Registered definitions matching the code registry hashes.", [ISSUE_PRODUCT]);
    if (!rp.storedAnomalyPolicies.some(a => a.hash === rp.anomalyPolicy.hash)) g.add("mismatch", "vie006_anomaly_policy_not_registered", "anomaly policy " + rp.anomalyPolicy.version, "Code anomaly policy hash is not registered.", "Registered anomaly policy matching the code hash.", [ISSUE_PRODUCT]);
  }
}

// ---------------------------------------------------------------------------
// Gate 5: historical and statistical validation (S05 protocol, coverage, costs)
// ---------------------------------------------------------------------------
function gateValidation(e: ReadinessEvidence, nowMs: number, g: GateBuilder): void {
  const v = e.validation;
  g.check();
  if (v.protocol === null) {
    g.add("evidence_missing", "s05_protocol_missing", "S05", "The frozen S05 real-data protocol was not available.", "config/s05-real-data-protocol.v1.json.", [ISSUE_PERF]);
  } else if (v.protocol.error !== null) {
    g.add("mismatch", "s05_protocol_invalid", v.protocol.protocolId, "Protocol failed validation: " + v.protocol.error, "A valid frozen protocol.", [ISSUE_PERF]);
  } else if (v.protocol.status !== "frozen") {
    g.add("blocked", "s05_protocol_not_frozen", v.protocol.protocolId, "Protocol status is " + v.protocol.status + ".", "A frozen protocol written before real data.", [ISSUE_PERF]);
  }
  g.check();
  if (v.resultsAcceptance === null) g.add("blocked", "stage9_results_not_accepted", "S05 / signal performance", "No accepted Stage 9 (VIE-008) validation result exists; synthetic or fixture results establish no real-world performance.", "Accepted Stage 9 evidence: qualified history, one-shot OOS evaluation and cost-inclusive results under the frozen protocol.", [ISSUE_PERF, ISSUE_PRODUCT]);
  g.check();
  if (v.oosEvaluations === null) g.add("evidence_missing", "oos_evaluations_unavailable", "vie.protocol_oos_evaluations", "Out-of-sample evaluation records were not readable.", "Read access to vie.protocol_oos_evaluations.", [ISSUE_PERF]);
  else if (v.protocol !== null && v.protocol.hash !== null) {
    for (const venue of e.profile.venues) for (const product of e.profile.productTypes) for (const symbol of v.protocol.instruments) {
      g.check();
      const done = v.oosEvaluations.some(o => o.protocolHash === v.protocol!.hash && o.venue === venue && o.productType === product && o.symbol === symbol && o.timeframe === v.protocol!.timeframe);
      if (!done) g.add("evidence_missing", "oos_evaluation_missing", venue + ":" + product + ":" + symbol + ":" + v.protocol.timeframe, "No one-shot final OOS evaluation under protocol " + v.protocol.hash.slice(0, 12) + ".", "research:s05 --final-oos true on qualified data under the frozen protocol.", [ISSUE_PERF]);
    }
  }
  g.check();
  if (v.coverage === null) {
    g.add("evidence_missing", "coverage_evidence_unavailable", "candle coverage", "Coverage reports were not readable.", "Read access to vie.candle_coverage_reports.", [ISSUE_RIGHTS]);
  } else if (v.protocol !== null) {
    for (const venue of e.profile.venues) for (const product of e.profile.productTypes) for (const symbol of v.protocol.instruments) {
      g.check();
      const scope = venue + ":" + product + ":" + symbol + ":" + v.protocol.timeframe;
      const latest = v.coverage.filter(c => c.venue === venue && c.productType === product && c.symbol === symbol && c.timeframe === v.protocol!.timeframe)
        .sort((a, b) => b.asOfMs - a.asOfMs || a.reportHash.localeCompare(b.reportHash))[0];
      if (latest === undefined) { g.add("evidence_missing", "qualified_history_missing", scope, "No coverage report exists.", "candles:coverage report on rights-approved exchange history.", [ISSUE_RIGHTS]); continue; }
      if (!v.protocol.allowedDataClasses.includes(latest.dataClass) || latest.sourceKind === "fixture") g.add("blocked", "history_not_real_data", scope, "Latest coverage is " + latest.dataClass + "/" + latest.sourceKind + ".", "Coverage on " + v.protocol.allowedDataClasses.join(" or ") + " data.", [ISSUE_RIGHTS]);
      else if (latest.integrityStatus !== "pass") g.add("blocked", "history_integrity_failed", scope, "Coverage integrity is " + latest.integrityStatus + ".", "Passing coverage integrity.", [ISSUE_RIGHTS]);
      if (nowMs - latest.asOfMs > e.profile.freshness.coverageMaxAgeHours * H) g.add("stale", "coverage_report_stale", scope, "Coverage report as of " + iso(latest.asOfMs) + " is stale.", "A current coverage report.", [ISSUE_RIGHTS]);
    }
  }
  g.check();
  if (v.costRegister === null) {
    g.add("evidence_missing", "cost_register_missing", "trading costs", "The cost and margin source register was not available.", "config/cost-and-margin-source-register.v1.json.", [ISSUE_PERF]);
    return;
  }
  for (const product of e.profile.productTypes) for (const item of e.profile.costItems[product] ?? []) for (const venue of e.profile.venues) {
    g.check();
    const entry = v.costRegister.items.find(i => i.item === item && i.venues.includes(venue));
    if (entry === undefined) g.add("evidence_missing", "cost_evidence_missing", venue + ":" + product + ":" + item, "No register entry.", "An approved source for this cost item.", [ISSUE_PERF]);
    else if (entry.status !== "approved") g.add("blocked", "cost_evidence_not_approved", venue + ":" + product + ":" + item, "Register status is " + entry.status + ".", "Owner-approved, rights-cleared source (fee schedule, funding history, margin tiers, liquidation semantics, mark/index prices).", [ISSUE_PERF]);
  }
}

// ---------------------------------------------------------------------------
// Gate 6: operational durability
// ---------------------------------------------------------------------------
function gateOperations(e: ReadinessEvidence, nowMs: number, g: GateBuilder): ImplementationState {
  const o = e.operations;
  g.check();
  if (o.environment !== "production") g.add("blocked", "environment_not_production", "SPATIUM_ENVIRONMENT=" + o.environment, "Operational readiness is only meaningful for an approved production environment.", "Approved production host and database (issue #2).", [ISSUE_OPS]);
  g.check();
  if (o.schema === null) g.add("evidence_missing", "schema_unverified", "vie.schema_migrations", "Schema version and checksums were not checked (offline).", "schema-status against the production database.", [ISSUE_OPS]);
  else if (o.schema.status !== "ok") g.add("blocked", "schema_integrity_failed", "vie.schema_migrations", "Schema status " + o.schema.status + ": " + o.schema.problems.join("; "), "All migrations applied with matching checksums.", [ISSUE_OPS], true);
  g.check();
  const configReasons = o.backupConfig.reasons.filter(r => r !== "production_destination_and_kms_not_approved");
  if (configReasons.length > 0) g.add("blocked", "backup_configuration_incomplete", "backup configuration", configReasons.join(", "), "Configured off-site destination, key reference and backup tooling.", [ISSUE_OPS]);
  g.check();
  if (o.kmsApproval === null) g.add("blocked", "offsite_backup_and_kms_not_approved", "backup encryption", "No approved off-site destination or KMS-backed key provider exists (only local directory + environment secret).", "Owner-approved off-site destination and KMS key provider.", [ISSUE_OPS]);
  g.check();
  if (o.backup === null) {
    g.add("evidence_missing", "backup_evidence_unavailable", "vie.backup_manifests", "Backup and restore records were not readable.", "Read access to backup manifests and restore tests.", [ISSUE_OPS]);
  } else {
    if (o.backup.lastVerifiedBackupAtMs === null) g.add("evidence_missing", "no_verified_backup", "backups", "No verified backup exists.", "A verified encrypted backup.", [ISSUE_OPS]);
    else if (nowMs - o.backup.lastVerifiedBackupAtMs > o.backupConfig.maxAgeHours * H) g.add("stale", "backup_stale", "backups", "Last verified backup " + iso(o.backup.lastVerifiedBackupAtMs) + " is older than " + o.backupConfig.maxAgeHours + " h.", "A verified backup within the RPO.", [ISSUE_OPS]);
    if (o.backup.failedJobs > 0) g.add("blocked", "backup_jobs_failed", "backup jobs", o.backup.failedJobs + " failed backup jobs.", "Investigated and resolved failures.", [ISSUE_OPS]);
    if (o.backup.lastRestoreTestAtMs === null) g.add("evidence_missing", "no_restore_test", "restore drill", "No restore test exists.", "A passed restore drill on the production backup.", [ISSUE_OPS]);
    else if (o.backup.lastRestoreTestResult !== "passed") g.add("blocked", "restore_test_failed", "restore drill", "Latest restore test result: " + String(o.backup.lastRestoreTestResult) + ".", "A passed restore drill.", [ISSUE_OPS]);
    else if (o.backup.lastVerifiedBackupAtMs !== null && o.backup.lastRestoreTestAtMs < o.backup.lastVerifiedBackupAtMs - 7 * 24 * H) g.add("stale", "restore_test_stale", "restore drill", "Latest passed restore predates the latest backup by more than 7 days.", "A recent passed restore drill.", [ISSUE_OPS]);
  }
  g.check();
  if (o.retention === null) g.add("evidence_missing", "retention_evidence_unavailable", "vie.retention_policies", "Retention policies were not readable.", "Read access to retention policies.", [ISSUE_OPS]);
  else if (!o.retention.some(r => r.purpose === "official" && r.status === "approved")) g.add("blocked", "retention_policy_not_approved", "retention", "No approved official retention policy.", "Owner-approved official retention policy.", [ISSUE_OPS]);
  g.check();
  if (o.rpoRtoApproval === null) g.add("blocked", "rpo_rto_not_approved", "recovery objectives", "No owner-approved RPO/RTO exists.", "Approved RPO/RTO with a drill demonstrating them.", [ISSUE_OPS]);
  const products = componentBlockers(e, "operational_durability", g);
  return products ?? "tested";
}

// ---------------------------------------------------------------------------
// Gates 7 and 8: product implementation / security and entitlements
// ---------------------------------------------------------------------------
function contractBlockers(e: ReadinessEvidence, g: GateBuilder): boolean {
  g.check();
  if (e.product.contract === null) {
    g.add("evidence_missing", "product_contract_missing", "product contract", "The product contract was not available.", "config/spatium-product-contract.v1.json.", [ISSUE_PRODUCT]);
    return false;
  }
  if (e.product.contractProblems.length > 0) {
    g.add("mismatch", "product_contract_invalid", "product contract " + e.product.contract.version, e.product.contractProblems.length + " problem(s): " + e.product.contractProblems.slice(0, 5).join("; ") + (e.product.contractProblems.length > 5 ? "; …" : ""), "A contract that passes validation.", [ISSUE_PRODUCT], true);
  }
  g.check();
  if (e.product.contract.status !== "approved" || e.product.contract.approval === null) {
    g.add("blocked", "product_contract_not_owner_approved", "product contract " + e.product.contract.version, "Contract status is " + e.product.contract.status + ".", "Owner approval of the product contract (roles, tiers, features, flags, limits).", [ISSUE_PRODUCT]);
  }
  return true;
}

function componentBlockers(e: ReadinessEvidence, gate: GateId, g: GateBuilder): ImplementationState | null {
  const surfaces = SURFACES_BY_GATE[gate] ?? [];
  const components = (e.product.contract?.components ?? []).filter(k => surfaces.includes(k.surface));
  if (components.length === 0) return null;
  let worst: ImplementationState = "tested";
  for (const k of components) {
    g.check();
    const { state, missing } = componentState(k, e.product.files);
    if (state === "specified") worst = "specified";
    else if (state === "implemented" && worst === "tested") worst = "implemented";
    const declaredMissing = missing.filter(f => [...k.modules, ...k.tests].includes(f) && e.product.files[f] !== undefined);
    if (declaredMissing.length > 0) g.add("mismatch", "component_files_missing", k.id, "Declared files are absent: " + declaredMissing.join(", "), "The declared modules and tests in the repository.", [ISSUE_PRODUCT]);
    if (state !== "tested") g.add("blocked", "component_not_implemented", k.id, (state === "specified" ? "Specified only (Stage 10)" : "Implemented without declared tests") + ": " + k.title + ".", "Stage 10 implementation with declared modules and tests; acceptance " + k.acceptance.join(", ") + ".", [ISSUE_PRODUCT]);
  }
  return worst;
}

function gateProduct(e: ReadinessEvidence, g: GateBuilder): ImplementationState {
  contractBlockers(e, g);
  const state = componentBlockers(e, "product_implementation", g) ?? "specified";
  g.check();
  if (e.product.deviceTestEvidence === null) g.add("blocked", "device_test_evidence_missing", "supported clients", "No supported-device test evidence (iOS, Android, Desktop, Web) exists.", "Recorded device-matrix results for every critical journey (AC-UI-01, AC-BOT-05).", [ISSUE_PRODUCT]);
  return state;
}

function gateSecurity(e: ReadinessEvidence, g: GateBuilder): ImplementationState {
  contractBlockers(e, g);
  const state = componentBlockers(e, "security_and_entitlements", g) ?? "specified";
  g.check();
  if (e.security.securityReview === null) g.add("blocked", "security_review_missing", "security", "No independent security review of authentication, sessions, entitlements and payments exists.", "Security review report with all high findings resolved.", [ISSUE_PRODUCT]);
  g.check();
  if (e.operations.environment === "production" && e.security.publicationAuth === "static_test_token") {
    g.add("blocked", "test_authenticator_in_production", "publication auth", "The static test token authenticator is configured in production.", "database_viewer_grants (or session) authentication.", [ISSUE_PERF], true);
  }
  return state;
}

// ---------------------------------------------------------------------------
// Gate 9: publication, payment and release authorization
// ---------------------------------------------------------------------------
const CAPABILITY_ISSUES: Readonly<Record<Capability, readonly string[]>> = {
  collection: [ISSUE_RIGHTS], telegram_delivery: [ISSUE_OPS, ISSUE_PRODUCT], publication: [ISSUE_PERF, ISSUE_PRODUCT], payments: [ISSUE_PRODUCT], deployment: [ISSUE_OPS, ISSUE_PRODUCT]
};

/** Capabilities the release does not need. Payments stay disabled until explicitly authorized; the product must work without them. */
const OPTIONAL_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>(["payments"]);

/**
 * Proposed commercial terms are never authorized functionality. They only matter once payments are
 * enabled or authorized: then the terms themselves must be authorized and every plan offered must have
 * passed Telegram's test environment where its acceptance is unverified.
 */
function commercialBlockers(e: ReadinessEvidence, g: GateBuilder): void {
  const a = e.authorization;
  if (!a.capabilities.payments.enabled && a.authorizations.payments === null) return;
  g.check();
  const terms = e.product.contract?.subscription?.commercialTerms;
  if (terms === undefined || terms === null) {
    g.add("evidence_missing", "commercial_terms_missing", "commercial terms", "Payments are enabled or authorized but the contract defines no commercial terms.", "Commercial terms in the product contract.", [ISSUE_PRODUCT], true);
    return;
  }
  if (terms.status !== "authorized" || terms.authorization === null) {
    g.add("blocked", "commercial_terms_not_authorized", "commercial terms", "Payments are enabled or authorized while pricing, offers and trial terms are " + terms.status + ".", "Attributable owner authorization of the commercial terms.", [ISSUE_PRODUCT], true);
  }
  for (const plan of terms.plans ?? []) {
    g.check();
    if (plan.telegramAcceptance === "unverified_pending_test_environment") {
      g.add("evidence_missing", "plan_" + plan.id + "_unverified_in_telegram_test_environment", "plan " + plan.id, "A " + plan.totalStars + " Stars " + plan.delivery.replaceAll("_", " ") + " has not been accepted in Telegram's test environment; it is withheld from sale.", "A successful test-environment invoice and payment for this plan, recorded as verification evidence.", [ISSUE_PRODUCT]);
    }
  }
}

function gateAuthorization(e: ReadinessEvidence, g: GateBuilder): void {
  const a = e.authorization;
  for (const cap of CAPABILITIES) {
    g.check();
    const c = a.capabilities[cap];
    const auth = a.authorizations[cap];
    if (c.enabled && auth === null) g.add("blocked", cap + "_enabled_without_authorization", cap, "Capability is ENABLED (" + c.detail + ") without an owner authorization.", "Disable it, or record an attributable owner authorization.", CAPABILITY_ISSUES[cap], true);
    else if (auth === null && !OPTIONAL_CAPABILITIES.has(cap)) g.add("blocked", cap + "_not_authorized", cap, "No owner authorization exists (currently " + c.detail + ").", "Attributable owner authorization for " + cap.replace("_", " ") + ".", CAPABILITY_ISSUES[cap]);
  }
  commercialBlockers(e, g);
  g.check();
  if (a.lifecycleAcceptance === null) g.add("blocked", "signal_lifecycle_not_accepted", "VIE-005", "Signal-lifecycle integrity has not been accepted by the owner.", "Owner acceptance recorded on issue #8.", [ISSUE_LIFECYCLE]);
  g.check();
  if (a.approvedBenchmarkPolicies === null) g.add("evidence_missing", "benchmark_policy_unverified", "VIE-004", "Benchmark policies were not readable.", "Read access to vie.benchmark_policies.", [ISSUE_PERF]);
  else if (a.approvedBenchmarkPolicies === 0) g.add("blocked", "benchmark_policy_not_approved", "VIE-004", "No approved benchmark policy; performance figures cannot be published.", "Owner-approved benchmark policy (issue #6).", [ISSUE_PERF]);
  g.check();
  if (e.profile.status !== "approved") g.add("blocked", "release_scope_not_approved", e.profile.profileId + "@" + e.profile.version, "The release scope profile is provisional.", "Owner approval of the release scope.", [ISSUE_PRODUCT]);
}

// ---------------------------------------------------------------------------
// Evaluation and report
// ---------------------------------------------------------------------------
function stateOf(blockers: readonly Blocker[], target: GateState): GateState {
  if (blockers.some(b => b.kind === "blocked")) return "blocked";
  if (blockers.some(b => b.kind === "evidence_missing" || b.kind === "stale" || b.kind === "mismatch")) return "evidence_missing";
  if (blockers.some(b => b.kind === "fixture")) return "fixture_only";
  return target;
}

function evidenceFingerprintOf(e: ReadinessEvidence): string {
  // Inputs only (no evaluation time). Refs are sorted so collection order never matters.
  return hashObject({ ...e, refs: [...e.refs].sort((x, y) => x.id.localeCompare(y.id)) } as unknown as Record<string, unknown>);
}

export function evaluateReadiness(e: ReadinessEvidence, options: { readonly nowMs: number }): ReadinessReport {
  const nowMs = options.nowMs;
  if (!Number.isFinite(nowMs)) throw new Error("evaluateReadiness requires a finite evaluation time.");
  const gates: GateResult[] = GATES.map((def, index) => {
    const g = new GateBuilder(def.id);
    let implementation: GateResult["implementation"] = { state: "tested", basis: "existing controls; tests are enforced by CI on this commit and are not re-run by this command", controls: def.controls };
    switch (def.id) {
      case "data_rights": gateRights(e, nowMs, g); break;
      case "instrument_eligibility": gateInstruments(e, nowMs, g); break;
      case "feed_qualification": gateFeed(e, nowMs, g); break;
      case "research_policy": gateResearchPolicy(e, g); break;
      case "research_validation": gateValidation(e, nowMs, g); break;
      case "operational_durability": {
        const state = gateOperations(e, nowMs, g);
        implementation = state === "tested" ? implementation : { state, basis: "existing durability controls are tested; Stage 10 operations components are " + state, controls: def.controls };
        break;
      }
      case "product_implementation": implementation = { state: gateProduct(e, g), basis: "Stage 10 components declared in the product contract (files checked on disk)", controls: def.controls }; break;
      case "security_and_entitlements": implementation = { state: gateSecurity(e, g), basis: "Stage 10 components declared in the product contract (files checked on disk)", controls: def.controls }; break;
      case "release_authorization": gateAuthorization(e, g); break;
    }
    if (e.origin === "fixture") g.add("fixture", "fixture_evidence_only", "evaluation", "Evidence is a built-in deterministic fixture; it demonstrates the evaluator, not readiness.", "Real evidence from the production database and owner records.", [ISSUE_PRODUCT]);
    const blockers = [...g.blockers].sort((x, y) => x.code.localeCompare(y.code) || x.scope.localeCompare(y.scope));
    const state = stateOf(blockers, def.target);
    return { id: def.id, order: index + 1, title: def.title, dimension: def.dimension, targetState: def.target, state, green: state === def.target, implementation, checks: g.checks, blockers };
  });

  const blockers = gates.flatMap(g => g.blockers);
  const byState: Record<string, number> = {};
  for (const g of gates) byState[g.state] = (byState[g.state] ?? 0) + 1;
  const dims: Record<string, { gates: GateId[]; green: boolean; states: string[] }> = {};
  for (const g of gates) {
    const d = dims[g.dimension] ?? (dims[g.dimension] = { gates: [], green: true, states: [] });
    d.gates.push(g.id); d.green = d.green && g.green; if (!d.states.includes(g.state)) d.states.push(g.state);
  }
  const implStates = [...new Set(gates.map(g => g.implementation.state))];
  dims["implementation"] = { gates: gates.map(g => g.id), green: gates.every(g => g.implementation.state === "tested"), states: implStates };
  const releaseReady = gates.every(g => g.green) && e.origin !== "fixture";
  const c = e.product.contract;
  const versions: Record<string, { version: string | null; hash: string | null }> = {
    releaseProfile: { version: e.profile.version, hash: profileHash(e.profile) },
    productContract: { version: c?.version ?? null, hash: e.product.contractHash },
    vie001Baseline: { version: e.researchPolicy.baseline?.version ?? null, hash: e.researchPolicy.baseline?.hash ?? null },
    vie006FeatureRegistry: { version: null, hash: e.researchPolicy.featureRegistry.hash },
    vie006AnomalyPolicy: { version: e.researchPolicy.anomalyPolicy.version, hash: e.researchPolicy.anomalyPolicy.hash },
    s05Protocol: { version: e.validation.protocol?.protocolId ?? null, hash: e.validation.protocol?.hash ?? null },
    costRegister: { version: e.validation.costRegister?.version ?? null, hash: e.validation.costRegister?.hash ?? null }
  };
  const base = {
    schema: READINESS_SCHEMA as typeof READINESS_SCHEMA,
    label: "SPATIUM VIE-007 release readiness — evaluation result, not an approval; nothing is activated by this command",
    evaluation: { status: "completed" as const, evaluatedAt: iso(nowMs), mode: e.mode, evidenceOrigin: e.origin,
      meaning: "The checks ran to completion. Whether the release is ready is stated by releaseReady and the gate states, never by this status." },
    releaseReady,
    verdict: releaseReady ? "READY" as const : "NOT_READY" as const,
    summary: { gates: gates.length, green: gates.filter(g => g.green).length, byState, blockers: blockers.length, criticalBlockers: blockers.filter(b => b.critical).length },
    dimensions: dims as unknown as ReadinessReport["dimensions"],
    stateVocabulary: [...STATE_VOCABULARY, "specified"],
    versions,
    gates,
    blockers,
    evidence: [...e.refs].sort((x, y) => x.id.localeCompare(y.id)),
    boundaries: ["no network access", "no exchange contact", "database access is read-only", "no Telegram delivery", "no publication", "no payments", "no deployment", "no approval is recorded"],
    evidenceFingerprint: evidenceFingerprintOf(e)
  };
  return { ...base, reportFingerprint: hashObject(base as unknown as Record<string, unknown>) };
}

/** Readable terminal summary (the JSON report is authoritative). */
export function renderReadinessText(r: ReadinessReport): string {
  const lines: string[] = [];
  lines.push("SPATIUM release readiness (" + r.schema + ")");
  lines.push("Evaluation: " + r.evaluation.status + " at " + r.evaluation.evaluatedAt + " · mode " + r.evaluation.mode + " · evidence " + r.evaluation.evidenceOrigin);
  lines.push("Verdict:    " + r.verdict + " — " + r.summary.green + "/" + r.summary.gates + " gates green, " + r.summary.blockers + " blockers (" + r.summary.criticalBlockers + " critical)");
  lines.push("");
  for (const g of r.gates) {
    lines.push(String(g.order).padStart(2) + ". " + (g.green ? "PASS " : "FAIL ") + g.title);
    lines.push("    state " + g.state + " (target " + g.targetState + ") · implementation " + g.implementation.state + " · " + g.checks + " checks · " + g.blockers.length + " blockers");
    const byCode = new Map<string, Blocker[]>();
    for (const b of g.blockers) byCode.set(b.code, [...(byCode.get(b.code) ?? []), b]);
    for (const [code, list] of byCode) {
      const first = list[0]!;
      lines.push("    - [" + first.kind + (first.critical ? ", CRITICAL" : "") + "] " + code + " ×" + list.length + " " + first.issues.join(" ") + ": " + (list.length === 1 ? first.scope + " — " + first.reason : list.slice(0, 3).map(b => b.scope).join("; ") + (list.length > 3 ? "; …" : "")));
      lines.push("      needs: " + first.evidenceNeeded);
    }
  }
  lines.push("");
  lines.push("Dimensions: " + Object.entries(r.dimensions).map(([k, d]) => k + "=" + (d.green ? "green" : d.states.join("/"))).join(" · "));
  lines.push("Fingerprints: evidence " + r.evidenceFingerprint.slice(0, 16) + "… report " + r.reportFingerprint.slice(0, 16) + "…");
  lines.push("A completed evaluation is not a passing release. Exit code 0 = ready, 3 = evaluated and not ready, 1 = evaluation error.");
  return lines.join("\n") + "\n";
}

/** Canonical JSON of the report (stable key order) for files and comparisons. */
export function readinessJson(r: ReadinessReport): string {
  return canonicalJson(r as unknown as Record<string, unknown>);
}
