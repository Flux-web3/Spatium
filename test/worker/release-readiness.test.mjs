import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { validateProductContract, productContractHash } from "../../apps/worker/dist/readiness/contract.js";
import { evaluateReadiness, readinessJson, renderReadinessText } from "../../apps/worker/dist/readiness/engine.js";
import { FIXTURE_NOW_MS, environmentCapabilities, fixtureEvidence, registerSnapshots, repositoryEvidence } from "../../apps/worker/dist/readiness/evidence.js";
import { READINESS_EXIT, isOfflineReadinessCommand, runOfflineReadiness } from "../../apps/worker/dist/readiness/cli.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAFE_ENV = Object.freeze({});
const NOW = FIXTURE_NOW_MS;
const H = 3_600_000;

const contract = () => JSON.parse(readFileSync(path.join(ROOT, "config/spatium-product-contract.v1.json"), "utf8"));
const base = () => repositoryEvidence({ root: ROOT, env: SAFE_ENV });
/** Qualified evidence presented as if it came from a database: the only way to see every gate reachable. Never produced by a real collector. */
const reachable = () => ({ ...fixtureEvidence("qualified", base()), origin: "database", mode: "database" });
const evaluate = (e, nowMs = NOW) => evaluateReadiness(e, { nowMs });
const gate = (r, id) => r.gates.find(g => g.id === id);
const codes = r => new Set(r.blockers.map(b => b.code));
const sink = () => { const o = { out: "", err: "" }; return { o, io: { stdout: s => { o.out += s; }, stderr: s => { o.err += s; } } }; };

function expectBlocker(e, gateId, code, { kind, critical = false, nowMs = NOW } = {}) {
  const r = evaluate(e, nowMs);
  const b = r.blockers.find(x => x.code === code);
  assert.ok(b, "expected blocker " + code + "; got " + [...codes(r)].join(", "));
  assert.equal(b.gate, gateId);
  if (kind !== undefined) assert.equal(b.kind, kind);
  assert.equal(b.critical, critical, code + " critical flag");
  assert.equal(gate(r, gateId).green, false);
  assert.equal(r.releaseReady, false);
  assert.equal(r.verdict, "NOT_READY");
  return r;
}

// ---------------------------------------------------------------------------
// Product contract
// ---------------------------------------------------------------------------
test("[R01] the tracked product contract is valid, proposed and fail-closed (all release flags and payment providers default off)", () => {
  const c = contract();
  assert.deepEqual(validateProductContract(c), []);
  assert.equal(c.status, "proposed");
  assert.equal(c.approval, null);
  assert.equal(c.subscription.commercialTerms.status, "authorized");
  const on = c.flags.filter(f => f.default === true).map(f => f.id).sort();
  assert.deepEqual(on, []);
  assert.equal(c.flags.find(f => f.id === "payments.enabled").default, false);
  assert.equal(c.flags.find(f => f.id === "commercial.automation.enabled").default, false);
  assert.equal(c.flags.find(f => f.id === "product.enabled").default, false, "the product itself stays off until release is authorized");
  assert.equal(c.flags.find(f => f.id === "subscriptions.recurring.enabled").default, false);
  assert.ok(c.features.every(f => f.defaultEnabled === false));
  assert.ok(c.features.every(f => f.requiresFlags.includes("product.enabled")), "every feature is inert while product.enabled is false");
  assert.deepEqual(c.paymentProviders.map(p => [p.id, p.status]), [["telegram_stars", "disabled"], ["fake_provider", "test_only"]]);
  for (const id of ["signals.active.view", "analytics.breakdown.view"]) {
    assert.ok(c.features.find(f => f.id === id)?.tiers.includes("free"), id + " is available to Free during the current launch");
  }
  assert.ok(c.tiers.some(t => !t.paid), "free tier");
  assert.equal(c.telegram.initData.trustInitDataUnsafe, false);
  for (const ex of ["private exchange-account connections", "personal position synchronization", "order execution", "withdrawals"]) assert.ok(c.scope.excluded.includes(ex));
  assert.match(productContractHash(c), /^[0-9a-f]{64}$/u);
});

const syntheticAdmin = () => ({ id: "admin.synthetic.create", method: "POST", path: "/api/app/v1/admin/synthetic", auth: "session_step_up", roles: ["admin", "owner"], rateLimit: "admin", request: null, response: null, audit: true });

const mutations = [
  ["flag defaulting to true", c => { c.flags[0].default = true; }, /must default to false/u],
  ["product.enabled defaulting to true", c => { c.flags.find(f => f.id === "product.enabled").default = true; }, /product\.enabled must default to false/u],
  ["recurring subscriptions flag defaulting to true", c => { c.flags.find(f => f.id === "subscriptions.recurring.enabled").default = true; }, /subscriptions\.recurring\.enabled must default to false/u],
  ["payments flag defaulting on during Free launch", c => { c.flags.find(f => f.id === "payments.enabled").default = true; }, /flag payments\.enabled must default to false/u],
  ["commercial automation flag defaulting on during Free launch", c => { c.flags.find(f => f.id === "commercial.automation.enabled").default = true; }, /flag commercial\.automation\.enabled must default to false/u],
  ["payment provider enabled during Free launch", c => { c.paymentProviders.find(p => p.id === "telegram_stars").status = "enabled"; }, /telegram_stars must remain disabled or test-only until the owner separately authorizes commercial release/u],
  ["enabled fake provider", c => { c.paymentProviders.find(p => p.id === "fake_provider").status = "enabled"; }, /payment provider fake_provider must remain disabled or test-only/u],
  ["feature defaulting to enabled", c => { c.features[0].defaultEnabled = true; }, /default-deny/u],
  ["unauthenticated non-health endpoint", c => { c.endpoints.find(e => e.id === "me.get").auth = "none"; }, /me\.get/u],
  ["initDataUnsafe trusted", c => { c.telegram.initData.trustInitDataUnsafe = true; }, /initDataUnsafe/u],
  ["initData validation other than HMAC", c => { c.telegram.initData.validation = "none"; }, /HMAC-SHA256/u],
  ["stale initData window", c => { c.telegram.initData.sessionMaxAgeSeconds = 86_400; }, /freshness/u],
  ["missing webhook secret header", c => { c.telegram.webhook.secretHeader = "X-Other"; }, /secret-token header/u],
  // The admin panel is its own website since Stage 12, so the contract lists no /admin/ API endpoint; the rules
  // that guard such endpoints are exercised with a synthetic one.
  ["admin mutation without step-up", c => { c.endpoints.push({ ...syntheticAdmin(), auth: "session" }); }, /admin\.synthetic\.create/u],
  ["admin endpoint open to users", c => { c.endpoints.push({ ...syntheticAdmin(), roles: ["admin", "owner", "user"] }); }, /admin\.synthetic\.create/u],
  ["unaudited mutation", c => { c.endpoints.find(e => e.id === "access.coupon.redeem").audit = false; }, /audit/u],
  ["screen without offline state", c => { c.screens[0].states = c.screens[0].states.filter(s => s !== "offline"); }, /offline/u],
  ["Stars period other than 30 days", c => { c.paymentProviders.find(p => p.id === "telegram_stars").subscriptionPeriodSeconds = 86_400; }, /2592000|period/u],
  ["live payment provider status", c => { c.paymentProviders.find(p => p.id === "telegram_stars").status = "live"; }, /telegram_stars/u],
  ["no free tier", c => { for (const t of c.tiers) t.paid = true; }, /free tier/u],
  ["dropped exchange-account exclusion", c => { c.scope.excluded = c.scope.excluded.filter(x => x !== "order execution"); }, /order execution/u],
  ["approved without approval record", c => { c.status = "approved"; }, /approval record/u],
  ["purchase not behind payments flag", c => { const f = c.features.find(x => x.id === "payments.purchase"); f.requiresFlags = f.requiresFlags.filter(x => x !== "payments.enabled"); }, /payments\.enabled/u],
  ["transition out of a terminal state", c => { c.subscription.transitions.push({ from: "revoked", to: "active", trigger: "x" }); }, /terminal/u],
  ["component path escaping the repository", c => { c.components[0].modules = ["apps/../../etc/passwd"]; }, /invalid path/u],
  ["acceptance criterion without threshold", c => { c.acceptance[0].threshold = ""; }, /threshold|AC-/u]
];
for (const [name, mutate, pattern] of mutations) {
  test("[R02] contract validation rejects: " + name, () => {
    const c = contract();
    mutate(c);
    const problems = validateProductContract(c);
    assert.ok(problems.some(p => pattern.test(p)), name + " -> " + JSON.stringify(problems));
  });
}

test("[R03] an invalid contract is a critical mismatch in gates 7 and 8", () => {
  const e = reachable();
  const c = { ...e.product.contract, flags: e.product.contract.flags.map((f, i) => i === 0 ? { ...f, default: true } : f) };
  const r = evaluate({ ...e, product: { ...e.product, contract: c, contractProblems: validateProductContract(c) } });
  for (const id of ["product_implementation", "security_and_entitlements"]) {
    const b = gate(r, id).blockers.find(x => x.code === "product_contract_invalid");
    assert.ok(b && b.critical && b.kind === "mismatch");
    assert.equal(gate(r, id).state, "evidence_missing");
  }
});

// ---------------------------------------------------------------------------
// Evaluator reachability, fixtures and the real repository state
// ---------------------------------------------------------------------------
test("[R04] every gate is reachable: fully satisfied non-fixture evidence is READY (exit 0 semantics)", () => {
  const r = evaluate(reachable());
  assert.deepEqual(r.blockers, []);
  assert.equal(r.summary.green, 9);
  assert.ok(r.gates.every(g => g.green && g.state === g.targetState));
  assert.equal(r.releaseReady, true);
  assert.equal(r.verdict, "READY");
});

test("[R05] payments are not required for release: disabled and unauthorized payments raise no blocker", () => {
  const e = reachable();
  assert.equal(e.authorization.authorizations.payments, null);
  assert.equal(e.authorization.capabilities.payments.enabled, false);
  assert.equal(evaluate(e).releaseReady, true);
});

test("[R06] the qualified fixture reaches every target but stays fixture_only and never passes", () => {
  const r = evaluate(fixtureEvidence("qualified", base()));
  assert.ok(r.gates.every(g => g.state === "fixture_only" && !g.green), JSON.stringify(r.gates.map(g => [g.id, g.state])));
  assert.ok(r.gates.every(g => g.blockers.length === 1 && g.blockers[0].code === "fixture_evidence_only"));
  assert.equal(r.releaseReady, false);
  assert.equal(r.evaluation.evidenceOrigin, "fixture");
});

test("[R07] the partial fixture reports several independent blockers across gates", () => {
  const r = evaluate(fixtureEvidence("partial", base()));
  assert.equal(r.releaseReady, false);
  for (const id of ["data_rights", "instrument_eligibility", "feed_qualification", "research_policy", "research_validation"]) assert.equal(gate(r, id).state, "fixture_only", id);
  for (const id of ["operational_durability", "product_implementation", "security_and_entitlements", "release_authorization"]) assert.equal(gate(r, id).state, "blocked", id);
  const c = codes(r);
  for (const code of ["rpo_rto_not_approved", "restore_test_failed", "security_review_missing", "publication_enabled_without_authorization", "component_not_implemented", "product_contract_not_owner_approved"]) assert.ok(c.has(code), code);
  assert.ok(!c.has("payments_not_authorized"));
});

test("[R08] the real repository state fails closed on every gate with the open owner decisions as blockers", () => {
  const r = evaluate(base(), Date.parse("2026-12-07T00:00:00Z"));
  assert.equal(r.releaseReady, false);
  assert.equal(r.summary.green, 0);
  assert.equal(r.evaluation.status, "completed");
  assert.ok(r.gates.every(g => g.state === "blocked"));
  const c = codes(r);
  for (const code of ["rights_not_approved", "operating_territory_not_recorded", "instrument_allowlist_not_owner_approved", "feed_quality_thresholds_not_approved", "vie001_policy_provisional",
    "vie006_feature_parameters_provisional", "cost_evidence_not_approved", "stage9_results_not_accepted", "offsite_backup_and_kms_not_approved", "rpo_rto_not_approved",
    "product_contract_not_owner_approved", "component_not_implemented", "security_review_missing", "signal_lifecycle_not_accepted", "release_scope_not_approved"]) assert.ok(c.has(code), code);
  // Offline means database evidence is missing, not satisfied.
  for (const code of ["mapping_evidence_unavailable", "feed_evidence_unavailable", "coverage_evidence_unavailable", "oos_evaluations_unavailable", "backup_evidence_unavailable", "schema_unverified"]) assert.ok(c.has(code), code);
  // Every blocker names the evidence that would clear it and links an issue.
  assert.ok(r.blockers.every(b => b.evidenceNeeded.length > 0 && b.issues.length > 0));
  // Stage 10: product and security components declare existing modules and tests ("tested" means the declared
  // test files exist, not that acceptance thresholds are met); the gates stay blocked on owner approval and review.
  assert.equal(gate(r, "product_implementation").implementation.state, "tested");
  assert.equal(gate(r, "security_and_entitlements").implementation.state, "tested");
  for (const id of ["product_implementation", "security_and_entitlements"]) assert.equal(gate(r, id).state, "blocked", id);
  // Monitoring has a health endpoint and delivery status but no alert rules or drills (AC-OPS-02): implemented, not tested.
  assert.equal(gate(r, "operational_durability").implementation.state, "implemented");
  assert.ok(r.blockers.some(b => b.code === "component_not_implemented" && b.scope === "operations.monitoring"));
  assert.ok(!r.blockers.some(b => b.code === "component_files_missing"));
  // Perpetual cost items are evaluated separately from spot.
  assert.ok(r.blockers.some(b => b.code === "cost_evidence_not_approved" && b.scope.includes(":linear_perpetual:funding_history")));
});

// ---------------------------------------------------------------------------
// Gate-level failure states (each mutation of otherwise reachable evidence)
// ---------------------------------------------------------------------------
test("[R09] rights: missing evidence, missing territory and unapproved providers", () => {
  const e = reachable();
  expectBlocker({ ...e, rights: null }, "data_rights", "rights_evidence_unavailable", { kind: "evidence_missing" });
  expectBlocker({ ...e, rights: { ...e.rights, territory: null } }, "data_rights", "operating_territory_not_recorded", { kind: "evidence_missing" });
  const pending = e.rights.snapshots.map(s => s.venue === "bybit" ? { ...s, rightsStatus: "pending_review" } : s);
  const r = expectBlocker({ ...e, rights: { ...e.rights, snapshots: pending } }, "data_rights", "rights_not_approved", { kind: "blocked" });
  assert.ok(r.blockers.filter(b => b.code === "rights_not_approved").every(b => b.scope.startsWith("bybit:")));
  const expired = e.rights.snapshots.map(s => ({ ...s, reviewDueAtMs: NOW - H }));
  expectBlocker({ ...e, rights: { ...e.rights, snapshots: expired } }, "data_rights", "rights_not_approved");
});

test("[R10] a register file claiming approval is refused (approval cannot come from a tracked file)", () => {
  const snaps = registerSnapshots({ sources: [{ provider: "binance", venue: "binance", productType: "spot", dataset: "klines", accessChannel: "public_rest", intendedPurposes: ["private_historical_research"], permissionState: "approved_for_research" }] });
  assert.equal(snaps[0].rightsStatus, "approval_claimed_in_file_unverified");
  assert.equal(snaps[0].reviewDueAtMs, null);
  const e = reachable();
  expectBlocker({ ...e, rights: { source: "register_file", territory: "ZZ", snapshots: snaps } }, "data_rights", "rights_not_approved");
});

test("[R11] instruments: unapproved allowlist, missing, unapproved and stale mappings", () => {
  const e = reachable();
  expectBlocker({ ...e, instruments: { ...e.instruments, allowlistApproval: null } }, "instrument_eligibility", "instrument_allowlist_not_owner_approved", { kind: "blocked" });
  expectBlocker({ ...e, profile: { ...e.profile, status: "provisional" } }, "instrument_eligibility", "instrument_allowlist_not_owner_approved");
  expectBlocker({ ...e, instruments: { ...e.instruments, mappings: null } }, "instrument_eligibility", "mapping_evidence_unavailable", { kind: "evidence_missing" });
  expectBlocker({ ...e, instruments: { ...e.instruments, mappings: e.instruments.mappings.filter(m => m.symbol !== "SOLUSDT") } }, "instrument_eligibility", "mapping_missing", { kind: "evidence_missing" });
  expectBlocker({ ...e, instruments: { ...e.instruments, mappings: e.instruments.mappings.map(m => ({ ...m, lifecycleState: "discovered", approvedAtMs: null })) } }, "instrument_eligibility", "mapping_not_approved", { kind: "blocked" });
  const r = expectBlocker({ ...e, instruments: { ...e.instruments, mappings: e.instruments.mappings.map(m => ({ ...m, metadataCheckedAtMs: NOW - 200 * H })) } }, "instrument_eligibility", "mapping_metadata_stale", { kind: "stale" });
  assert.equal(gate(r, "instrument_eligibility").state, "evidence_missing");
});

test("[R12] feed: thresholds, stale reports, continuity, integrity and fixture-only aggregates", () => {
  const e = reachable();
  expectBlocker({ ...e, feed: { ...e.feed, thresholdApproval: null } }, "feed_qualification", "feed_quality_thresholds_not_approved", { kind: "blocked" });
  expectBlocker({ ...e, feed: { ...e.feed, reports: null } }, "feed_qualification", "feed_evidence_unavailable", { kind: "evidence_missing" });
  expectBlocker(e, "feed_qualification", "feed_report_stale", { kind: "stale", nowMs: NOW + 72 * H });
  expectBlocker({ ...e, feed: { ...e.feed, reports: e.feed.reports.map(x => ({ ...x, gaps: 2, missingWindows: 5 })) } }, "feed_qualification", "feed_continuity_incomplete");
  expectBlocker({ ...e, feed: { ...e.feed, reports: e.feed.reports.map(x => ({ ...x, unrecoverableGaps: 1 })) } }, "feed_qualification", "feed_unrecoverable_gaps");
  expectBlocker({ ...e, feed: { ...e.feed, reports: e.feed.reports.map(x => ({ ...x, invalidWindows: 1 })) } }, "feed_qualification", "feed_aggregation_invalid");
  expectBlocker({ ...e, feed: { ...e.feed, reports: e.feed.reports.map(x => ({ ...x, status: "not_observed", reason: "rights" })) } }, "feed_qualification", "feed_not_observed");
  expectBlocker({ ...e, feed: { ...e.feed, nonFixtureAggregates: {} } }, "feed_qualification", "no_exchange_derived_aggregates", { kind: "evidence_missing" });
  expectBlocker({ ...e, feed: { ...e.feed, reports: [] } }, "feed_qualification", "feed_report_missing");
});

test("[R13] research policy: provisional VIE-001 and VIE-006, hash mismatch and unregistered definitions", () => {
  const e = reachable();
  const rp = e.researchPolicy;
  expectBlocker({ ...e, researchPolicy: { ...rp, baseline: { ...rp.baseline, status: "proposed", hasApproval: false } } }, "research_policy", "vie001_policy_provisional", { kind: "blocked" });
  expectBlocker({ ...e, researchPolicy: { ...rp, storedBaselines: [] } }, "research_policy", "vie001_no_approved_registered_policy");
  expectBlocker({ ...e, researchPolicy: { ...rp, storedBaselines: rp.storedBaselines.map(b => ({ ...b, hash: "0".repeat(64) })) } }, "research_policy", "vie001_policy_hash_mismatch", { kind: "mismatch" });
  expectBlocker({ ...e, researchPolicy: { ...rp, featureRegistry: { ...rp.featureRegistry, definitions: rp.featureRegistry.definitions.map((d, i) => i === 0 ? { ...d, parameterStatus: "provisional" } : d) } } }, "research_policy", "vie006_feature_parameters_provisional");
  expectBlocker({ ...e, researchPolicy: { ...rp, anomalyPolicy: { ...rp.anomalyPolicy, status: "provisional" } } }, "research_policy", "vie006_anomaly_policy_provisional");
  expectBlocker({ ...e, researchPolicy: { ...rp, thresholdApproval: null } }, "research_policy", "vie006_anomaly_policy_provisional");
  expectBlocker({ ...e, researchPolicy: { ...rp, storedFeatureHashes: rp.storedFeatureHashes.slice(1) } }, "research_policy", "vie006_definitions_not_registered", { kind: "mismatch" });
  expectBlocker({ ...e, researchPolicy: { ...rp, storedAnomalyPolicies: null } }, "research_policy", "vie006_registration_unverified", { kind: "evidence_missing" });
});

test("[R14] validation: protocol, real-data history, OOS evaluation, perpetual costs and Stage 9 acceptance", () => {
  const e = reachable();
  const v = e.validation;
  expectBlocker({ ...e, validation: { ...v, protocol: null } }, "research_validation", "s05_protocol_missing");
  expectBlocker({ ...e, validation: { ...v, protocol: { ...v.protocol, error: "bad", hash: null } } }, "research_validation", "s05_protocol_invalid", { kind: "mismatch" });
  expectBlocker({ ...e, validation: { ...v, protocol: { ...v.protocol, status: "draft" } } }, "research_validation", "s05_protocol_not_frozen");
  expectBlocker({ ...e, validation: { ...v, resultsAcceptance: null } }, "research_validation", "stage9_results_not_accepted", { kind: "blocked" });
  expectBlocker({ ...e, validation: { ...v, oosEvaluations: [] } }, "research_validation", "oos_evaluation_missing", { kind: "evidence_missing" });
  expectBlocker({ ...e, validation: { ...v, oosEvaluations: v.oosEvaluations.map(o => ({ ...o, protocolHash: "f".repeat(64) })) } }, "research_validation", "oos_evaluation_missing");
  expectBlocker({ ...e, validation: { ...v, coverage: v.coverage.map(c => ({ ...c, dataClass: "synthetic", sourceKind: "fixture" })) } }, "research_validation", "history_not_real_data");
  expectBlocker({ ...e, validation: { ...v, coverage: v.coverage.map(c => ({ ...c, integrityStatus: "fail" })) } }, "research_validation", "history_integrity_failed");
  expectBlocker({ ...e, validation: { ...v, coverage: [] } }, "research_validation", "qualified_history_missing");
  expectBlocker(e, "research_validation", "coverage_report_stale", { kind: "stale", nowMs: NOW + 400 * H });
  const unapproved = v.costRegister.items.map(i => i.item === "funding_history" ? { ...i, status: "candidate" } : i);
  const r = expectBlocker({ ...e, validation: { ...v, costRegister: { ...v.costRegister, items: unapproved } } }, "research_validation", "cost_evidence_not_approved");
  assert.ok(r.blockers.filter(b => b.code === "cost_evidence_not_approved").every(b => b.scope.includes(":linear_perpetual:funding_history")));
  expectBlocker({ ...e, validation: { ...v, costRegister: { ...v.costRegister, items: v.costRegister.items.filter(i => i.item !== "margin_tiers") } } }, "research_validation", "cost_evidence_missing");
  expectBlocker({ ...e, validation: { ...v, costRegister: null } }, "research_validation", "cost_register_missing");
});

test("[R15] operations: environment, schema, backup, restore, KMS, retention and RPO/RTO", () => {
  const e = reachable();
  const o = e.operations;
  expectBlocker({ ...e, operations: { ...o, environment: "development" } }, "operational_durability", "environment_not_production");
  expectBlocker({ ...e, operations: { ...o, schema: null } }, "operational_durability", "schema_unverified", { kind: "evidence_missing" });
  expectBlocker({ ...e, operations: { ...o, schema: { status: "checksum_mismatch", problems: ["004"] } } }, "operational_durability", "schema_integrity_failed", { critical: true });
  expectBlocker({ ...e, operations: { ...o, backupConfig: { ...o.backupConfig, reasons: ["destination_not_configured"] } } }, "operational_durability", "backup_configuration_incomplete");
  expectBlocker({ ...e, operations: { ...o, kmsApproval: null } }, "operational_durability", "offsite_backup_and_kms_not_approved");
  expectBlocker({ ...e, operations: { ...o, backup: null } }, "operational_durability", "backup_evidence_unavailable", { kind: "evidence_missing" });
  expectBlocker({ ...e, operations: { ...o, backup: { ...o.backup, lastVerifiedBackupAtMs: null } } }, "operational_durability", "no_verified_backup");
  expectBlocker({ ...e, operations: { ...o, backup: { ...o.backup, lastVerifiedBackupAtMs: NOW - 48 * H, lastRestoreTestAtMs: NOW - 47 * H } } }, "operational_durability", "backup_stale", { kind: "stale" });
  expectBlocker({ ...e, operations: { ...o, backup: { ...o.backup, failedJobs: 1 } } }, "operational_durability", "backup_jobs_failed");
  expectBlocker({ ...e, operations: { ...o, backup: { ...o.backup, lastRestoreTestAtMs: null, lastRestoreTestResult: null } } }, "operational_durability", "no_restore_test");
  expectBlocker({ ...e, operations: { ...o, backup: { ...o.backup, lastRestoreTestResult: "failed" } } }, "operational_durability", "restore_test_failed", { kind: "blocked" });
  expectBlocker({ ...e, operations: { ...o, backup: { ...o.backup, lastRestoreTestAtMs: NOW - 30 * 24 * H } } }, "operational_durability", "restore_test_stale", { kind: "stale" });
  expectBlocker({ ...e, operations: { ...o, retention: [] } }, "operational_durability", "retention_policy_not_approved");
  expectBlocker({ ...e, operations: { ...o, retention: null } }, "operational_durability", "retention_evidence_unavailable");
  expectBlocker({ ...e, operations: { ...o, rpoRtoApproval: null } }, "operational_durability", "rpo_rto_not_approved");
});

test("[R16] product and security: unimplemented components, missing files, device matrix, review, test authenticator", () => {
  const e = reachable();
  const files = Object.fromEntries(Object.entries(e.product.files).map(([k, v]) => [k, k.includes("bot.") ? { exists: false, sha256: null } : v]));
  const r = expectBlocker({ ...e, product: { ...e.product, files } }, "product_implementation", "component_not_implemented");
  assert.ok(codes(r).has("component_files_missing"));
  assert.equal(gate(r, "product_implementation").implementation.state, "specified");
  assert.equal(gate(r, "security_and_entitlements").green, true, "bot files do not affect the security gate");
  const testsOnly = Object.fromEntries(Object.entries(e.product.files).map(([k, v]) => [k, k.endsWith(".test.ts") && k.includes("security.") ? { exists: false, sha256: null } : v]));
  const r2 = expectBlocker({ ...e, product: { ...e.product, files: testsOnly } }, "security_and_entitlements", "component_not_implemented");
  assert.equal(gate(r2, "security_and_entitlements").implementation.state, "implemented");
  expectBlocker({ ...e, product: { ...e.product, contract: null, contractHash: null } }, "product_implementation", "product_contract_missing", { kind: "evidence_missing" });
  expectBlocker({ ...e, product: { ...e.product, contract: { ...e.product.contract, status: "proposed", approval: null }, contractProblems: [] } }, "product_implementation", "product_contract_not_owner_approved");
  expectBlocker({ ...e, product: { ...e.product, deviceTestEvidence: null } }, "product_implementation", "device_test_evidence_missing");
  expectBlocker({ ...e, security: { ...e.security, securityReview: null } }, "security_and_entitlements", "security_review_missing");
  expectBlocker({ ...e, security: { ...e.security, publicationAuth: "static_test_token" } }, "security_and_entitlements", "test_authenticator_in_production", { critical: true });
});

test("[R17] authorization: missing authorizations, capabilities enabled without authorization, lifecycle, benchmarks, scope", () => {
  const e = reachable();
  const a = e.authorization;
  for (const cap of ["collection", "telegram_delivery", "publication", "deployment"]) {
    expectBlocker({ ...e, authorization: { ...a, authorizations: { ...a.authorizations, [cap]: null }, capabilities: { ...a.capabilities, [cap]: { enabled: false, detail: "off" } } } }, "release_authorization", cap + "_not_authorized", { kind: "blocked" });
    expectBlocker({ ...e, authorization: { ...a, authorizations: { ...a.authorizations, [cap]: null } } }, "release_authorization", cap + "_enabled_without_authorization", { critical: true });
  }
  expectBlocker({ ...e, authorization: { ...a, capabilities: { ...a.capabilities, payments: { enabled: true, detail: "SPATIUM_PAYMENTS_ENABLED=true" } } } }, "release_authorization", "payments_enabled_without_authorization", { critical: true });
  expectBlocker({ ...e, authorization: { ...a, lifecycleAcceptance: null } }, "release_authorization", "signal_lifecycle_not_accepted");
  expectBlocker({ ...e, authorization: { ...a, approvedBenchmarkPolicies: 0 } }, "release_authorization", "benchmark_policy_not_approved");
  expectBlocker({ ...e, authorization: { ...a, approvedBenchmarkPolicies: null } }, "release_authorization", "benchmark_policy_unverified", { kind: "evidence_missing" });
  expectBlocker({ ...e, profile: { ...e.profile, status: "provisional" } }, "release_authorization", "release_scope_not_approved");
});

test("[R18] environment capabilities: anything not confirmed disabled counts as enabled", () => {
  const off = environmentCapabilities({});
  assert.ok(Object.values(off).every(c => c.enabled === false), JSON.stringify(off));
  assert.equal(environmentCapabilities({ VIE_MODE: "forward" }).collection.enabled, true);
  assert.equal(environmentCapabilities({ VIE_PUBLICATION_ENABLED: "true" }).publication.enabled, true);
  assert.equal(environmentCapabilities({ SPATIUM_PAYMENTS_ENABLED: "yes" }).payments.enabled, true);
  assert.equal(environmentCapabilities({ SPATIUM_PAYMENTS_ENABLED: "false" }).payments.enabled, false);
  assert.equal(environmentCapabilities({ SPATIUM_ENVIRONMENT: "production" }).deployment.enabled, true);
  assert.equal(environmentCapabilities({ SPATIUM_TELEGRAM_ENABLED: "maybe" }).telegram_delivery.enabled, true, "invalid config fails closed");
  const r = evaluate(repositoryEvidence({ root: ROOT, env: { VIE_PUBLICATION_ENABLED: "true" } }), Date.parse("2026-12-07T00:00:00Z"));
  assert.ok(r.blockers.some(b => b.code === "publication_enabled_without_authorization" && b.critical));
});

test("[R19] a missing repository root yields evidence-missing gates, never green", () => {
  const empty = mkdtempSync(path.join(tmpdir(), "vie-readiness-"));
  const r = evaluate(repositoryEvidence({ root: empty, env: SAFE_ENV }), NOW);
  const c = codes(r);
  for (const code of ["s05_protocol_missing", "cost_register_missing", "vie001_policy_missing", "product_contract_missing"]) assert.ok(c.has(code), code);
  assert.equal(r.summary.green, 0);
});

// ---------------------------------------------------------------------------
// Determinism, fingerprints and report shape
// ---------------------------------------------------------------------------
test("[R20] reports are deterministic; fingerprints separate inputs from evaluation time", () => {
  const e = base();
  const t = Date.parse("2026-12-07T00:00:00Z");
  const a = evaluate(e, t), b = evaluate(base(), t);
  assert.equal(readinessJson(a), readinessJson(b));
  assert.match(a.evidenceFingerprint, /^[0-9a-f]{64}$/u);
  assert.match(a.reportFingerprint, /^[0-9a-f]{64}$/u);
  const later = evaluate(e, t + H);
  assert.equal(later.evidenceFingerprint, a.evidenceFingerprint, "evidence fingerprint excludes the evaluation time");
  assert.notEqual(later.reportFingerprint, a.reportFingerprint);
  const reordered = evaluate({ ...e, refs: [...e.refs].reverse() }, t);
  assert.equal(reordered.evidenceFingerprint, a.evidenceFingerprint, "reference order does not matter");
  const changed = evaluate({ ...e, operations: { ...e.operations, environment: "staging" } }, t);
  assert.notEqual(changed.evidenceFingerprint, a.evidenceFingerprint);
  assert.throws(() => evaluateReadiness(e, { nowMs: Number.NaN }), /finite/u);
});

test("[R21] the report carries versions, hashes, evidence refs, state vocabulary and boundaries", () => {
  const r = evaluate(base(), Date.parse("2026-12-07T00:00:00Z"));
  assert.equal(r.schema, "spatium-release-readiness-v1");
  assert.equal(r.evaluation.evaluatedAt, "2026-12-07T00:00:00.000Z");
  assert.equal(r.gates.length, 9);
  assert.deepEqual(r.gates.map(g => g.order), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const k of ["productContract", "s05Protocol", "costRegister", "vie001Baseline", "vie006FeatureRegistry", "vie006AnomalyPolicy", "releaseProfile"]) assert.match(r.versions[k].hash ?? "", /^[0-9a-f]{64}$/u, k);
  for (const id of ["product_contract", "s05_protocol", "cost_register", "rights_register", "vie001_baseline_policy"]) assert.ok(r.evidence.some(x => x.id === id && /^[0-9a-f]{64}$/u.test(x.hash)), id);
  for (const s of ["implemented", "tested", "fixture_only", "evidence_missing", "blocked", "qualified", "operationally_verified", "owner_approved"]) assert.ok(r.stateVocabulary.includes(s), s);
  for (const s of ["no Telegram delivery", "no payments", "no publication", "database access is read-only", "no approval is recorded"]) assert.ok(r.boundaries.includes(s), s);
  assert.equal(r.summary.blockers, r.blockers.length);
  const text = renderReadinessText(r);
  assert.match(text, /NOT_READY — 0\/9 gates green/u);
  assert.match(text, /A completed evaluation is not a passing release/u);
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
test("[R22] CLI: offline and fixture runs exit 3, emit JSON + summary, and validate flags", () => {
  const prev = process.exitCode;
  try {
    assert.equal(isOfflineReadinessCommand("vie:release:readiness", new Map([["offline", "true"]])), true);
    assert.equal(isOfflineReadinessCommand("vie:release:readiness", new Map([["fixture", "qualified"]])), true);
    assert.equal(isOfflineReadinessCommand("vie:release:readiness", new Map()), false, "database mode is the default");
    for (const flags of [new Map([["offline", "true"], ["at", "2026-12-07T00:00:00Z"]]), new Map([["fixture", "qualified"]]), new Map([["fixture", "partial"]])]) {
      const { o, io } = sink();
      process.exitCode = undefined;
      const r = runOfflineReadiness(flags, SAFE_ENV, io);
      assert.equal(process.exitCode, READINESS_EXIT.notReady);
      assert.equal(r.releaseReady, false);
      assert.equal(JSON.parse(o.out).reportFingerprint, r.reportFingerprint);
      assert.match(o.err, /SPATIUM release readiness/u);
    }
    const a = sink(), b = sink();
    runOfflineReadiness(new Map([["fixture", "qualified"]]), SAFE_ENV, a.io);
    runOfflineReadiness(new Map([["fixture", "qualified"]]), SAFE_ENV, b.io);
    assert.equal(a.o.out, b.o.out, "fixture runs are byte-identical");
    const dir = mkdtempSync(path.join(tmpdir(), "vie-readiness-out-"));
    const file = path.join(dir, "report.json");
    const c = sink();
    runOfflineReadiness(new Map([["offline", "true"], ["format", "text"], ["output", file], ["at", "2026-12-07T00:00:00Z"]]), SAFE_ENV, c.io);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).schema, "spatium-release-readiness-v1");
    assert.match(c.o.out, /Verdict:/u);
    for (const [flags, pattern] of [
      [new Map([["offline", "true"], ["at", "yesterday"]]), /--at/u],
      [new Map([["offline", "yes"]]), /--offline/u],
      [new Map([["offline", "true"], ["format", "xml"]]), /--format/u],
      [new Map([["fixture", "everything"]]), /--fixture/u],
      [new Map([["offline", "true"], ["approve", "true"]]), /Unknown flag/u]
    ]) assert.throws(() => runOfflineReadiness(flags, SAFE_ENV, sink().io), pattern);
  } finally {
    process.exitCode = prev;
  }
});
