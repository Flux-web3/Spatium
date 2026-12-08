// VIE-005 signal lifecycle integrity on PostgreSQL 17: complete issuance
// fingerprint, series identity, concurrency-safe issuance, database-side
// lifecycle enforcement (direct SQL, no repository first), projection
// reconciliation, end-to-end lifecycles with reload/replay across a
// PostgreSQL + worker restart, and no duplicate notification intent.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { dec, replaySignalLifecycle } from "../../packages/domain/dist/index.js";
import { defaultS05Config } from "../../packages/research/dist/index.js";
import {
  CandleRepository, Database, ISSUANCE_FINGERPRINT_VERSION, NotifyingSignalWriter, SignalConflictError, SignalLifecycleRepository,
  applyMigrations, ensureS05StrategyVersion, issuanceFingerprint, loadMigrationFiles, validateSchema
} from "../../packages/persistence/dist/index.js";
import { DAY, T0, series } from "../helpers/candles.mjs";
import { testIntent } from "./durability-fixture.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
let db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 12 });
test.after(async () => { await db.close(); });

async function fresh() {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
  const signals = new SignalLifecycleRepository(db);
  await ensureS05StrategyVersion(signals, defaultS05Config("1d"));
  const candles = new CandleRepository(db);
  const btc = await candles.ensureSeries(series(), "fixture", "fixture", null);
  const btcImport = await candles.ensureSeries(series(), "local_import", "fixture-import", null);
  const eth = await candles.ensureSeries(series({ symbol: "ETHUSDT" }), "fixture", "fixture", null);
  return { signals, btc, btcImport, eth };
}

function issuanceFor(key, overrides = {}) {
  return {
    signalId: key, strategyId: "VIE-S05", strategyVersion: "s05-v1", configHash: "c".repeat(64),
    venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1d", direction: "long",
    issuedAtMs: T0 + DAY + 60_000, sourceCandleOpenTimeMs: T0, entryReferencePrice: "100", initialStopPrice: "90",
    quantity: "1", entryDeadlineMs: T0 + 2 * DAY, dataSnapshotRef: "candles:abc", ...overrides
  };
}
function inputFor(seriesRecord, key, overrides = {}, context = {}) {
  return { issuance: issuanceFor(key, overrides), candleSeriesId: seriesRecord.seriesId, recordClass: "forward_shadow", researchRunId: null,
    evidence: { runKey: "it", configHash: "c".repeat(64), nested: { b: 2, a: [1, "x"] } }, sourceReferences: ["candles:abc", "manifest:m1"], ...context };
}
const count = async (sql, params = []) => Number((await db.query(sql, params)).rows[0].n);
const evidenceCount = () => count("SELECT count(*)::int AS n FROM vie.evidence_snapshots WHERE evidence_type = 'signal_issuance'");
const signalCount = () => count("SELECT count(*)::int AS n FROM vie.signals");
async function rejectsCode(fn, code, message) {
  await assert.rejects(fn, err => err instanceof SignalConflictError && err.code === code, message);
}

test("[I1] issuance fingerprint: exact replay returns the existing signal with no new evidence; every field and context change is a typed conflict", async () => {
  const { signals, btc, btcImport, eth } = await fresh();
  const base = inputFor(btc, "sig-fp");
  const first = await signals.issue(base);
  assert.equal(first.created, true);
  const stored = (await db.query("SELECT issuance_fingerprint, issuance_fingerprint_version FROM vie.signals WHERE signal_id = $1", [first.signalUuid])).rows[0];
  assert.deepEqual(stored, { issuance_fingerprint: issuanceFingerprint(base), issuance_fingerprint_version: ISSUANCE_FINGERPRINT_VERSION });
  assert.match(stored.issuance_fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(await evidenceCount(), 1);

  const replay = await signals.issue(base);
  assert.deepEqual(replay, { signalUuid: first.signalUuid, created: false });
  // Exact decimal normalisation and key order do not change identity.
  const equivalent = inputFor(btc, "sig-fp", { entryReferencePrice: "100.000", initialStopPrice: "90.0", quantity: "1.00" },
    { evidence: { nested: { a: [1, "x"], b: 2 }, configHash: "c".repeat(64), runKey: "it" } });
  assert.equal(issuanceFingerprint(equivalent), issuanceFingerprint(base));
  assert.deepEqual(await signals.issue(equivalent), { signalUuid: first.signalUuid, created: false });
  assert.equal(await evidenceCount(), 1, "replay writes no evidence snapshot");

  await signals.ensureStrategyVersion("VIE-S05", "s05-v2", "it", {}, {});
  const fieldChanges = {
    strategyVersion: "s05-v2", configHash: "d".repeat(64), issuedAtMs: T0 + DAY + 60_001, sourceCandleOpenTimeMs: T0 + 1,
    entryReferencePrice: "100.01", initialStopPrice: "89.99", quantity: "2", entryDeadlineMs: T0 + 2 * DAY + 1, dataSnapshotRef: "candles:other"
  };
  for (const [field, value] of Object.entries(fieldChanges)) {
    await rejectsCode(() => signals.issue(inputFor(btc, "sig-fp", { [field]: value })), "issuance_conflict", "changed " + field + " must conflict");
  }
  const contextChanges = {
    candleSeriesId: btcImport.seriesId, recordClass: "backtest", researchRunId: "00000000-0000-4000-8000-000000000001",
    evidence: { runKey: "it", configHash: "c".repeat(64), nested: { b: 3, a: [1, "x"] } },
    sourceReferences: ["manifest:m1", "candles:abc"]
  };
  for (const [field, value] of Object.entries(contextChanges)) {
    await rejectsCode(() => signals.issue(inputFor(btc, "sig-fp", {}, { [field]: value })), "issuance_conflict", "changed context " + field + " must conflict");
  }
  // Identity fields that disagree with the series are rejected before any comparison or write.
  for (const [field, value] of Object.entries({ venue: "bybit", productType: "linear_perpetual", symbol: "ETHUSDT", timeframe: "4h" })) {
    await rejectsCode(() => signals.issue(inputFor(btc, "sig-fp", { [field]: value })), "series_identity_mismatch", "changed " + field + " must be a series mismatch");
  }
  // Consistent identity change (issuance + series both ETH) is still a conflict for the same key.
  await rejectsCode(() => signals.issue(inputFor(eth, "sig-fp", { symbol: "ETHUSDT" })), "issuance_conflict");
  assert.equal(await signalCount(), 1);
  assert.equal(await evidenceCount(), 1, "conflicts write nothing");
});

test("[I2] series identity is validated before any evidence snapshot or signal is created", async () => {
  const { signals, btc, eth } = await fresh();
  await rejectsCode(() => signals.issue(inputFor(eth, "sig-series")), "series_identity_mismatch");
  await rejectsCode(() => signals.issue(inputFor(btc, "sig-series", { timeframe: "1h" })), "series_identity_mismatch");
  await rejectsCode(() => signals.issue(inputFor({ seriesId: "00000000-0000-4000-8000-0000000000ff" }, "sig-series")), "unknown_series");
  await assert.rejects(() => signals.issue(inputFor(btc, "sig-series", { initialStopPrice: "101" })), /invalid_stop/, "domain validation precedes writes");
  assert.equal(await signalCount(), 0);
  assert.equal(await evidenceCount(), 0);
  assert.equal((await signals.issue(inputFor(btc, "sig-series"))).created, true);
});

test("[I3] concurrent identical issuance creates one signal and one evidence snapshot; concurrent conflicting issuance has one winner", async () => {
  const { signals, btc } = await fresh();
  const results = await Promise.all(Array.from({ length: 10 }, () => new SignalLifecycleRepository(db).issue(inputFor(btc, "sig-race"))));
  assert.equal(results.filter(r => r.created).length, 1, "exactly one creator");
  assert.equal(new Set(results.map(r => r.signalUuid)).size, 1, "all callers see the same signal");
  assert.equal(await signalCount(), 1);
  assert.equal(await evidenceCount(), 1);

  const variants = ["89", "88", "87", "86", "85", "84"];
  const settled = await Promise.allSettled(variants.map(stop => signals.issue(inputFor(btc, "sig-race-2", { initialStopPrice: stop }))));
  const won = settled.filter(s => s.status === "fulfilled");
  assert.equal(won.length, 1, "one conflicting issuance wins");
  for (const s of settled.filter(x => x.status === "rejected")) {
    assert.ok(s.reason instanceof SignalConflictError && s.reason.code === "issuance_conflict", String(s.reason));
  }
  const winnerStop = (await db.query("SELECT stop_price::text FROM vie.signals WHERE deduplication_key = 'sig-race-2'")).rows[0].stop_price;
  assert.equal(variants[settled.findIndex(s => s.status === "fulfilled")], winnerStop, "the stored row is the winner's, unaltered");
  assert.equal(await evidenceCount(), 2);
});

test("[I4] rollback leaves neither signal nor evidence snapshot; a restarted writer then issues cleanly", async () => {
  const { signals, btc } = await fresh();
  await assert.rejects(() => db.withTransaction(async c => {
    await signals.issue(inputFor(btc, "sig-rollback"), c);
    throw new Error("simulated crash after issue");
  }), /simulated crash/);
  assert.equal(await signalCount(), 0);
  assert.equal(await evidenceCount(), 0, "no orphan evidence snapshot");
  const restarted = new SignalLifecycleRepository(db);
  assert.equal((await restarted.issue(inputFor(btc, "sig-rollback"))).created, true);
  assert.equal(await evidenceCount(), 1);
});

async function insertLegacy(seriesRecord, input) {
  // Exactly what a pre-008 writer stored: same row, no fingerprint.
  const i = input.issuance;
  const ev = (await db.query(`INSERT INTO vie.evidence_snapshots (evidence_type, source_references, evidence_payload)
    VALUES ('signal_issuance', $1::jsonb, $2::jsonb) RETURNING evidence_snapshot_id`, [JSON.stringify(input.sourceReferences), JSON.stringify(input.evidence)])).rows[0];
  return (await db.query(
    `INSERT INTO vie.signals (deduplication_key, strategy_id, strategy_version, mapping_id, candle_series_id, record_class, research_run_id,
       direction, signal_state, timeframe_seconds, entry_type, entry_price, stop_price, target_prices, invalidation_rule_version, issued_at, expires_at,
       evidence_snapshot_id, source_candle_open_time, config_hash, data_snapshot_ref, signal_quantity, entry_deadline, lifecycle_version,
       current_stop_price, closed_quantity, remaining_quantity, last_event_sequence)
     VALUES ($1, $2, $3, NULL, $4, 'forward_shadow', NULL, 'long', 'qualified', 86400, 'next_candle_open', $5, $6, '[]'::jsonb, 'x', $7, $8, $9, $10, $11, $12,
       $13, $8, 'vie-signal-lifecycle-v1', $6, 0, $13, 0) RETURNING signal_id`,
    [i.signalId, i.strategyId, i.strategyVersion, seriesRecord.seriesId, i.entryReferencePrice, i.initialStopPrice, new Date(i.issuedAtMs), new Date(i.entryDeadlineMs),
      ev.evidence_snapshot_id, new Date(i.sourceCandleOpenTimeMs), i.configHash, i.dataSnapshotRef, i.quantity]
  )).rows[0].signal_id;
}

test("[I5] legacy rows: the fingerprint is set only after the stored issuance and context are proven equivalent", async () => {
  const { signals, btc } = await fresh();
  const legacyInput = inputFor(btc, "sig-legacy");
  const uuid = await insertLegacy(btc, legacyInput);
  // An active legacy signal: the fingerprint can still be established without touching the projection.
  await signals.appendEvent("sig-legacy", { type: "entry_filled", eventId: "l1", sequence: 1, occurredAtMs: T0 + DAY + 60_000, sourceCandleOpenTimeMs: null, referencePrice: "100", fillPrice: "100" });
  const conflicting = inputFor(btc, "sig-legacy", {}, { sourceReferences: ["candles:abc"] });
  await rejectsCode(() => signals.issue(conflicting), "issuance_conflict");
  assert.equal((await db.query("SELECT issuance_fingerprint FROM vie.signals WHERE signal_id = $1", [uuid])).rows[0].issuance_fingerprint, null, "no fingerprint without proof");
  const evidenceBefore = await evidenceCount();
  assert.deepEqual(await signals.issue(legacyInput), { signalUuid: uuid, created: false });
  const row = (await db.query("SELECT issuance_fingerprint, issuance_fingerprint_version, signal_state, last_event_sequence FROM vie.signals WHERE signal_id = $1", [uuid])).rows[0];
  assert.deepEqual(row, { issuance_fingerprint: issuanceFingerprint(legacyInput), issuance_fingerprint_version: ISSUANCE_FINGERPRINT_VERSION, signal_state: "active", last_event_sequence: 1 });
  assert.equal(await evidenceCount(), evidenceBefore);
  await rejectsCode(() => signals.issue(conflicting), "issuance_conflict", "after establishment the fingerprint decides");
  await assert.rejects(() => db.query("UPDATE vie.signals SET issuance_fingerprint = $2 WHERE signal_id = $1", [uuid, "e".repeat(64)]), /immutable once established/);
});

test("[I9] a failed append rolls back event and projection together; the migration runner re-applies 001-008 idempotently with checksums", async () => {
  const { signals, btc } = await fresh();
  await signals.issue(inputFor(btc, "sig-append"));
  const snapshot = async () => (await db.query(
    "SELECT signal_state, current_stop_price::text, last_event_sequence, (SELECT count(*)::int FROM vie.signal_events e WHERE e.signal_id = s.signal_id) AS events FROM vie.signals s WHERE deduplication_key = 'sig-append'")).rows[0];
  const before = await snapshot();
  await assert.rejects(() => db.withTransaction(async c => {
    await signals.appendEvent("sig-append", { type: "entry_filled", eventId: "ra1", sequence: 1, occurredAtMs: T0 + DAY + 60_000, sourceCandleOpenTimeMs: null, referencePrice: "100", fillPrice: "100" }, c);
    throw new Error("simulated failure after append");
  }), /simulated failure/);
  assert.deepEqual(await snapshot(), before, "neither the event nor the projection survives");
  await assert.rejects(() => signals.appendEvent("sig-append", { type: "entry_filled", eventId: "ra2", sequence: 1, occurredAtMs: T0 + 3 * DAY, sourceCandleOpenTimeMs: null, referencePrice: "100", fillPrice: "100" }), /entry_window_elapsed/);
  assert.deepEqual(await snapshot(), before, "a rejected append writes nothing");

  const files = await loadMigrationFiles(MIGRATIONS);
  await applyMigrations(db, files);
  await applyMigrations(db, files);
  const status = await validateSchema(db, files);
  assert.equal(status.status, "ok");
  assert.ok(status.versions.includes("008_signal_lifecycle_integrity"));
  assert.equal((await db.query("SELECT checksum FROM vie.schema_migrations WHERE version = '008_signal_lifecycle_integrity'")).rows[0].checksum,
    files.find(f => f.version === "008_signal_lifecycle_integrity").checksum);
  const tampered = files.map(f => (f.version === "008_signal_lifecycle_integrity" ? { ...f, checksum: "0".repeat(64) } : f));
  assert.ok((await validateSchema(db, tampered)).problems.some(p => p.startsWith("checksum_mismatch:008")), "an edited 008 is detected");
  assert.deepEqual(await snapshot(), before, "re-applying migrations rewrites no signal data");
});

// ---- Direct SQL: the signal and every event are written without the repository. ----
async function directSignal(seriesRecord, key) {
  return insertLegacy(seriesRecord, inputFor(seriesRecord, key));
}
const EVENT_SQL = `INSERT INTO vie.signal_events (signal_id, event_type, from_state, to_state, event_time, event_payload, sequence_no, event_key, source_candle_open_time)
  VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`;
const at = offset => new Date(T0 + DAY + 60_000 + offset);
async function attempt(statements) {
  const c = await db.pool.connect();
  try {
    await c.query("BEGIN");
    for (const [sql, params] of statements) await c.query(sql, params);
    await c.query("SET CONSTRAINTS ALL IMMEDIATE");
    await c.query("COMMIT");
    return null;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    return err;
  } finally {
    c.release();
  }
}
async function mustReject(label, statements, pattern) {
  const err = await attempt(statements);
  assert.ok(err !== null, label + ": must be rejected");
  assert.match(String(err.message), pattern, label);
}

test("[I6] the database rejects every invalid lifecycle event and projection written by direct SQL", async () => {
  const { btc } = await fresh();
  const active = await directSignal(btc, "d-active");
  const qualified = await directSignal(btc, "d-qualified");
  const ev = (sig, type, from, to, offset, payload, seq, key, candle = null) => [EVENT_SQL, [sig, type, from, to, at(offset), JSON.stringify(payload), seq, key, candle]];
  const proj = (sig, sets) => ["UPDATE vie.signals SET " + sets + " WHERE signal_id = $1", [sig]];
  // Valid entry for d-active (event + projection in one transaction).
  assert.equal(await attempt([ev(active, "entry_filled", "qualified", "active", 0, { reference_price: "100", fill_price: "100" }, 1, "e1"),
    proj(active, "signal_state = 'active', last_event_sequence = 1")]), null);
  const adj = { previous_stop: "90", new_stop: "95", reason: "trail", rule: "r", reference_price: "110" };
  const candle = new Date(T0 + DAY);
  const cases = [
    ["wrong from_state", [ev(active, "stop_adjusted", "qualified", "active", DAY, adj, 2, "k", candle)], /from_state_mismatch/],
    ["illegal transition", [ev(active, "entry_filled", "active", "active", DAY, { reference_price: "100", fill_price: "100" }, 2, "k")], /illegal_transition/],
    ["sequence gap", [ev(active, "stop_adjusted", "active", "active", DAY, adj, 3, "k", candle)], /does not follow/],
    ["conflicting event-key reuse", [ev(active, "stop_adjusted", "active", "active", DAY, adj, 2, "e1", candle)], /signal_events_key_unique/],
    ["earlier timestamp", [ev(active, "stop_adjusted", "active", "active", -1, adj, 2, "k", candle)], /event_time_before_previous_event/],
    ["expiry before deadline", [ev(qualified, "expired", "qualified", "expired", DAY - 60_001, { reason: "x" }, 1, "k")], /expired_before_deadline/],
    ["entry after deadline", [ev(qualified, "entry_filled", "qualified", "active", DAY - 59_999, { reference_price: "100", fill_price: "100" }, 1, "k")], /entry_after_deadline/],
    ["stop adjust before entry", [ev(qualified, "stop_adjusted", "qualified", "active", 1, adj, 1, "k", candle)], /illegal_transition/],
    ["previous != effective stop", [ev(active, "stop_adjusted", "active", "active", DAY, { ...adj, previous_stop: "91" }, 2, "k", candle)], /previous_stop_not_effective_stop/],
    ["loosening stop", [ev(active, "stop_adjusted", "active", "active", DAY, { ...adj, new_stop: "89" }, 2, "k", candle)], /stop_not_tightened/],
    ["unchanged stop", [ev(active, "stop_adjusted", "active", "active", DAY, { ...adj, new_stop: "90.000" }, 2, "k", candle)], /stop_not_tightened/],
    ["stop >= reference", [ev(active, "stop_adjusted", "active", "active", DAY, { ...adj, new_stop: "110" }, 2, "k", candle)], /stop_not_below_reference/],
    ["missing source candle", [ev(active, "stop_adjusted", "active", "active", DAY, adj, 2, "k", null)], /missing_source_candle/],
    ["stale source candle", [ev(active, "stop_adjusted", "active", "active", DAY, adj, 2, "k", new Date(T0))], /stale_source_candle/],
    ["partial quantity mismatch", [ev(active, "partial_exit", "active", "active", DAY, { quantity: "0.3", remaining_quantity: "0.6", reference_price: "1", fill_price: "1", reason: "t" }, 2, "k")], /remaining_quantity_mismatch/],
    ["partial closes all", [ev(active, "partial_exit", "active", "active", DAY, { quantity: "1", remaining_quantity: "0.1", reference_price: "1", fill_price: "1", reason: "t" }, 2, "k")], /partial_exit_closes_position/],
    ["final quantity mismatch", [ev(active, "rule_exit", "active", "exited", DAY, { reason: "r", reference_price: "1", fill_price: "1", quantity: "0.9" }, 2, "k")], /final_quantity_mismatch/],
    ["stop price != effective stop", [ev(active, "stop_hit", "active", "stopped", DAY, { stop_kind: "initial", stop_price: "91", fill_price: "91", quantity: "1" }, 2, "k")], /stop_price_not_effective_stop/],
    ["wrong initial/trailing kind", [ev(active, "stop_hit", "active", "stopped", DAY, { stop_kind: "trailing", stop_price: "90", fill_price: "90", quantity: "1" }, 2, "k")], /stop_kind_mismatch/],
    ["trailing kind required after adjustment", [ev(active, "stop_adjusted", "active", "active", DAY, adj, 2, "k1", candle), proj(active, "current_stop_price = 95, last_event_sequence = 2"),
      ev(active, "stop_hit", "active", "stopped", 2 * DAY, { stop_kind: "initial", stop_price: "95", fill_price: "95", quantity: "1" }, 3, "k2")], /stop_kind_mismatch/],
    ["projection changed without event", [proj(active, "current_stop_price = 95")], /exactly one appended event/],
    ["projection advanced without event", [proj(active, "current_stop_price = 95, last_event_sequence = 2")], /inconsistent with its event history/],
    ["event without projection", [ev(active, "stop_adjusted", "active", "active", DAY, adj, 2, "k", candle)], /inconsistent with its event history: last_event_sequence/],
    ["wrong projection", [ev(active, "stop_adjusted", "active", "active", DAY, adj, 2, "k", candle), proj(active, "current_stop_price = 94, last_event_sequence = 2")], /current_stop/],
    ["wrong projected quantity", [ev(active, "partial_exit", "active", "active", DAY, { quantity: "0.4", remaining_quantity: "0.6", reference_price: "1", fill_price: "1", reason: "t" }, 2, "k"),
      proj(active, "closed_quantity = 0.5, remaining_quantity = 0.5, last_event_sequence = 2")], /closed_quantity/],
    ["mismatched terminal reason", [ev(active, "rule_exit", "active", "exited", DAY, { reason: "s05_rule_exit", reference_price: "1", fill_price: "1", quantity: "1" }, 2, "k"),
      proj(active, "signal_state = 'exited', closed_quantity = 1, remaining_quantity = 0, last_event_sequence = 2, terminal_reason = 'other'")], /terminal_reason/],
    ["history edit", [["UPDATE vie.signal_events SET event_time = now() WHERE signal_id = $1", [active]]], /append-only/],
    ["history delete", [["DELETE FROM vie.signal_events WHERE signal_id = $1", [active]]], /append-only/]
  ];
  for (const [label, statements, pattern] of cases) await mustReject(label, statements, pattern);
  // A valid terminal exit, then: events after a terminal state are rejected.
  assert.equal(await attempt([ev(active, "rule_exit", "active", "exited", DAY, { reason: "s05_rule_exit", reference_price: "101", fill_price: "101", quantity: "1" }, 2, "x"),
    proj(active, "signal_state = 'exited', closed_quantity = 1, remaining_quantity = 0, last_event_sequence = 2, terminal_reason = 's05_rule_exit'")]), null);
  await mustReject("event after terminal", [ev(active, "cancelled", "exited", "cancelled", 2 * DAY, { reason: "late" }, 3, "late")], /terminal/);
  assert.equal(await count("SELECT count(*)::int AS n FROM vie.signal_events WHERE signal_id = ANY($1::uuid[])", [[active, qualified]]), 2, "rejections leave no rows");
  assert.equal(await count("SELECT count(*)::int AS n FROM vie.signals WHERE vie.signal_projection_mismatch(signal_id) IS NOT NULL"), 0);
});

test("[I7] migration 008 refuses to install over an invalid existing history and rewrites nothing", async () => {
  const { signals, btc } = await fresh();
  await signals.issue(inputFor(btc, "m-ok"));
  await signals.appendEvent("m-ok", { type: "entry_filled", eventId: "m1", sequence: 1, occurredAtMs: T0 + DAY + 60_000, sourceCandleOpenTimeMs: null, referencePrice: "100", fillPrice: "100" });
  const down = readFileSync(path.join(MIGRATIONS, "008_signal_lifecycle_integrity.down.sql"), "utf8");
  const up = readFileSync(path.join(MIGRATIONS, "008_signal_lifecycle_integrity.up.sql"), "utf8");
  await db.query(down);
  await db.query(up);
  assert.equal(await count("SELECT count(*)::int AS n FROM vie.schema_migrations WHERE version = '008_signal_lifecycle_integrity'"), 1, "valid data: down/up round-trip");
  await db.query(down);
  // Under 004 rules alone, a wrong-kind stop hit (initial stop, declared trailing) is accepted.
  const uuid = (await db.query("SELECT signal_id FROM vie.signals WHERE deduplication_key = 'm-ok'")).rows[0].signal_id;
  await db.withTransaction(async c => {
    await c.query(EVENT_SQL, [uuid, "stop_hit", "active", "stopped", new Date(T0 + 2 * DAY), JSON.stringify({ stop_kind: "trailing", stop_price: "90", fill_price: "90", quantity: "1" }), 2, "bad", null]);
    await c.query("UPDATE vie.signals SET signal_state = 'stopped', closed_quantity = 1, remaining_quantity = 0, last_event_sequence = 2, terminal_reason = 'trailing_stop_hit' WHERE signal_id = $1", [uuid]);
  });
  await assert.rejects(() => db.query(up), /violates the lifecycle contract: stop_kind_mismatch/);
  assert.equal(await count("SELECT count(*)::int AS n FROM vie.schema_migrations WHERE version = '008_signal_lifecycle_integrity'"), 0, "008 not installed");
  assert.equal(await count("SELECT count(*)::int AS n FROM vie.signal_events WHERE event_key = 'bad'"), 1, "nothing rewritten");
});

// ---- End-to-end lifecycles through the repository, reloaded and replayed, across restarts. ----
const ISS = T0 + DAY + 60_000;
const entryEv = (seq = 1) => ({ type: "entry_filled", eventId: "entry", sequence: seq, occurredAtMs: ISS, sourceCandleOpenTimeMs: T0 + DAY, referencePrice: "100", fillPrice: "100.05" });
const adjustEv = (seq, prev, next, day, ref) => ({ type: "stop_adjusted", eventId: "adj" + seq, sequence: seq, occurredAtMs: T0 + (day + 1) * DAY + 60_000, sourceCandleOpenTimeMs: T0 + day * DAY,
  previousStop: prev, newStop: next, reason: "trail", rule: "s05-v1:stop", referencePrice: ref });
const partialEv = (seq, q, rem, day) => ({ type: "partial_exit", eventId: "part" + seq, sequence: seq, occurredAtMs: T0 + day * DAY + 60_000, sourceCandleOpenTimeMs: T0 + (day - 1) * DAY,
  quantity: q, remainingQuantity: rem, referencePrice: "112", fillPrice: "111.9", reason: "score_decline" });
const SCENARIOS = {
  "life-rule-exit": [entryEv(), adjustEv(2, "90", "95", 1, "110"), adjustEv(3, "95", "99.5", 2, "112"), partialEv(4, "0.25", "0.75", 4), partialEv(5, "0.25", "0.5", 5),
    { type: "rule_exit", eventId: "exit", sequence: 6, occurredAtMs: T0 + 6 * DAY + 60_000, sourceCandleOpenTimeMs: T0 + 5 * DAY, reason: "ensemble_score_below_exit_threshold", referencePrice: "113", fillPrice: "112.9", quantity: "0.5" }],
  "life-initial-stop": [entryEv(),
    { type: "stop_hit", eventId: "stop", sequence: 2, occurredAtMs: T0 + 2 * DAY, sourceCandleOpenTimeMs: T0 + 2 * DAY, stopKind: "initial", stopPrice: "90", fillPrice: "89.9", quantity: "1", referencePrice: "89.95" }],
  "life-trailing-stop": [entryEv(), adjustEv(2, "90", "95", 1, "110"), partialEv(3, "0.5", "0.5", 3),
    { type: "stop_hit", eventId: "stop", sequence: 4, occurredAtMs: T0 + 4 * DAY, sourceCandleOpenTimeMs: T0 + 4 * DAY, stopKind: "trailing", stopPrice: "95", fillPrice: "95", quantity: "0.5" }],
  "life-expired": [{ type: "expired", eventId: "exp", sequence: 1, occurredAtMs: T0 + 2 * DAY, sourceCandleOpenTimeMs: null, reason: "entry_window_elapsed" }],
  "life-invalidated": [{ type: "invalidated", eventId: "inv", sequence: 1, occurredAtMs: ISS + 1000, sourceCandleOpenTimeMs: null, reason: "data_quality_degraded" }],
  "life-cancelled": [{ type: "cancelled", eventId: "can", sequence: 1, occurredAtMs: ISS + 2000, sourceCandleOpenTimeMs: null, reason: "operator_cancelled" }]
};
const EXPECTED = {
  "life-rule-exit": ["exited", "99.5", "1", "0", "ensemble_score_below_exit_threshold"],
  "life-initial-stop": ["stopped", "90", "1", "0", "initial_stop_hit"],
  "life-trailing-stop": ["stopped", "95", "1", "0", "trailing_stop_hit"],
  "life-expired": ["expired", "90", "0", "1", "entry_window_elapsed"],
  "life-invalidated": ["invalidated", "90", "0", "1", "data_quality_degraded"],
  "life-cancelled": ["cancelled", "90", "0", "1", "operator_cancelled"]
};
const scopedEvents = (key, events) => events.map(e => ({ ...e, eventId: key + ":" + e.eventId }));

async function verifyAll(repo, label) {
  const bulk = new Map((await repo.loadAll("forward_shadow")).map(s => [s.issuance.signalId, s]));
  for (const [key, raw] of Object.entries(SCENARIOS)) {
    const events = scopedEvents(key, raw);
    const issuance = issuanceFor(key);
    const expectedView = replaySignalLifecycle(issuance, events);
    const loaded = await repo.load(key);
    assert.deepEqual(loaded.events, events, label + " " + key + ": events round-trip exactly");
    assert.deepEqual(replaySignalLifecycle(loaded.issuance, loaded.events), expectedView, label + " " + key + ": reload replays identically");
    assert.deepEqual([loaded.view.state, loaded.view.currentStop, loaded.view.closedQuantity, loaded.view.remainingQuantity, loaded.view.terminalReason], EXPECTED[key], label + " " + key);
    const fromBulk = bulk.get(key);
    assert.deepEqual(fromBulk.events, loaded.events, label + " " + key + ": loadAll == load");
    assert.deepEqual(fromBulk.issuance, loaded.issuance);
    const p = (await db.query(`SELECT s.signal_state, s.current_stop_price::text, s.closed_quantity::text, s.remaining_quantity::text, s.last_event_sequence, s.terminal_reason,
        h.state, h.effective_stop::text, h.closed_quantity::text AS h_closed, h.remaining_quantity::text AS h_remaining, h.terminal_reason AS h_reason,
        vie.signal_projection_mismatch(s.signal_id) AS mismatch
      FROM vie.signals s CROSS JOIN LATERAL vie.signal_history_state(s.signal_id, NULL) h WHERE s.deduplication_key = $1`, [key])).rows[0];
    assert.equal(p.mismatch, null, label + " " + key + ": projection reconciles");
    const v = expectedView;
    assert.deepEqual([p.signal_state, dec(p.current_stop_price), dec(p.closed_quantity), dec(p.remaining_quantity), p.last_event_sequence, p.terminal_reason],
      [v.state, v.currentStop, v.closedQuantity, v.remainingQuantity, v.lastSequence, v.terminalReason], label + " " + key + ": stored projection == domain view");
    assert.deepEqual([p.state, dec(p.effective_stop), dec(p.h_closed), dec(p.h_remaining), p.h_reason],
      [v.state, v.currentStop, v.closedQuantity, v.remainingQuantity, v.terminalReason], label + " " + key + ": SQL history replay == domain replay");
  }
}
async function replayEverything(writer, repo) {
  for (const [key, raw] of Object.entries(SCENARIOS)) {
    assert.equal((await repo.issue(inputFor(await seriesOf(), key))).created, false);
    for (const e of scopedEvents(key, raw)) assert.equal(await repo.appendEvent(key, e), "duplicate");
  }
  const r = await writer.appendWithNotification("life-rule-exit", scopedEvents("life-rule-exit", SCENARIOS["life-rule-exit"])[0], intentFor("life-rule-exit:entry"));
  assert.deepEqual([r.event, r.notification], ["duplicate", "duplicate"]);
}
let btcRecord;
const seriesOf = async () => btcRecord;
const intentFor = key => ({ ...testIntent(key), sourceKind: "signal_event", strategyId: "VIE-S05", strategyVersion: "s05-v1", notificationType: "triggered_signal",
  dataClass: "synthetic", dataQualityState: "valid", initialStatus: "suppressed", suppressionReason: "strategy_not_approved:VIE-S05" });
async function stateHash() {
  return (await db.query(`SELECT
    (SELECT md5(string_agg(x::text, E'\\n' ORDER BY x::text)) FROM vie.signals x) AS signals,
    (SELECT md5(string_agg(x::text, E'\\n' ORDER BY x::text)) FROM vie.signal_events x) AS events,
    (SELECT md5(string_agg(x::text, E'\\n' ORDER BY x::text)) FROM vie.evidence_snapshots x) AS evidence,
    (SELECT md5(coalesce(string_agg(x::text, E'\\n' ORDER BY x::text), '')) FROM vie.notification_outbox x) AS outbox,
    (SELECT md5(coalesce(string_agg(x::text, E'\\n' ORDER BY x::text), '')) FROM vie.signal_simulation_runs x) AS simulations`)).rows[0];
}
async function restartPostgres() {
  await db.close();
  const container = process.env.VIE_TEST_PG_CONTAINER;
  if (container !== undefined && container !== "") {
    execFileSync("docker", ["restart", container], { stdio: "ignore" });
    for (let i = 0; i < 60; i += 1) {
      try { execFileSync("docker", ["exec", container, "pg_isready", "-U", "vie_it"], { stdio: "ignore" }); break; } catch { await new Promise(r => setTimeout(r, 1000)); }
    }
  }
  db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 12 });
  for (let i = 0; i < 30; i += 1) { try { await db.query("SELECT 1"); break; } catch { await new Promise(r => setTimeout(r, 1000)); } }
}

test("[I8] end-to-end lifecycles (rule exit with trailing+partials, initial stop, trailing stop, expiry, invalidation, cancellation): reload, replay, compare, restart PostgreSQL + worker, repeat", async () => {
  const { signals, btc } = await fresh();
  btcRecord = btc;
  const writer = new NotifyingSignalWriter(db);
  for (const [key, raw] of Object.entries(SCENARIOS)) {
    const events = scopedEvents(key, raw);
    if (key === "life-rule-exit") {
      await writer.issueWithNotification(inputFor(btc, key), { ...intentFor(key + ":issue"), sourceKind: "signal_issuance", notificationType: "qualified_signal" });
      await writer.appendWithNotification(key, events[0], intentFor(key + ":entry"));
      for (const e of events.slice(1)) assert.equal(await signals.appendEvent(key, e), "applied");
    } else {
      assert.equal((await signals.issue(inputFor(btc, key))).created, true);
      for (const e of events) assert.equal(await signals.appendEvent(key, e), "applied");
    }
  }
  await verifyAll(signals, "initial");
  const before = await stateHash();
  await replayEverything(writer, signals);
  assert.deepEqual(await stateHash(), before, "replay changes nothing (signals, events, evidence, outbox, simulations)");
  assert.equal(await count("SELECT count(*)::int AS n FROM vie.notification_outbox"), 2, "exactly one intent per notifying write");

  await restartPostgres();
  const restartedRepo = new SignalLifecycleRepository(db);
  const restartedWriter = new NotifyingSignalWriter(db);
  await verifyAll(restartedRepo, "after restart");
  assert.deepEqual(await stateHash(), before, "restart changes nothing");
  await replayEverything(restartedWriter, restartedRepo);
  assert.deepEqual(await stateHash(), before, "replay after restart changes nothing; no duplicate notification intent");
  // Terminal signals reject further events after restart too.
  await assert.rejects(() => restartedRepo.appendEvent("life-cancelled", { type: "entry_filled", eventId: "late", sequence: 2, occurredAtMs: T0 + 3 * DAY, sourceCandleOpenTimeMs: null, referencePrice: "1", fillPrice: "1" }), /terminal/);
});
