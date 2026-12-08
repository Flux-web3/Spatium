import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FEATURE_DEFINITIONS, anomalyPolicyHash, featureDefinitionHash, featureRegistryHash, proposedAnomalyPolicy } from "@vie-mavi/features";
import type { SourceRightsSnapshot } from "@vie-mavi/ingestion";
import { telegramConfigFromEnv } from "@vie-mavi/notifications";
import { BackupRepository, RegistryRepository, RetentionRepository, RightsRepository, loadMigrationFiles, validateSchema, type Database } from "@vie-mavi/persistence";
import { baselinePolicyHash, hashObject, protocolHash, validateProtocol, type BaselinePolicyDocument, type S05Protocol } from "@vie-mavi/research";
import { backupConfigFromEnv, backupReadiness } from "../backup/config.js";
import { productContractHash, validateProductContract, type ProductContract } from "./contract.js";
import {
  RELEASE_PROFILE_V1, type ApprovalRecord, type Capability, type CoverageEvidence, type EvidenceRef, type FeedReportEvidence, type MappingEvidence, type ReadinessEvidence
} from "./model.js";

/**
 * Evidence collectors. None of them opens a network connection. The offline
 * collector reads tracked repository files and the process environment; the
 * database collector additionally reads PostgreSQL inside a READ ONLY
 * transaction through the existing repositories. No collector can produce an
 * approval record: no approval store exists, so those slots are always null
 * outside the built-in fixtures (which are labelled and capped at fixture_only).
 */
export type Env = Readonly<Record<string, string | undefined>>;

export const CONFIG_FILES = {
  rightsRegister: "config/market-data-rights-register.v2.json",
  costRegister: "config/cost-and-margin-source-register.v1.json",
  s05Protocol: "config/s05-real-data-protocol.v1.json",
  baselinePolicy: "config/vie001-baseline-policy.proposed.v2.json",
  productContract: "config/spatium-product-contract.v1.json"
} as const;

/** dist/readiness/<file>.js -> repository (or image) root. */
export function defaultRepoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
}

const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

interface Loaded<T> { readonly value: T | null; readonly ref: EvidenceRef }

function loadJson<T>(root: string, rel: string, id: string, version: (v: T) => string | null): Loaded<T> {
  const file = path.join(root, rel);
  if (!existsSync(file)) return { value: null, ref: { id, source: "repository_config", ref: rel, version: null, hash: null, observedAt: null } };
  const bytes = readFileSync(file);
  let value: T | null = null;
  try { value = JSON.parse(bytes.toString("utf8")) as T; } catch { value = null; }
  return { value, ref: { id, source: "repository_config", ref: rel, version: value === null ? "unparseable" : version(value), hash: sha256(bytes), observedAt: null } };
}

interface RegisterSource { provider: string; venue: string; productType: string; dataset: string; accessChannel: string; intendedPurposes?: string[]; permissionState: string; permissions?: Record<string, string> }

/**
 * Repository register -> rights snapshots. A file can never carry genuine
 * approval (registerStateToStatus refuses approved states for the same
 * reason): any approved* state is mapped to an unverified status and has no
 * review date, so the activity policy refuses it.
 */
export function registerSnapshots(register: { sources?: RegisterSource[] } | null): SourceRightsSnapshot[] {
  const out: SourceRightsSnapshot[] = [];
  for (const s of register?.sources ?? []) {
    for (const purpose of s.intendedPurposes ?? []) {
      out.push({ provider: s.provider, venue: s.venue, productType: s.productType, dataset: s.dataset, accessChannel: s.accessChannel, purpose,
        rightsStatus: s.permissionState.startsWith("approved") ? "approval_claimed_in_file_unverified" : s.permissionState,
        serviceMonitoringPermission: s.permissions?.["serviceMonitoring"] ?? "not_assessed", writtenClarificationEvidence: null, reviewDueAtMs: null, expiresAtMs: null });
    }
  }
  return out.sort((a, b) => (a.provider + a.productType + a.dataset + a.purpose).localeCompare(b.provider + b.productType + b.dataset + b.purpose));
}

/** Capability state from the environment. Anything that cannot be confirmed disabled counts as enabled. */
export function environmentCapabilities(env: Env): Record<Capability, { enabled: boolean; detail: string }> {
  const mode = env.VIE_MODE ?? "safe";
  let telegram: { enabled: boolean; detail: string };
  try {
    const t = telegramConfigFromEnv(env);
    telegram = { enabled: t.enabled && !t.dryRun, detail: "SPATIUM_TELEGRAM_ENABLED=" + t.enabled + ", SPATIUM_TELEGRAM_DRY_RUN=" + t.dryRun };
  } catch {
    telegram = { enabled: true, detail: "Telegram configuration is invalid; delivery cannot be confirmed disabled" };
  }
  const on = (v: string | undefined): boolean => v !== undefined && v !== "" && v !== "false";
  const payments = env.SPATIUM_PAYMENTS_ENABLED;
  const commercial = env.SPATIUM_COMMERCIAL_AUTOMATION_ENABLED;
  const environment = env.SPATIUM_ENVIRONMENT ?? env.VIE_ENVIRONMENT ?? "development";
  return {
    collection: { enabled: mode !== "safe", detail: "VIE_MODE=" + mode },
    telegram_delivery: telegram,
    publication: { enabled: env.VIE_PUBLICATION_ENABLED === "true", detail: "VIE_PUBLICATION_ENABLED=" + (env.VIE_PUBLICATION_ENABLED ?? "unset") },
    // Commercial automation (trials, offers, invoices) is part of the payments capability.
    payments: { enabled: on(payments) || on(commercial), detail: "SPATIUM_PAYMENTS_ENABLED=" + (payments ?? "unset") + ", SPATIUM_COMMERCIAL_AUTOMATION_ENABLED=" + (commercial ?? "unset") + " (Telegram Stars one-time invoices and trials are implemented in apps/product; recurring subscriptions are disabled in code)" },
    deployment: { enabled: environment === "production", detail: "SPATIUM_ENVIRONMENT=" + environment }
  };
}

const NO_AUTH: Record<Capability, ApprovalRecord | null> = { collection: null, telegram_delivery: null, publication: null, payments: null, deployment: null };

/** Evidence available without a database: tracked configuration, code registries, environment and the filesystem. */
export function repositoryEvidence(options: { readonly root: string; readonly env: Env }): ReadinessEvidence {
  const { root, env } = options;
  const refs: EvidenceRef[] = [];
  const register = loadJson<{ registerVersion: string; sources: RegisterSource[] }>(root, CONFIG_FILES.rightsRegister, "rights_register", v => v.registerVersion ?? null);
  const costs = loadJson<{ registerVersion: string; sources: { item: string; venues: string[]; status: string }[] }>(root, CONFIG_FILES.costRegister, "cost_register", v => v.registerVersion ?? null);
  const protocolFile = loadJson<S05Protocol>(root, CONFIG_FILES.s05Protocol, "s05_protocol", v => v.protocolId ?? null);
  const baselineFile = loadJson<BaselinePolicyDocument>(root, CONFIG_FILES.baselinePolicy, "vie001_baseline_policy", v => v.version ?? null);
  const contractFile = loadJson<ProductContract>(root, CONFIG_FILES.productContract, "product_contract", v => v.version ?? null);
  refs.push(register.ref, costs.ref, protocolFile.ref, baselineFile.ref, contractFile.ref);

  let protocol: ReadinessEvidence["validation"]["protocol"] = null;
  if (protocolFile.value !== null) {
    const p = protocolFile.value;
    let hash: string | null = null;
    let error: string | null = null;
    try { validateProtocol(p); hash = protocolHash(p); } catch (e) { error = e instanceof Error ? e.message : String(e); }
    protocol = { protocolId: String(p.protocolId), status: String(p.status), hash, error, instruments: Array.isArray(p.instruments) ? p.instruments : [], timeframe: String(p.timeframe),
      allowedDataClasses: Array.isArray(p.dataRequirements?.allowedDataClasses) ? p.dataRequirements.allowedDataClasses : [] };
  }
  let baseline: ReadinessEvidence["researchPolicy"]["baseline"] = null;
  if (baselineFile.value !== null) {
    const b = baselineFile.value;
    let hash: string;
    try { hash = baselinePolicyHash(b); } catch { hash = hashObject(b); }
    baseline = { version: String(b.version), status: String(b.status), hasApproval: b.approval !== null && typeof b.approval === "object", hash };
  }
  const contract = contractFile.value;
  const contractProblems = contract === null ? (contractFile.ref.version === "unparseable" ? ["contract is not valid JSON"] : []) : validateProductContract(contract);
  const files: Record<string, { exists: boolean; sha256: string | null }> = {};
  for (const k of Array.isArray(contract?.components) ? contract!.components : []) {
    for (const f of [...(k.modules ?? []), ...(k.tests ?? [])]) {
      const full = path.join(root, f);
      const exists = !f.includes("..") && existsSync(full);
      files[f] = { exists, sha256: exists ? sha256(readFileSync(full)) : null };
      refs.push({ id: "file:" + f, source: "filesystem", ref: f, version: null, hash: files[f]!.sha256, observedAt: null });
    }
  }
  const registryHash = featureRegistryHash();
  const anomaly = proposedAnomalyPolicy();
  refs.push({ id: "vie006_feature_registry", source: "code", ref: "@vie-mavi/features FEATURE_DEFINITIONS", version: null, hash: registryHash, observedAt: null });
  refs.push({ id: "vie006_anomaly_policy", source: "code", ref: "@vie-mavi/features proposedAnomalyPolicy", version: anomaly.version, hash: anomalyPolicyHash(anomaly), observedAt: null });

  const capabilities = environmentCapabilities(env);
  const backupCfg = backupConfigFromEnv(env);
  const backupState = backupReadiness(backupCfg);
  const environment = env.SPATIUM_ENVIRONMENT ?? env.VIE_ENVIRONMENT ?? "development";
  refs.push({ id: "environment_flags", source: "environment", ref: "process environment (values of secrets are never read into the report)", version: null,
    hash: hashObject({ capabilities, environment, backup: backupState.reasons }), observedAt: null });

  return {
    origin: "repository",
    mode: "offline",
    profile: RELEASE_PROFILE_V1,
    refs,
    rights: register.value === null ? null : { source: "register_file", territory: null, snapshots: registerSnapshots(register.value) },
    instruments: { mappings: null, allowlistApproval: null },
    feed: { reports: null, nonFixtureAggregates: null, thresholdApproval: null },
    researchPolicy: {
      baseline,
      storedBaselines: null,
      featureRegistry: { hash: registryHash, definitions: FEATURE_DEFINITIONS.map(d => ({ featureId: d.featureId, version: d.version, hash: featureDefinitionHash(d), parameterStatus: d.parameterStatus })) },
      storedFeatureHashes: null,
      anomalyPolicy: { version: anomaly.version, hash: anomalyPolicyHash(anomaly), status: anomaly.status },
      storedAnomalyPolicies: null,
      thresholdApproval: null
    },
    validation: {
      protocol,
      coverage: null,
      costRegister: costs.value === null ? null : { version: String(costs.value.registerVersion), hash: costs.ref.hash!, items: (costs.value.sources ?? []).map(s => ({ item: s.item, venues: s.venues, status: s.status })) },
      oosEvaluations: null,
      resultsAcceptance: null
    },
    operations: {
      environment,
      schema: null,
      backupConfig: { ready: backupState.ready, reasons: backupState.reasons, maxAgeHours: backupCfg.maxAgeHours, retentionDays: backupCfg.retentionDays },
      backup: null,
      retention: null,
      kmsApproval: null,
      rpoRtoApproval: null
    },
    product: { contract, contractHash: contract === null ? null : productContractHash(contract), contractProblems, files, deviceTestEvidence: null },
    security: { securityReview: null, publicationAuth: env.VIE_PUBLICATION_ENABLED === "true" ? (env.VIE_PUBLICATION_AUTH ?? "database_viewer_grants") : null },
    authorization: { capabilities, authorizations: NO_AUTH, lifecycleAcceptance: null, approvedBenchmarkPolicies: null }
  };
}

/** Minimal query-only view of a transaction client; repository write paths (withTransaction) are refused. */
function readOnlyView(client: { query: Database["query"] }): Database {
  return {
    query: client.query.bind(client),
    withTransaction: () => { throw new Error("release readiness is read-only"); }
  } as unknown as Database;
}

const ms = (d: Date | string | null | undefined): number | null => (d === null || d === undefined ? null : new Date(d).getTime());

/**
 * Repository evidence plus PostgreSQL evidence, read inside one READ ONLY
 * transaction (any write raises SQLSTATE 25006 and aborts the evaluation).
 */
export async function databaseEvidence(db: Database, options: { readonly root: string; readonly env: Env; readonly migrationsDir: string }): Promise<ReadinessEvidence> {
  const base = repositoryEvidence(options);
  const migrations = await loadMigrationFiles(options.migrationsDir);
  return db.withTransaction(async client => {
    await client.query("SET TRANSACTION READ ONLY");
    const ro = readOnlyView(client as unknown as { query: Database["query"] });
    const q = async <R extends Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<R[]> => (await ro.query<R>(sql, values)).rows;

    const schema = await validateSchema(ro, migrations);
    const rightsRepo = new RightsRepository(ro);
    const snapshots = await rightsRepo.sourceSnapshots();
    const territory = await rightsRepo.currentTerritory();
    const mappings: MappingEvidence[] = (await new RegistryRepository(ro).list()).map(m => ({
      mappingId: m.mappingId, venue: m.venue, productType: m.productType, symbol: m.venueInstrumentId, lifecycleState: m.lifecycleState,
      approvedAtMs: m.approvedAtMs ?? null, metadataCheckedAtMs: m.metadataCheckedAtMs ?? null
    }));

    const feedRows = await q<{ report_date: string; report_hash: string; report: { mappings?: Record<string, unknown>[] } }>(
      "SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, report_hash, report FROM vie.feed_quality_daily WHERE report_date >= (SELECT max(report_date) - 6 FROM vie.feed_quality_daily) ORDER BY report_date, report_hash");
    const reports: FeedReportEvidence[] = [];
    for (const r of feedRows) for (const m of r.report.mappings ?? []) {
      reports.push({ mapping: String(m["mapping"]), reportDate: r.report_date, reportHash: r.report_hash, status: m["status"] === "observed" ? "observed" : "not_observed",
        reason: typeof m["reason"] === "string" ? m["reason"] : null, minuteWindows: Number(m["minuteWindows"] ?? 0), invalidWindows: Number(m["invalidWindows"] ?? 0),
        missingWindows: Number(m["missingWindows"] ?? 1440), gaps: Number(m["gaps"] ?? 0), unrecoverableGaps: Number(m["unrecoverableGaps"] ?? 0) });
    }
    const aggregates: Record<string, number> = {};
    for (const r of await q<{ k: string; n: string }>(
      `SELECT m.venue || ':' || m.product_type || ':' || m.venue_instrument_id AS k, count(a.*)::text AS n
         FROM vie.venue_instrument_mappings m LEFT JOIN vie.market_aggregates_1m a
           ON a.mapping_id = m.mapping_id AND a.provenance = 'trade_derived' AND NOT a.adapter_versions::text LIKE '%fixture%'
        GROUP BY 1 ORDER BY 1`)) aggregates[r.k] = (aggregates[r.k] ?? 0) + Number(r.n);

    const storedBaselines = (await q<{ policy_version: string; status: string; purpose: string; has_approval: boolean; policy_hash: string }>(
      "SELECT policy_version, status, purpose, approval IS NOT NULL AS has_approval, policy_hash FROM vie.baseline_policies ORDER BY policy_version"))
      .map(r => ({ version: r.policy_version, status: r.status, purpose: r.purpose, hasApproval: r.has_approval, hash: r.policy_hash }));
    const storedFeatureHashes = (await q<{ definition_hash: string }>("SELECT definition_hash FROM vie.feature_definitions ORDER BY definition_hash")).map(r => r.definition_hash);
    const storedAnomalyPolicies = (await q<{ policy_hash: string; status: string }>("SELECT policy_hash, status FROM vie.anomaly_policies ORDER BY policy_hash")).map(r => ({ hash: r.policy_hash, status: r.status }));

    const coverage: CoverageEvidence[] = (await q<{ venue: string; product_type: string; symbol: string; timeframe: string; source_kind: string; integrity_status: string; data_class: string; as_of: Date; report_hash: string }>(
      `SELECT DISTINCT ON (r.series_id) s.venue, s.product_type, s.symbol, s.timeframe, s.source_kind, r.integrity_status, r.data_class, r.as_of, r.report_hash
         FROM vie.candle_coverage_reports r JOIN vie.candle_series s ON s.series_id = r.series_id
        ORDER BY r.series_id, r.as_of DESC, r.report_hash`))
      .map(r => ({ venue: r.venue, productType: r.product_type, symbol: r.symbol, timeframe: r.timeframe, sourceKind: r.source_kind, integrityStatus: r.integrity_status,
        dataClass: r.data_class, asOfMs: r.as_of.getTime(), reportHash: r.report_hash }));

    const oosEvaluations = (await q<{ protocol_hash: string; venue: string; product_type: string; symbol: string; timeframe: string }>(
      `SELECT o.protocol_hash, s.venue, s.product_type, s.symbol, s.timeframe FROM vie.protocol_oos_evaluations o JOIN vie.candle_series s ON s.series_id = o.series_id
        ORDER BY o.protocol_hash, s.venue, s.product_type, s.symbol, s.timeframe`))
      .map(r => ({ protocolHash: r.protocol_hash, venue: r.venue, productType: r.product_type, symbol: r.symbol, timeframe: r.timeframe }));
    const status = await new BackupRepository(ro).status();
    // Only production-class backups and restore drills on them count; test_only manifests never satisfy durability.
    const prod = (await q<{ last_verified: Date | null; last_restore: Date | null; last_restore_result: string | null }>(
      `SELECT (SELECT max(created_at) FROM vie.backup_manifests WHERE status = 'verified' AND record_class = 'production') AS last_verified,
              (SELECT max(t.ended_at) FROM vie.restore_tests t JOIN vie.backup_manifests m ON m.backup_id = t.backup_id WHERE m.record_class = 'production') AS last_restore,
              (SELECT t.result FROM vie.restore_tests t JOIN vie.backup_manifests m ON m.backup_id = t.backup_id WHERE m.record_class = 'production'
                ORDER BY t.ended_at DESC, t.restore_test_id DESC LIMIT 1) AS last_restore_result`))[0]!;
    const retention = (await new RetentionRepository(ro).policies()).map(r => ({ policyId: String(r["policy_id"]), version: String(r["policy_version"]), purpose: String(r["purpose"]), status: String(r["status"]) }));
    const approvedBenchmarks = Number((await q<{ n: string }>("SELECT count(*)::text AS n FROM vie.benchmark_policies WHERE status = 'approved'"))[0]?.n ?? 0);
    const active = (await q<{ mappings: string; series: string }>(
      "SELECT (SELECT count(*) FROM vie.venue_instrument_mappings WHERE lifecycle_state = 'active')::text AS mappings, (SELECT count(*) FROM vie.candle_series WHERE collection_enabled)::text AS series"))[0]!;
    const activeMappings = Number(active.mappings);
    const collectingSeries = Number(active.series);
    const envCollection = base.authorization.capabilities.collection;
    const collection = { enabled: envCollection.enabled || activeMappings > 0 || collectingSeries > 0,
      detail: envCollection.detail + ", active mappings=" + activeMappings + ", collecting candle series=" + collectingSeries };

    const dbRef = (id: string, ref: string, payload: unknown): EvidenceRef => ({ id, source: "database", ref, version: null, hash: hashObject(payload), observedAt: null });
    const refs: EvidenceRef[] = [...base.refs,
      dbRef("db:schema", "vie.schema_migrations", schema),
      dbRef("db:entitlements", "vie.provider_entitlements", { territory, snapshots }),
      dbRef("db:mappings", "vie.venue_instrument_mappings", mappings),
      dbRef("db:feed_quality", "vie.feed_quality_daily", feedRows.map(r => r.report_hash)),
      dbRef("db:aggregates", "vie.market_aggregates_1m", aggregates),
      dbRef("db:research_policy", "vie.baseline_policies, vie.feature_definitions, vie.anomaly_policies", { storedBaselines, storedFeatureHashes, storedAnomalyPolicies }),
      dbRef("db:coverage", "vie.candle_coverage_reports", coverage.map(c => c.reportHash)),
      dbRef("db:oos", "vie.protocol_oos_evaluations", oosEvaluations),
      dbRef("db:operations", "vie.backup_manifests, vie.restore_tests, vie.backup_jobs, vie.retention_policies", { status: { ...status, backupAgeMs: null }, production: prod, retention }),
      dbRef("db:authorization", "vie.benchmark_policies, collection state", { approvedBenchmarks, activeMappings, collectingSeries })
    ];
    return {
      ...base,
      origin: "database",
      mode: "database",
      refs,
      rights: { source: "database", territory, snapshots },
      instruments: { ...base.instruments, mappings },
      feed: { ...base.feed, reports, nonFixtureAggregates: aggregates },
      researchPolicy: { ...base.researchPolicy, storedBaselines, storedFeatureHashes, storedAnomalyPolicies },
      validation: { ...base.validation, coverage, oosEvaluations },
      operations: {
        ...base.operations,
        schema: { status: schema.status, problems: schema.status === "ok" ? [] : schema.problems },
        backup: { lastVerifiedBackupAtMs: ms(prod.last_verified), failedJobs: Number(status["failedJobs"] ?? 0),
          lastRestoreTestAtMs: ms(prod.last_restore), lastRestoreTestResult: prod.last_restore_result },
        retention
      },
      authorization: { ...base.authorization, capabilities: { ...base.authorization.capabilities, collection }, approvedBenchmarkPolicies: approvedBenchmarks }
    };
  });
}

// ---------------------------------------------------------------------------
// Built-in deterministic fixtures (labelled; always capped at fixture_only)
// ---------------------------------------------------------------------------
export type FixtureScenario = "partial" | "qualified";
export const FIXTURE_SCENARIOS: readonly FixtureScenario[] = ["partial", "qualified"];
export const FIXTURE_NOW_MS = Date.parse("2027-06-01T12:00:00.000Z");

const FIXTURE_APPROVAL: ApprovalRecord = { approvedBy: "fixture-owner", approvedAt: "2027-05-01T00:00:00.000Z", evidenceRef: "fixture://not-a-real-approval" };

/**
 * A synthetic "everything satisfied" evidence set, derived from the real
 * repository evidence so versions and hashes stay current. Used to prove that
 * the evaluator can reach every target state, and that fixtures never pass.
 */
export function fixtureEvidence(scenario: FixtureScenario, base: ReadinessEvidence): ReadinessEvidence {
  const now = FIXTURE_NOW_MS;
  const profile = { ...base.profile, status: "approved" as const };
  const snapshots: SourceRightsSnapshot[] = [];
  for (const venue of profile.venues) for (const productType of profile.productTypes) {
    for (const [dataset, purpose] of [["klines", "private_historical_research"], ["klines", "private_forward_research"], ["trades", "private_forward_research"]] as const) {
      snapshots.push({ provider: venue, venue, productType, dataset, accessChannel: "public_rest", purpose, rightsStatus: "approved", serviceMonitoringPermission: "permitted",
        writtenClarificationEvidence: "fixture://clarification", reviewDueAtMs: now + 90 * 86_400_000, expiresAtMs: null });
    }
  }
  const mappings: MappingEvidence[] = [];
  const reports: FeedReportEvidence[] = [];
  const aggregates: Record<string, number> = {};
  const coverage: CoverageEvidence[] = [];
  for (const venue of profile.venues) for (const productType of profile.productTypes) for (const symbol of profile.symbols) {
    const key = venue + ":" + productType + ":" + symbol;
    mappings.push({ mappingId: "fixture-" + key, venue, productType, symbol, lifecycleState: "active", approvedAtMs: now - 30 * 86_400_000, metadataCheckedAtMs: now - 3_600_000 });
    reports.push({ mapping: key, reportDate: "2027-05-31", reportHash: hashObject({ fixture: key }), status: "observed", reason: null, minuteWindows: 1440, invalidWindows: 0, missingWindows: 0, gaps: 0, unrecoverableGaps: 0 });
    aggregates[key] = 1440 * 30;
    coverage.push({ venue, productType, symbol, timeframe: base.validation.protocol?.timeframe ?? "1d", sourceKind: "exchange_rest", integrityStatus: "pass", dataClass: "exchange", asOfMs: now - 3_600_000, reportHash: hashObject({ coverage: key }) });
  }
  const contract = base.product.contract === null ? null : {
    ...base.product.contract,
    status: "approved",
    approval: FIXTURE_APPROVAL,
    components: base.product.contract.components.map(k => ({ ...k, modules: ["test/fixtures/readiness/" + k.id + ".ts"], tests: ["test/fixtures/readiness/" + k.id + ".test.ts"] }))
  } as ProductContract;
  const files: Record<string, { exists: boolean; sha256: string | null }> = {};
  for (const k of contract?.components ?? []) for (const f of [...k.modules, ...k.tests]) files[f] = { exists: true, sha256: hashObject(f) };
  const approvedBaseline = base.researchPolicy.baseline === null ? null : { ...base.researchPolicy.baseline, status: "approved", hasApproval: true };
  const fullyQualified: ReadinessEvidence = {
    ...base,
    origin: "fixture",
    mode: "offline",
    profile,
    refs: [...base.refs, { id: "fixture:" + scenario, source: "fixture", ref: "built-in deterministic fixture " + scenario, version: null, hash: null, observedAt: null }],
    rights: { source: "database", territory: "ZZ", snapshots },
    instruments: { mappings, allowlistApproval: FIXTURE_APPROVAL },
    feed: { reports, nonFixtureAggregates: aggregates, thresholdApproval: FIXTURE_APPROVAL },
    researchPolicy: {
      ...base.researchPolicy,
      baseline: approvedBaseline,
      storedBaselines: approvedBaseline === null ? [] : [{ version: approvedBaseline.version, status: "approved", purpose: "production_candidate", hasApproval: true, hash: approvedBaseline.hash }],
      featureRegistry: { ...base.researchPolicy.featureRegistry, definitions: base.researchPolicy.featureRegistry.definitions.map(d => ({ ...d, parameterStatus: "approved" })) },
      storedFeatureHashes: base.researchPolicy.featureRegistry.definitions.map(d => d.hash),
      anomalyPolicy: { ...base.researchPolicy.anomalyPolicy, status: "approved" },
      storedAnomalyPolicies: [{ hash: base.researchPolicy.anomalyPolicy.hash, status: "approved" }],
      thresholdApproval: FIXTURE_APPROVAL
    },
    validation: {
      protocol: base.validation.protocol,
      coverage,
      costRegister: base.validation.costRegister === null ? null : { ...base.validation.costRegister, items: base.validation.costRegister.items.map(i => ({ ...i, status: "approved" })) },
      oosEvaluations: coverage.map(c => ({ protocolHash: base.validation.protocol?.hash ?? "", venue: c.venue, productType: c.productType, symbol: c.symbol, timeframe: c.timeframe })),
      resultsAcceptance: FIXTURE_APPROVAL
    },
    operations: {
      environment: "production",
      schema: { status: "ok", problems: [] },
      backupConfig: { ready: true, reasons: [], maxAgeHours: 26, retentionDays: 14 },
      backup: { lastVerifiedBackupAtMs: now - 6 * 3_600_000, failedJobs: 0, lastRestoreTestAtMs: now - 3 * 3_600_000, lastRestoreTestResult: "passed" },
      retention: [{ policyId: "fixture-retention", version: "v1", purpose: "official", status: "approved" }],
      kmsApproval: FIXTURE_APPROVAL,
      rpoRtoApproval: FIXTURE_APPROVAL
    },
    product: { contract, contractHash: contract === null ? null : productContractHash(contract), contractProblems: contract === null ? [] : validateProductContract(contract), files, deviceTestEvidence: FIXTURE_APPROVAL },
    security: { securityReview: FIXTURE_APPROVAL, publicationAuth: "database_viewer_grants" },
    authorization: {
      capabilities: { collection: { enabled: true, detail: "fixture" }, telegram_delivery: { enabled: true, detail: "fixture" }, publication: { enabled: true, detail: "fixture" },
        payments: { enabled: false, detail: "fixture" }, deployment: { enabled: true, detail: "fixture" } },
      authorizations: { collection: FIXTURE_APPROVAL, telegram_delivery: FIXTURE_APPROVAL, publication: FIXTURE_APPROVAL, payments: null, deployment: FIXTURE_APPROVAL },
      lifecycleAcceptance: FIXTURE_APPROVAL,
      approvedBenchmarkPolicies: 1
    }
  };
  if (scenario === "qualified") return fullyQualified;
  // partial: data and policy satisfied; operations, product and authorization incomplete.
  return {
    ...fullyQualified,
    operations: { ...fullyQualified.operations, rpoRtoApproval: null, backup: { ...fullyQualified.operations.backup!, lastRestoreTestResult: "failed" } },
    product: { ...base.product },
    security: { securityReview: null, publicationAuth: null },
    authorization: { ...fullyQualified.authorization, authorizations: { ...fullyQualified.authorization.authorizations, payments: null, publication: null } }
  };
}
