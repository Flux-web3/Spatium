// Phase 6 on PostgreSQL 17: VIE-001 baseline policy registry and hashed,
// append-only observations (migration 009); S05 experiment registry
// (migration 010); deterministic replay across a PostgreSQL restart; the
// operator CLI end to end. Fixture data only.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_FILL_MODEL, baselinePolicyHash, buildS05ExperimentMatrix, computeBaselineV2, indexObservations, observationsFromCandles, proposedBaselinePolicy,
  runS05Experiment, s05ProtocolV1, syntheticS05Fixture
} from "../../packages/research/dist/index.js";
import {
  BaselineConflictError, BaselinePolicyRepository, CandleRepository, Database, ExperimentConflictError, ExperimentRepository, applyMigrations, loadMigrationFiles, saveBaselineObservation
} from "../../packages/persistence/dist/index.js";
import { computeAndStoreBaseline } from "../../apps/worker/dist/research-service.js";
import { HOUR, candlesFromCloses, series } from "../helpers/candles.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS = path.join(ROOT, "db/migrations");
let db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 6 });
test.after(async () => { await db.close(); });

const T0 = Date.UTC(2024, 0, 22);
const KEY = series({ timeframe: "1h" });
const NOW = T0 + 400 * 86_400_000;

async function fresh() {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
  const repo = new CandleRepository(db);
  const record = await repo.ensureSeries(KEY, "fixture", "fixture", "test://fixture");
  const hours = 12 * 24;
  const closes = Array.from({ length: hours }, (_, i) => 100 + (i % 11));
  const candles = candlesFromCloses(closes, { seriesKey: KEY, start: T0, volume: i => String(new Date(T0 + i * HOUR).getUTCHours() === 14 ? 500 : 100),
    quoteVolume: i => String(new Date(T0 + i * HOUR).getUTCHours() === 14 ? 50_000 : 10_000) });
  await repo.insertCandles(record, candles, "test://fixture", NOW);
  return record;
}
const count = async (sql, params = []) => Number((await db.query(sql, params)).rows[0].n);

test("[R1] policy registry: idempotent by hash, one hash per version, invariants enforced by the database", async () => {
  await fresh();
  const repo = new BaselinePolicyRepository(db);
  const p = proposedBaselinePolicy();
  // Migration 031 seeds the proposed V2 policy as provisional, so it is already registered with this exact hash.
  assert.deepEqual(await repo.registerPolicy(p, "it"), { policyHash: baselinePolicyHash(p), status: "already_registered" });
  const fresh2 = { ...p, version: "vie-baseline-v2-it-1" };
  assert.deepEqual(await repo.registerPolicy(fresh2, "it"), { policyHash: baselinePolicyHash(fresh2), status: "registered" });
  assert.deepEqual(await repo.registerPolicy(fresh2, "it"), { policyHash: baselinePolicyHash(fresh2), status: "already_registered" });
  await assert.rejects(() => repo.registerPolicy({ ...p, minimumEligibleSamples: 6 }, "it"), err => err instanceof BaselineConflictError && err.code === "policy_version_conflict");
  const stored = await repo.getPolicy(p.version);
  assert.equal(stored.policyHash, baselinePolicyHash(p));
  assert.deepEqual(stored.document, p);
  const doc = JSON.stringify({ ...p, version: "x-v", statistic: "median" });
  await assert.rejects(() => db.query(`INSERT INTO vie.baseline_policies (policy_hash, policy_id, policy_version, policy_schema, status, purpose, document, registered_by)
    VALUES ($1, 'vie-baseline', 'x-v', 'vie-baseline-policy-v2', 'provisional', 'production_candidate', $2::jsonb, 'it')`, ["e".repeat(64), doc]), /check constraint/);
  await assert.rejects(() => db.query("UPDATE vie.baseline_policies SET status = 'approved'"), /append-only/);
});

test("[R2] hashed observations: deterministic replay is idempotent; changed inputs conflict; a policy change adds rows and rewrites none", async () => {
  const record = await fresh();
  const p = proposedBaselinePolicy();
  const at = T0 + 10 * 86_400_000 + 14 * HOUR;
  const first = await computeAndStoreBaseline(db, record, at, p, true, "it");
  assert.equal(first.status, "ready");
  assert.equal(first.relativeVolume, "1", "the recurring 14:00 session is ordinary against like-for-like slots");
  const again = await computeAndStoreBaseline(db, record, at, p, true, "it");
  assert.equal(again.observationHash, first.observationHash);
  assert.equal(await count("SELECT count(*)::int AS n FROM vie.volume_baseline_observations"), 1);
  const row = (await db.query("SELECT policy_hash, input_hash, observation_hash, volume_field, volume_provenance, provisional, required_samples FROM vie.volume_baseline_observations")).rows[0];
  assert.deepEqual(row, { policy_hash: baselinePolicyHash(p), input_hash: first.inputHash, observation_hash: first.observationHash, volume_field: "quoteVolume", volume_provenance: "candle", provisional: true, required_samples: 5 });
  // Same identity, different inputs (as after a later backfill): refused, never rewritten.
  const candles = await new CandleRepository(db).loadCandles(record);
  const altered = indexObservations(observationsFromCandles(candles, "quote_turnover").map(o => (o.openTimeMs === at - 86_400_000 ? { ...o, value: "99999" } : o)));
  const different = computeBaselineV2({ series: record.key, observations: altered, historyStartMs: T0, observationOpenTimeMs: at, evaluatedAtMs: at + HOUR, policy: p });
  await assert.rejects(() => new BaselinePolicyRepository(db).saveObservation(record.seriesId, different), err => err instanceof BaselineConflictError && err.code === "observation_conflict");
  assert.equal((await db.query("SELECT observation_hash FROM vie.volume_baseline_observations")).rows[0].observation_hash, first.observationHash);
  // A new policy version is a new identity alongside the old one.
  const p2 = { ...p, version: p.version + "-min6", minimumEligibleSamples: 6 };
  const second = await computeAndStoreBaseline(db, record, at, p2, true, "it");
  assert.notEqual(second.policyHash, first.policyHash);
  assert.equal(await count("SELECT count(*)::int AS n FROM vie.volume_baseline_observations"), 2);
  assert.equal(await count("SELECT count(*)::int AS n FROM vie.volume_baseline_observations WHERE observation_hash = $1", [first.observationHash]), 1);
  await assert.rejects(() => db.query("UPDATE vie.volume_baseline_observations SET relative_volume = 2"), /append-only/);
  await assert.rejects(() => db.query("DELETE FROM vie.volume_baseline_observations"), /append-only/);
});

test("[R3] the database refuses unhashed, mismatched or substituted baseline rows; v1 unhashed persistence is retired", async () => {
  const record = await fresh();
  const p = proposedBaselinePolicy();
  await new BaselinePolicyRepository(db).registerPolicy(p, "it");
  await assert.rejects(() => saveBaselineObservation(db, record.seriesId, { policyVersion: "vie-baseline-slot-v1" }), /retired by migration 009/);
  const base = `INSERT INTO vie.volume_baseline_observations (series_id, observation_open_time, policy_version, provisional, volume_field, status, sample_count, required_samples,
    policy_hash, volume_provenance, candidate_count, input_hash, observation_hash, engine_version) VALUES ($1, now(), $2, true, $3, 'current_missing', 0, 5, $4, $5, 7, $6, $6, 'e')`;
  const h = baselinePolicyHash(p);
  await assert.rejects(() => db.query(base, [record.seriesId, p.version, "quoteVolume", null, null, null]), /check constraint|registered policy hash/);
  await assert.rejects(() => db.query(base, [record.seriesId, "other", "quoteVolume", h, "candle", "f".repeat(64)]), /does not match its policy hash/);
  await assert.rejects(() => db.query(base, [record.seriesId, p.version, "quoteVolume", h, "trade_derived", "f".repeat(64)]), /provenance/);
  await assert.rejects(() => db.query(base, [record.seriesId, p.version, "baseVolume", h, "candle", "f".repeat(64)]), /volume field/);
});

test("[R4] baseline replay is reproducible after a PostgreSQL restart (same observation hashes from stored candles)", async () => {
  const record = await fresh();
  const p = proposedBaselinePolicy();
  const times = [8, 9, 10, 11].map(d => T0 + d * 86_400_000 + 14 * HOUR);
  const before = [];
  for (const t of times) before.push((await computeAndStoreBaseline(db, record, t, p, true, "it")).observationHash);
  await db.close();
  const container = process.env.VIE_TEST_PG_CONTAINER;
  if (container !== undefined && container !== "") {
    execFileSync("docker", ["restart", container], { stdio: "ignore" });
    for (let i = 0; i < 60; i += 1) { try { execFileSync("docker", ["exec", container, "pg_isready", "-U", "vie_it"], { stdio: "ignore" }); break; } catch { await new Promise(r => setTimeout(r, 1000)); } }
  }
  db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 6 });
  for (let i = 0; i < 30; i += 1) { try { await db.query("SELECT 1"); break; } catch { await new Promise(r => setTimeout(r, 1000)); } }
  const after = [];
  for (const t of times) after.push((await computeAndStoreBaseline(db, record, t, p, true, "it")).observationHash);
  assert.deepEqual(after, before);
  const stored = (await db.query("SELECT observation_hash FROM vie.volume_baseline_observations ORDER BY observation_open_time")).rows.map(r => r.observation_hash);
  assert.deepEqual(stored, before);
});

test("[R5] experiment registry: pre-registered manifests, append-only fixture results, one-shot final OOS, price-only S05", async () => {
  await fresh();
  const protocol = s05ProtocolV1();
  const matrix = buildS05ExperimentMatrix(protocol);
  const repo = new ExperimentRepository(db);
  const canonical = matrix.find(m => m.experimentId === "s05.core.canonical.1d");
  assert.equal(await repo.register(canonical, "it"), "registered");
  assert.equal(await repo.register(canonical, "it"), "already_registered");
  await assert.rejects(() => repo.register({ ...canonical, hypothesis: "changed" }, "it"), ExperimentConflictError, "a changed manifest needs a new identity");
  const result = runS05Experiment({ manifest: canonical, protocol, candles: syntheticS05Fixture("cycles"), dataClass: "fixture", funding: { status: "not_applicable" }, fill: DEFAULT_FILL_MODEL });
  const stored = await repo.recordResult({ experimentId: canonical.experimentId, status: result.status, dataClass: "fixture", dataSnapshotHash: result.dataSnapshotHash, result, decisionLog: result.decisionLog, recordedBy: "it" });
  assert.equal(stored.runSeq, 1);
  assert.equal((await db.query("SELECT evidence_label FROM vie.research_experiment_results")).rows[0].evidence_label, "fixture_not_evidence");
  const oos = matrix.find(m => m.phase === "final_oos");
  await repo.register(oos, "it");
  await repo.recordResult({ experimentId: oos.experimentId, status: "completed", dataClass: "exchange", dataSnapshotHash: "a".repeat(64), result: { simulated: true }, decisionLog: [], recordedBy: "it" });
  await assert.rejects(() => repo.recordResult({ experimentId: oos.experimentId, status: "completed", dataClass: "exchange", dataSnapshotHash: "a".repeat(64), result: { again: true }, decisionLog: [], recordedBy: "it" }), /one-shot/);
  assert.deepEqual(await repo.trialCounts(), { "s05.core.canonical": 1, "s05.core.final-oos": 1 });
  await assert.rejects(() => db.query("UPDATE vie.research_experiment_results SET status = 'failed'"), /append-only/);
  await assert.rejects(() => db.query(`INSERT INTO vie.research_experiments (experiment_id, manifest_hash, family, kind, strategy_id, strategy_version, config_hash, protocol_hash, phase, manifest, registered_by)
    VALUES ('s05.rvol', $1, 'f', 'core', 'VIE-S05', 's05-v1', $1, $1, 'diagnostic', '{"features":["price","rvol"],"selectionUsesOutOfSample":false}', 'it')`, ["b".repeat(64)]), /check constraint/);
});

test("[R6] operator CLI: offline commands need no database; DB commands register, replay, run, report and read readiness; nothing leaks secrets", async () => {
  const record = await fresh();
  const env = { ...process.env, DATABASE_URL: url, VIE_DATABASE_SSL_MODE: "disable", VIE_LOG_LEVEL: "error" };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), ...args], { env, cwd: ROOT, encoding: "utf8" });
    return { status: r.status, out: r.stdout, err: r.stderr, json: r.status === 0 ? JSON.parse(r.stdout) : null };
  };
  // S05 is research only (ADR 0017): offline plans and readiness need no database; the plan is the S05-v1 baseline.
  const offline = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), "research:s05:readiness", "--offline", "true"], { env: { PATH: process.env.PATH }, cwd: ROOT, encoding: "utf8" });
  assert.equal(offline.status, 0, offline.stderr);
  assert.ok(JSON.parse(offline.stdout) !== null);
  const plan = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), "research:s05:plan"], { env: { PATH: process.env.PATH }, cwd: ROOT, encoding: "utf8" });
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(JSON.parse(plan.stdout).label, /PLAN ONLY/);
  assert.equal(JSON.parse(plan.stdout).s05Role, "baseline");
  const pol = cli("baseline:policy", "--register", "true");
  assert.equal(pol.status, 0, pol.err);
  assert.equal(pol.json.registered.status, "already_registered", "migration 031 seeds the proposed V2 policy");
  assert.match(pol.json.label, /PROVISIONAL/);
  const from = new Date(T0 + 9 * 86_400_000).toISOString();
  const to = new Date(T0 + 10 * 86_400_000).toISOString();
  const replay1 = cli("baseline:replay", "--series-id", record.seriesId, "--from", from, "--to", to, "--policy-version", proposedBaselinePolicy().version, "--persist", "true");
  assert.equal(replay1.status, 0, replay1.err);
  assert.deepEqual(replay1.json.persisted, { created: 24, identical: 0 });
  assert.equal(replay1.json.dataClass, "fixture");
  const replay2 = cli("baseline:replay", "--series-id", record.seriesId, "--from", from, "--to", to, "--policy-version", proposedBaselinePolicy().version, "--persist", "true");
  assert.deepEqual(replay2.json.persisted, { created: 0, identical: 24 });
  assert.equal(replay2.json.replayHash, replay1.json.replayHash);
  const coverage = cli("baseline:coverage", "--series-id", record.seriesId, "--from", from, "--to", to);
  assert.equal(coverage.json.availability, "1.000000");
  assert.equal(cli("baseline:replay", "--series-id", record.seriesId, "--from", from, "--to", to, "--persist", "true").status, 1, "persisting needs a registered policy version");
  const run = cli("research:s05:run", "--experiment", "s05.neg.volume-independence.1d", "--fixture", "cycles", "--persist", "true");
  assert.equal(run.status, 0, run.err);
  assert.match(run.json.label, /FIXTURE RESULT, NOT EVIDENCE/);
  assert.match(run.json.label, /disabled in production/);
  assert.equal(run.json.s05Role, "baseline");
  assert.equal(run.json.stored.runSeq, 1);
  const finalOos = cli("research:s05:run", "--experiment", "s05.core.final-oos.1d", "--fixture", "cycles", "--persist", "true");
  assert.notEqual(finalOos.status, 0, "the one-shot final OOS needs a recorded owner decision");
  assert.match(finalOos.err, /owner decision/);
  const prodEnv = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), "research:s05:run", "--experiment", "s05.neg.volume-independence.1d", "--fixture", "cycles", "--persist", "true"],
    { env: { ...env, VIE_ENVIRONMENT: "production" }, cwd: ROOT, encoding: "utf8" });
  assert.notEqual(prodEnv.status, 0, "persisted S05 research refuses a production database");
  assert.match(prodEnv.stderr, /production/);
  const report = cli("research:s05:report");
  assert.equal(report.status, 0, report.err);
  assert.equal(report.json.trialCountsByFamily["s05.neg.volume-independence"], 1, "only the permitted run recorded a trial");
  assert.equal(report.json.trialCountsByFamily["s05.core.final-oos"], undefined, "a refused final OOS records nothing");
  assert.equal(await count("SELECT count(*)::int AS n FROM vie.research_experiment_results"), 1);
  const readiness = cli("research:s05:readiness");
  assert.equal(readiness.status, 0, readiness.err);
  assert.equal(readiness.json.conclusion, "no qualified real history: no S05 performance conclusion is possible");
  const seriesFromDb = readiness.json.series.find(s => s.symbol === "BTCUSDT" && s.venue === "binance" && s.productType === "spot" && s.timeframe === "1d");
  assert.equal(seriesFromDb.eligibleForProtocol, false);
  for (const r of [pol, replay1, coverage, run, report, readiness]) {
    assert.ok(!r.out.includes("vie_it_password"), "connection secrets are never printed");
    assert.ok(!r.err.includes("vie_it_password"), "connection secrets are never printed");
  }
  const realRun = cli("research:s05:run", "--experiment", "s05.core.canonical.1d", "--series-id", record.seriesId);
  assert.equal(realRun.status, 0, realRun.err);
  assert.equal(realRun.json.result.status, "blocked", "1h fixture series is not an S05 series");
});
