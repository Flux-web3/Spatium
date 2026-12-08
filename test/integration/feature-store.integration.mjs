// VIE-006 feature store and anomaly event store on PostgreSQL 17 (migration 012):
// persistence, provenance and hash consistency, append-only enforcement, version coexistence,
// idempotent and conflicting writes, corrections, concurrency, replay after restart and the
// database-backed CLI path (approved mapping -> stored aggregates -> features -> anomalies).
import { approvedEntitlement } from "./rights-fixtures.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseBinanceSpotInstrument } from "../../packages/exchange-adapters/dist/index.js";
import {
  FEATURE_DEFINITIONS, FIXTURE_DAYS, FIXTURE_EVAL_DAY_START, FIXTURE_T0, barsFromAggregates, fixtureAggregates, fixtureIdentity, getFeature,
  proposedAnomalyPolicy, runStage7, stage7FixtureUniverse, visibleUpTo
} from "../../packages/features/dist/index.js";
import {
  AnomalyRepository, Database, FeatureConflictError, FeatureRepository, PostgresAggregateSink, RegistryRepository, applyMigrations, loadMigrationFiles
} from "../../packages/persistence/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS = path.join(ROOT, "db/migrations");
let db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });

const H = 3_600_000;
const DAY = 86_400_000;
const MIN = 60_000;

async function fresh() {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
}

const range = { fromMs: FIXTURE_T0, toMs: FIXTURE_T0 + FIXTURE_DAYS * DAY };
const series = stage7FixtureUniverse().map(s => barsFromAggregates(fixtureIdentity(s), fixtureAggregates(s), "1h", range));
const run = runStage7({ series, fromMs: FIXTURE_EVAL_DAY_START, toMs: range.toMs });

async function storeRun(r = run) {
  const features = new FeatureRepository(db);
  const anomalies = new AnomalyRepository(db);
  const defs = await features.registerDefinitions(FEATURE_DEFINITIONS, "it");
  const obs = await features.saveObservations(r.observations);
  await anomalies.registerPolicy(proposedAnomalyPolicy(), "it");
  const ev = await anomalies.persistEvents(r.events);
  return { defs, obs, ev, features, anomalies };
}

async function fingerprint() {
  return (await db.query(`SELECT
    (SELECT md5(coalesce(string_agg(observation_hash || availability || feature_values::text, ',' ORDER BY observation_hash), '')) FROM vie.feature_observations) AS obs,
    (SELECT md5(coalesce(string_agg(event_id || revision || coalesce(current_state, '') || last_seq, ',' ORDER BY event_id), '')) FROM vie.anomaly_events) AS events,
    (SELECT md5(coalesce(string_agg(event_id || seq || entry_hash, ',' ORDER BY event_id, seq), '')) FROM vie.anomaly_event_history) AS history`)).rows[0];
}

test("feature definitions and observations persist exactly; identical replay is a no-op; changed definitions need a new version, which coexists", async () => {
  await fresh();
  const { defs, obs, features } = await storeRun();
  assert.deepEqual(defs, { registered: FEATURE_DEFINITIONS.length, existing: 0 });
  assert.deepEqual(obs, { created: run.observations.length, identical: 0 });
  assert.deepEqual(await features.registerDefinitions(FEATURE_DEFINITIONS, "it"), { registered: 0, existing: FEATURE_DEFINITIONS.length });
  assert.deepEqual(await features.saveObservations(run.observations), { created: 0, identical: run.observations.length });

  // Stored values are the exact decimal strings computed in memory (no float round trip), with provenance and hashes intact.
  const sample = run.observations.find(o => o.featureId === "vie.rvol" && o.availability === "available");
  const row = (await db.query("SELECT feature_values, inputs, definition_hash, baseline_policy_hash, baseline_observation_hash, evidence_class FROM vie.feature_observations WHERE identity_hash = $1", [sample.identityHash])).rows[0];
  assert.deepEqual(row.feature_values, sample.values);
  assert.deepEqual(row.inputs, JSON.parse(JSON.stringify(sample.inputs)));
  assert.equal(row.definition_hash, sample.definitionHash);
  assert.deepEqual([row.baseline_policy_hash, row.baseline_observation_hash], [sample.baseline.policyHash, sample.baseline.observationHash]);
  assert.equal(row.evidence_class, "fixture_not_evidence");
  const kinds = (await db.query("SELECT DISTINCT availability FROM vie.feature_observations ORDER BY 1")).rows.map(r => r.availability);
  assert.ok(kinds.includes("available") && kinds.length > 3, "unavailability states are stored distinctly, not collapsed: " + kinds.join(","));

  const rvol = getFeature("vie.rvol");
  await assert.rejects(() => features.registerDefinitions([{ ...rvol, parameters: { ...rvol.parameters, highRvol: "2.5" } }], "it"), err => err instanceof FeatureConflictError && err.code === "definition_conflict");
  assert.deepEqual(await features.registerDefinitions([{ ...rvol, version: "2", parameters: { ...rvol.parameters, highRvol: "2.5" } }], "it"), { registered: 1, existing: 0 });
  assert.deepEqual((await db.query("SELECT feature_version FROM vie.feature_definitions WHERE feature_id = 'vie.rvol' ORDER BY 1")).rows.map(r => r.feature_version), ["1", "2"]);
});

test("a changed observation under the same calculation identity is a conflict and the whole batch rolls back; direct SQL cannot rewrite evidence", async () => {
  await fresh();
  const { features } = await storeRun();
  const before = await fingerprint();
  const target = run.observations.find(o => o.featureId === "vie.volume_delta" && o.availability === "available");
  const changed = { ...target, values: { ...target.values, delta: "1" }, observationHash: "f".repeat(64) };
  const newOne = { ...target, identityHash: "e".repeat(64), observationHash: "d".repeat(64) };
  await assert.rejects(() => features.saveObservations([newOne, changed]), err => err instanceof FeatureConflictError && err.code === "observation_conflict");
  assert.equal((await db.query("SELECT count(*)::int n FROM vie.feature_observations WHERE identity_hash = $1", ["e".repeat(64)])).rows[0].n, 0, "batch rolled back");
  assert.deepEqual(await fingerprint(), before);
  await assert.rejects(() => db.query("UPDATE vie.feature_observations SET feature_values = '{}' WHERE identity_hash = $1", [target.identityHash]), /append-only/);
  await assert.rejects(() => db.query("DELETE FROM vie.feature_definitions"), /append-only/);
  await assert.rejects(() => db.query("UPDATE vie.anomaly_events SET severity = 'high'"), /appended history/);
  await assert.rejects(() => db.query("DELETE FROM vie.anomaly_event_history"), /append-only/);
});

test("anomaly events: idempotent replay, history appended as episodes progress, projection reconciles with history", async () => {
  await fresh();
  // First store a run truncated at 12:00 (episodes still open), then the full run: only new history entries are appended.
  const cut = FIXTURE_EVAL_DAY_START + 12 * H;
  const early = runStage7({ series: series.map(s => visibleUpTo(s, cut + H)), fromMs: FIXTURE_EVAL_DAY_START, toMs: cut + H });
  const first = await storeRun(early);
  assert.equal(first.ev.created, early.events.length);
  const anomalies = first.anomalies;
  await new FeatureRepository(db).saveObservations(run.observations.filter(o => !early.observations.some(e => e.identityHash === o.identityHash)));
  const second = await anomalies.persistEvents(run.events);
  assert.equal(second.created + second.appended + second.unchanged, run.events.length);
  assert.ok(second.appended > 0, "open episodes received appended history");
  assert.equal(second.corrected, 0);
  const third = await anomalies.persistEvents(run.events);
  assert.deepEqual(third, { created: 0, appended: 0, unchanged: run.events.length, corrected: 0 });

  const listed = await anomalies.list();
  assert.equal(listed.length, run.events.length);
  assert.ok(listed.every(e => e.projection_mismatch === null && e.notification_state === "suppressed_research_only" && e.evidence_class === "fixture_not_evidence"));
  for (const e of run.events) {
    const h = await anomalies.history(e.eventId);
    assert.deepEqual(h.map(x => x.entry_hash), e.history.map(x => x.entryHash), e.anomalyClass);
  }
  const evidence = (await db.query("SELECT count(*)::int n FROM vie.anomaly_event_evidence")).rows[0].n;
  assert.ok(evidence >= run.events.length, "every event links its supporting feature observations");
});

test("corrections retract the active revision and supersede it; silent divergence is rejected", async () => {
  await fresh();
  const { anomalies } = await storeRun();
  const target = run.events.find(e => e.history.at(-1).toState === "resolved") ?? run.events[0];
  const divergent = { ...target, detectionEvidenceHash: "0".repeat(64) };
  await assert.rejects(() => anomalies.persistEvents([divergent]), err => err instanceof FeatureConflictError && err.code === "anomaly_conflict");
  assert.deepEqual(await anomalies.persistEvents([divergent], { correction: true }), { created: 0, appended: 0, unchanged: 0, corrected: 1 });
  const revisions = (await anomalies.list({ scopeKey: target.scopeKey, anomalyClass: target.anomalyClass })).filter(e => new Date(e.start_open_time).getTime() === target.startOpenTimeMs);
  assert.deepEqual(revisions.map(r => [r.revision, r.current_state]), [[1, "retracted"], [2, target.history.at(-1).toState]]);
  assert.equal(revisions[1].corrects_event_id, target.eventId);
  assert.ok(revisions.every(r => r.projection_mismatch === null));
  const retraction = (await anomalies.history(target.eventId)).at(-1);
  assert.equal(retraction.to_state, "retracted");
  assert.equal(retraction.reason, "corrected_by_replay_with_different_evidence");
  // The corrected record is now the active one: replaying it is a no-op; the original evidence now conflicts.
  assert.equal((await anomalies.persistEvents([divergent])).unchanged, 1);
  await assert.rejects(() => anomalies.persistEvents([target]), FeatureConflictError);
});

test("concurrent writers of the same run produce exactly one copy of each observation, event and history entry", async () => {
  await fresh();
  const features = new FeatureRepository(db);
  const anomalies = new AnomalyRepository(db);
  await features.registerDefinitions(FEATURE_DEFINITIONS, "it");
  await anomalies.registerPolicy(proposedAnomalyPolicy(), "it");
  const obs = await Promise.all([features.saveObservations(run.observations), features.saveObservations(run.observations)]);
  assert.equal(obs[0].created + obs[1].created, run.observations.length);
  const ev = await Promise.all([anomalies.persistEvents(run.events), anomalies.persistEvents(run.events), anomalies.persistEvents(run.events)]);
  assert.equal(ev.reduce((s, r) => s + r.created, 0), run.events.length);
  assert.equal(ev.reduce((s, r) => s + r.corrected, 0), 0);
  const counts = (await db.query("SELECT (SELECT count(*)::int FROM vie.anomaly_events) e, (SELECT count(*)::int FROM vie.anomaly_event_history) h")).rows[0];
  assert.deepEqual(counts, { e: run.events.length, h: run.events.reduce((s, e) => s + e.history.length, 0) });
});

test("replay after a PostgreSQL restart is identical and stores nothing new", async () => {
  await fresh();
  await storeRun();
  const before = await fingerprint();
  await db.close();
  const container = process.env.VIE_TEST_PG_CONTAINER;
  if (container !== undefined && container !== "") {
    execFileSync("docker", ["restart", container], { stdio: "ignore" });
    for (let i = 0; i < 60; i += 1) {
      try { execFileSync("docker", ["exec", container, "pg_isready", "-U", "vie_it"], { stdio: "ignore" }); break; } catch { await new Promise(r => setTimeout(r, 1000)); }
    }
  }
  db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
  for (let i = 0; i < 30; i += 1) { try { await db.query("SELECT 1"); break; } catch { await new Promise(r => setTimeout(r, 1000)); } }
  const again = runStage7({ series, fromMs: FIXTURE_EVAL_DAY_START, toMs: range.toMs });
  assert.equal(again.resultHash, run.resultHash);
  const { obs, ev } = await storeRun(again);
  assert.deepEqual(obs, { created: 0, identical: run.observations.length });
  assert.deepEqual(ev, { created: 0, appended: 0, unchanged: run.events.length, corrected: 0 });
  assert.deepEqual(await fingerprint(), before);
});

test("CLI database path: approved mapping -> stored aggregates -> persisted features and anomalies -> identical replay; unapproved mappings are refused", async () => {
  await fresh();
  const registry = new RegistryRepository(db);
  const now = Date.now();
  const candidate = parseBinanceSpotInstrument({ symbols: [{ symbol: "BTCUSDT", status: "TRADING", baseAsset: "BTC", quoteAsset: "USDT",
    filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }, { filterType: "LOT_SIZE", minQty: "0.00001", maxQty: "9000", stepSize: "0.00001" }] }] }, "BTCUSDT");
  const discovered = await registry.discover({ candidate, sourceEndpoint: "fixture", fetchedAtMs: now, mappingVersion: "binance-spot-btcusdt-v1", actor: "test" });
  const env = { ...process.env, DATABASE_URL: url, VIE_DATABASE_SSL_MODE: "disable", VIE_LOG_LEVEL: "error" };
  const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), ...args], { env, encoding: "utf8" });
  const from = new Date(FIXTURE_EVAL_DAY_START + 17 * H).toISOString();
  const to = new Date(FIXTURE_EVAL_DAY_START + 20 * H).toISOString();
  const refused = cli("vie:features:compute", "--timeframe", "1h", "--mapping-id", discovered.mappingId, "--from", from, "--to", to);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr + refused.stdout, /not approved/);

  await registry.verifyQuantityUnit(discovered.mappingId, { sourceQuantityUnit: "base_asset", contractSizeInBaseAsset: null, evidenceKind: "official_documentation",
    evidenceUri: "https://developers.binance.com/en/docs/products/spot/faqs/spot_glossary", reviewedAtMs: now, mappingVersion: discovered.mappingVersion }, "test");
  const entitlementId = await approvedEntitlement(db, { dataset: "trades", channel: "public_websocket_and_rest", purpose: "private_forward_research", terms: "fixture-terms-btc" });
  await registry.reviewRights(discovered.mappingId, entitlementId, "test", now);
  await registry.approve(discovered.mappingId, "test", now);
  const mapping = await registry.activate(discovered.mappingId, "test", now, DAY);

  // Store the fixture minutes the 17:00-20:00 windows and their seven aligned baseline days need, through the production sink.
  const spec = stage7FixtureUniverse()[0];
  const keep = t => { const off = (t - FIXTURE_EVAL_DAY_START) % DAY; const o = off < 0 ? off + DAY : off; return o >= 17 * H && o < 20 * H; };
  const sink = new PostgresAggregateSink(db);
  const seriesKey = { mappingId: mapping.mappingId, venue: "binance", productType: "spot", venueInstrumentId: "BTCUSDT", canonicalInstrumentId: "BTC/USDT", quoteAsset: "USDT", mappingVersion: "binance-spot-btcusdt-v1" };
  let stored = 0;
  for (const a of fixtureAggregates(spec).filter(x => keep(x.windowStartMs))) {
    const aggregate = { ...a, series: seriesKey };
    await sink.commitWindow({ commitId: mapping.mappingId + ":" + a.windowStartMs, mappingId: mapping.mappingId, aggregate, gaps: [],
      checkpoint: { finalizedThroughMs: a.windowEndMs, lastSourceEventId: a.lastSourceEventId ?? String(a.windowStartMs), lastEventTimeMs: a.lastSourceEventTimeMs,
        streamName: "binance_spot:BTCUSDT", endpointGroup: "binance_spot", recoveryState: "healthy", lastReceivedAtMs: a.lastReceivedAtMs } });
    stored += 1;
  }
  assert.equal(stored, 8 * 180);

  const args = ["--timeframe", "1h", "--mapping-id", mapping.mappingId, "--from", from, "--to", to];
  const scan = cli("vie:anomalies:scan", ...args, "--persist", "true");
  assert.equal(scan.status, 0, scan.stderr);
  const report = JSON.parse(scan.stdout);
  assert.equal(report.evidenceClass, "fixture_not_evidence", "fixture-adapter aggregates are never labelled as real data");
  assert.ok(report.persisted.observations.created > 0);
  assert.equal(report.persisted.events.created, report.anomalies.total);
  const events = (await db.query("SELECT anomaly_class, start_open_time, projection_mismatch FROM (SELECT *, vie.anomaly_projection_mismatch(event_id) projection_mismatch FROM vie.anomaly_events) x")).rows;
  assert.ok(events.some(e => e.anomaly_class === "isolated_volume_spike" && new Date(e.start_open_time).getTime() === FIXTURE_EVAL_DAY_START + 18 * H), "the 17:00 spike is confirmed at 18:00 from stored aggregates");
  assert.ok(events.every(e => e.projection_mismatch === null));
  const rvol = (await db.query("SELECT feature_values->>'rvol' r FROM vie.feature_observations WHERE feature_id = 'vie.rvol' AND observation_open_time = $1", [new Date(FIXTURE_EVAL_DAY_START + 17 * H)])).rows[0];
  assert.ok(Number(rvol.r) >= 3, "rvol at the spike window is computed from the stored baseline: " + rvol.r);

  const replay = cli("vie:features:replay", ...args);
  assert.equal(replay.status, 0, replay.stderr);
  const rp = JSON.parse(replay.stdout);
  assert.equal(rp.identical, true);
  assert.equal(rp.storedObservationsDiffering, 0);
  assert.ok(rp.storedObservationsMatching > 0);
  const rescan = JSON.parse(cli("vie:anomalies:scan", ...args, "--persist", "true").stdout);
  assert.equal(rescan.persisted.events.unchanged, rescan.anomalies.total, "rescan stores nothing new");
  const readiness = JSON.parse(cli("vie:stage7:readiness").stdout);
  assert.equal(readiness.publicationPermitted, false);
  assert.equal(readiness.operationalDependencies.exchangeCollection, "disabled");
  for (const r of [scan, replay]) assert.doesNotMatch(r.stdout, /password|vie_it_password/);
});
