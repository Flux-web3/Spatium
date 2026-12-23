import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { MockTelegramSender, renderMessage } from "../../packages/notifications/dist/index.js";
import {
  AlertRepository, Database, LeaseLostError, NotifyingSignalWriter, OutboxConflictError, OutboxRepository, RetentionRepository, SignalLifecycleRepository
} from "../../packages/persistence/dist/index.js";
import { buildIntent, observeHealth, runDeliveryPass } from "../../apps/worker/dist/notification-service.js";
import { applyRetention, draftRetentionPolicy, planRetention, reconcileRetention } from "../../apps/worker/dist/retention-service.js";
import { integritySummary } from "../../apps/worker/dist/backup/engine.js";
import { LAST_CLOSE, buildFixture, testIntent } from "./durability-fixture.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
let db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 8 });
test.after(async () => { await db.close(); });

const PASS = { workerId: "it-worker", leaseMs: 60_000, batchSize: 20, minIntervalMs: 0, retry: { baseMs: 1_000, maxMs: 10_000 } };

async function firstForwardSignal() {
  const all = await new SignalLifecycleRepository(db).loadAll("forward_shadow");
  assert.ok(all.length > 0, "fixture has forward-shadow signals");
  return all[0];
}

function newIssuance(stored, suffix) {
  return { issuance: { ...stored.issuance, signalId: stored.issuance.signalId + ":" + suffix }, candleSeriesId: stored.seriesId, recordClass: "forward_shadow",
    researchRunId: null, evidence: { test: true }, sourceReferences: ["test:" + suffix] };
}

function signalIntent(key, stored, text = "signal " + key) {
  return { ...testIntent(key), sourceKind: "signal_issuance", strategyId: stored.issuance.strategyId, strategyVersion: stored.issuance.strategyVersion,
    notificationType: "qualified_signal", renderedText: text, dataClass: "synthetic", dataQualityState: "valid", initialStatus: "suppressed",
    suppressionReason: "strategy_not_approved:" + stored.issuance.strategyId };
}

async function tableHash(tables) {
  const s = await integritySummary(db);
  return Object.fromEntries(tables.map(t => [t, s.tables[t]]));
}

test("[1][2][3][4] signal issuance/event and notification intent commit atomically; rollback leaves neither; enqueue is idempotent; conflicts are rejected", async () => {
  await buildFixture(db, { full: false });
  const stored = await firstForwardSignal();
  const writer = new NotifyingSignalWriter(db);
  const outboxCount = async () => Number((await db.query("SELECT count(*) FROM vie.notification_outbox")).rows[0].count);
  const before = await outboxCount();
  const created = await writer.issueWithNotification(newIssuance(stored, "it1"), signalIntent("issue:it1", stored));
  assert.equal(created.created, true);
  assert.equal(created.notification, "created");
  assert.equal(await outboxCount(), before + 1);
  const row = (await db.query("SELECT signal_id, delivery_status, suppression_reason, strategy_id, data_class FROM vie.notification_outbox WHERE notification_id = $1", [created.notificationId])).rows[0];
  assert.equal(row.signal_id, created.signalUuid);
  assert.equal(row.delivery_status, "suppressed", "unapproved strategy: recorded, not deliverable");
  assert.match(row.suppression_reason, /strategy_not_approved/);
  // Replay: no duplicate signal, no duplicate intent.
  const again = await writer.issueWithNotification(newIssuance(stored, "it1"), signalIntent("issue:it1", stored));
  assert.equal(again.created, false);
  assert.equal(again.notification, "duplicate");
  assert.equal(await outboxCount(), before + 1);
  // Conflicting idempotency payload is rejected, and the signal issued in the same transaction rolls back.
  await assert.rejects(() => writer.issueWithNotification(newIssuance(stored, "it2"), signalIntent("issue:it1", stored, "different text")), OutboxConflictError);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.signals WHERE deduplication_key = $1", [stored.issuance.signalId + ":it2"])).rows[0].n, 0, "rollback leaves no signal");
  assert.equal(await outboxCount(), before + 1, "rollback leaves no intent");
  // A failing signal write rolls back the intent too.
  await assert.rejects(() => writer.issueWithNotification({ ...newIssuance(stored, "it1"), issuance: { ...newIssuance(stored, "it1").issuance, initialStopPrice: "1" } }, signalIntent("issue:it3", stored)));
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.notification_outbox WHERE idempotency_key = 'issue:it3'")).rows[0].n, 0);
  // Lifecycle event + intent in one transaction.
  const iss = newIssuance(stored, "it1").issuance;
  const event = { type: "entry_filled", eventId: iss.signalId + ":entry", sequence: 1, occurredAtMs: iss.issuedAtMs + 1000, sourceCandleOpenTimeMs: null,
    referencePrice: iss.entryReferencePrice, fillPrice: iss.entryReferencePrice };
  const appended = await writer.appendWithNotification(iss.signalId, event, { ...signalIntent("event:it1", stored), notificationType: "triggered_signal" });
  assert.equal(appended.event, "applied");
  const link = (await db.query("SELECT o.signal_event_id, e.event_key FROM vie.notification_outbox o JOIN vie.signal_events e ON e.signal_event_id = o.signal_event_id WHERE o.notification_id = $1", [appended.notificationId])).rows[0];
  assert.equal(link.event_key, event.eventId);
  const replay = await writer.appendWithNotification(iss.signalId, event, { ...signalIntent("event:it1", stored), notificationType: "triggered_signal" });
  assert.deepEqual([replay.event, replay.notification], ["duplicate", "duplicate"]);
});

test("[5][6][7][8][9][10] concurrent claims are disjoint, leases expire safely, restart loses nothing, acks are idempotent, history is append-only", async () => {
  await buildFixture(db, { full: false });
  const outbox = new OutboxRepository(db);
  for (let i = 0; i < 12; i += 1) await outbox.enqueue(testIntent("claim:" + i));
  const [a, b] = await Promise.all([outbox.claim("w1", 60_000, 8), outbox.claim("w2", 60_000, 8)]);
  const ids = [...a, ...b].map(x => x.notificationId);
  assert.equal(new Set(ids).size, ids.length, "no item claimed twice");
  assert.equal(ids.length, 12);
  assert.equal((await outbox.claim("w3", 60_000, 5)).length, 0, "nothing claimable while valid leases exist");
  // Worker w1 sends one item then crashes; w2 crashes before sending.
  await outbox.markSending(a[0].notificationId, a[0].leaseToken, "w1");
  await assert.rejects(() => outbox.markSending(a[0].notificationId, b[0].leaseToken, "w2"), LeaseLostError, "a foreign lease cannot act");
  await db.query("UPDATE vie.notification_outbox SET lease_expires_at = now() - interval '1 second' WHERE delivery_status IN ('claimed', 'sending')");
  const recovered = await outbox.recoverExpiredLeases("recovery");
  assert.equal(recovered.markedUnknown, 1, "the item that may have been sent becomes delivery_unknown");
  assert.equal(recovered.releasedUnsent, 11);
  // Restart: a brand-new pool sees every unsent item as claimable again.
  await db.close();
  db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 8 });
  const after = new OutboxRepository(db);
  const reclaimed = await after.claim("w4", 60_000, 50);
  assert.equal(reclaimed.length, 11, "no pending item lost across restart; the uncertain one is not reclaimed");
  // Idempotent acknowledgement.
  const item = reclaimed[0];
  await after.markSending(item.notificationId, item.leaseToken, "w4");
  const attempt = { workerId: "w4", adapter: "mock", startedAtMs: Date.now(), completedAtMs: Date.now(), outcome: "sent", providerMessageId: "m-1", httpStatus: 200, safeErrorClass: null, retryAfterMs: null };
  assert.equal(await after.complete(item.notificationId, item.leaseToken, attempt, "sent", null), "recorded");
  assert.equal(await after.complete(item.notificationId, item.leaseToken, attempt, "sent", null), "duplicate_ack");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.notification_attempts WHERE notification_id = $1", [item.notificationId])).rows[0].n, 1);
  // Invalid transitions are refused by the database.
  await assert.rejects(() => db.query("UPDATE vie.notification_outbox SET delivery_status = 'pending' WHERE notification_id = $1", [item.notificationId]), /Invalid notification transition/);
  // Attempts and state history are append-only.
  await assert.rejects(() => db.query("UPDATE vie.notification_attempts SET outcome = 'permanent_failure' WHERE notification_id = $1", [item.notificationId]), /append-only/);
  await assert.rejects(() => db.query("DELETE FROM vie.notification_attempts WHERE notification_id = $1", [item.notificationId]), /append-only/);
  await assert.rejects(() => db.query("DELETE FROM vie.notification_state_events"), /append-only/);
  const history = (await db.query("SELECT to_state FROM vie.notification_state_events WHERE notification_id = $1 ORDER BY state_event_id", [item.notificationId])).rows.map(r => r.to_state);
  assert.deepEqual(history.slice(-3), ["claimed", "sending", "sent"]);
  assert.deepEqual((await after.reconcile()).problems.filter(p => p.problem !== "expired_lease"), []);
});

test("[11][12][13][14][15] delivery pass with the mock sender: bounded retries, permanent and unknown never retried, dead-letter keeps evidence, signals/portfolio untouched", async () => {
  await buildFixture(db, { full: true });
  const outbox = new OutboxRepository(db);
  await db.query("UPDATE vie.notification_outbox SET delivery_status = 'cancelled', resolution = 'test isolation' WHERE alert_key IS NOT NULL AND delivery_status = 'pending'");
  const protectedTables = ["vie.signals", "vie.signal_events", "vie.portfolio_runs", "vie.portfolio_ledger", "vie.signal_simulation_runs", "vie.report_snapshots"];
  const before = await tableHash(protectedTables);
  const ids = {};
  for (const k of ["rate", "auth", "unknown", "ok", "flaky"]) ids[k] = (await outbox.enqueue(testIntent("deliver:" + k, { maxAttempts: k === "flaky" ? 2 : 3 }))).notificationId;
  // Claim order is priority then creation: rate, auth, unknown, ok, flaky.
  const sender = new MockTelegramSender([
    { kind: "retryable_failure", errorClass: "rate_limited", httpStatus: 429, retryAfterMs: 5_000 },
    { kind: "permanent_failure", errorClass: "authentication_failed", httpStatus: 401 },
    { kind: "delivery_unknown", errorClass: "timeout_after_send", httpStatus: null },
    { kind: "sent", providerMessageId: "77", httpStatus: 200 },
    { kind: "retryable_failure", errorClass: "upstream_unavailable", httpStatus: 503, retryAfterMs: null }
  ]);
  const pass1 = await runDeliveryPass(db, sender, PASS);
  assert.deepEqual([pass1.sent, pass1.retryable, pass1.unknown], [1, 2, 1]);
  const state = async id => (await db.query("SELECT delivery_status, next_attempt_at, retry_count, provider_message_id, failure_class FROM vie.notification_outbox WHERE notification_id = $1", [id])).rows[0];
  assert.equal((await state(ids.rate)).delivery_status, "retryable_failure");
  const rateAttempt = (await db.query("SELECT completed_at, retry_after_ms FROM vie.notification_attempts WHERE notification_id = $1", [ids.rate])).rows[0];
  assert.equal(rateAttempt.retry_after_ms, 5000);
  assert.ok((await state(ids.rate)).next_attempt_at.getTime() - rateAttempt.completed_at.getTime() >= 4_900, "retry_after honoured");
  assert.equal((await state(ids.auth)).delivery_status, "dead_letter", "permanent failure is dead-lettered, never retried");
  assert.equal((await state(ids.unknown)).delivery_status, "delivery_unknown");
  assert.equal((await state(ids.ok)).provider_message_id, "77");
  // Make the flaky item due; its second failure exhausts maxAttempts=2 → dead_letter. Unknown and dead items are not touched.
  await db.query("UPDATE vie.notification_outbox SET next_attempt_at = now() WHERE notification_id = $1", [ids.flaky]);
  const pass2 = await runDeliveryPass(db, new MockTelegramSender([{ kind: "retryable_failure", errorClass: "upstream_unavailable", httpStatus: 503, retryAfterMs: null }]), PASS);
  assert.equal(pass2.claimed, 1, "only the due retryable item is claimed; delivery_unknown is never resent");
  assert.equal((await state(ids.flaky)).delivery_status, "dead_letter");
  const evidence = await outbox.inspect(ids.flaky);
  assert.equal(evidence.attempts.length, 2);
  assert.deepEqual(evidence.attempts.map(a => a.safe_error_class), ["upstream_unavailable", "upstream_unavailable"]);
  assert.ok(evidence.history.some(h => h.to_state === "dead_letter"));
  await assert.rejects(() => outbox.retry(ids.auth, "operator", "token fixed"), /authentication/);
  // Operator resolution of the uncertain delivery is audited; no blind resend.
  await assert.rejects(() => outbox.retry(ids.unknown, "operator", "try again"), /resolve-unknown/);
  assert.equal(await outbox.resolveUnknown(ids.unknown, "abandon_without_resend", "operator", "checked chat: message arrived; not resending"), "cancelled");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.audit_events WHERE event_type = 'notification_unknown_resolved'")).rows[0].n, 1);
  assert.deepEqual(await tableHash(protectedTables), before, "delivery outcomes never change signal, simulation, portfolio or report state");
});

test("[OUTBOX-ORDER] claim order keeps PostgreSQL microsecond precision within one millisecond (not the random notification id)", async () => {
  await buildFixture(db, { full: false });
  const outbox = new OutboxRepository(db);
  await db.query("UPDATE vie.notification_outbox SET delivery_status = 'cancelled', resolution = 'test isolation' WHERE delivery_status IN ('pending', 'retryable_failure')");
  const a = (await outbox.enqueue(testIntent("order:a"))).notificationId;
  const b = (await outbox.enqueue(testIntent("order:b"))).notificationId;
  // The item created LATER is due 1 microsecond earlier, inside the same millisecond: a millisecond comparison
  // ties on the due time and wrongly falls back to creation order (or the random id).
  const [first, second] = [b, a];
  await db.query("UPDATE vie.notification_outbox SET next_attempt_at = '2026-01-01T00:00:00.000100Z' WHERE notification_id = $1", [first]);
  await db.query("UPDATE vie.notification_outbox SET next_attempt_at = '2026-01-01T00:00:00.000101Z' WHERE notification_id = $1", [second]);
  const claimed = await outbox.claim("order-worker", 60_000, 10);
  assert.deepEqual(claimed.map(c => c.notificationId), [first, second]);
});

test("operational alerts are durable, deduplicated, and enqueue exactly one intent per emitted transition", async () => {
  await buildFixture(db, { full: false });
  const policy = { version: "t", approvedStrategies: [], dedupeWindowMs: 0, degradedDebounceMs: 60_000, failingDebounceMs: 0, repeatAfterMs: null, quietHoursUtc: null };
  const obs = (state, t) => observeHealth(db, { alertKey: "backup:age", component: "backup", state, detail: { summary: "backup age" }, recipientKey: "owner", environment: "test", nowMs: t, policy, recordClass: "test_only" });
  assert.equal((await obs("degraded", 1_000)).emitted, null);
  assert.equal((await obs("ok", 2_000)).emitted, null, "transient blip not alerted");
  assert.equal((await obs("failing", 3_000)).emitted, "alert");
  assert.equal((await obs("failing", 4_000)).emitted, null);
  assert.equal((await obs("failing", 5_000)).emitted, null);
  assert.equal((await obs("ok", 6_000)).emitted, "recovery");
  const events = (await new AlertRepository(db).events("backup:age")).map(e => e.event);
  assert.deepEqual(events.filter(e => e !== "state_transition"), ["alert_suppressed", "alert_suppressed", "alert_emitted", "recovery_confirmed"]);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.notification_outbox WHERE alert_key = 'backup:age'")).rows[0].n, 2, "one alert + one recovery");
});

test("[29][30][31][32][33][34][35][36] retention: versioned policy, rights-aware plan, dry-run, holds, authorised archive-then-delete, audit, reconciliation", async () => {
  const { entitlement } = await buildFixture(db, { full: true });
  const repo = new RetentionRepository(db);
  const draft = draftRetentionPolicy();
  assert.equal(await repo.registerPolicy(draft.policyId, draft.version, draft, "official", "it"), "created");
  await assert.rejects(() => repo.registerPolicy(draft.policyId, draft.version, { ...draft, classes: {} }, "official", "it"), /different content/, "versions are immutable");
  const draftPlan = await planRetention(db, draft.policyId, draft.version, Date.now());
  assert.deepEqual(draftPlan.deletableTables, [], "the draft never deletes anything");
  assert.ok(draftPlan.classes.every(c => c.blockers.includes("no_approved_period")));
  // A source with unknown retention permission blocks source-derived classes and is flagged.
  await db.query(`INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version, rights_status)
                  VALUES ('bybit', 'bybit', 'spot', 'klines', 'public_rest', 'private_historical_research', 'ZZ', 'pending-retention', 'pending_written_clarification')`);
  await db.query(`INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, entitlement_id)
                  SELECT 'bybit', 'spot', 'BTCUSDT', '1d', 'exchange_rest', 'bybit', entitlement_id FROM vie.provider_entitlements WHERE terms_version = 'pending-retention'`);
  const testDoc = { policyId: "it-retention", version: "1", purpose: "test_only", engineVersion: "spatium-retention-engine-v1",
    classes: { ...draft.classes, operational_logs: { retainDays: 30, action: "archive_then_delete", basis: "test" }, market_data_fetch_logs: { retainDays: 1, action: "archive_then_delete", basis: "test" },
      signal_records: { retainDays: 1, action: "archive_then_delete", basis: "test: must stay protected" } } };
  await repo.registerPolicy("it-retention", "1", testDoc, "test_only", "it");
  await db.query("UPDATE vie.provider_entitlements SET rights_status = 'revoked' WHERE entitlement_id = $1", [entitlement]);
  const plan = await planRetention(db, "it-retention", "1", Date.now());
  const byClass = Object.fromEntries(plan.classes.map(c => [c.dataClass, c]));
  assert.ok(byClass.market_data_fetch_logs.blockers.includes("rights_retention_unknown_or_restricted"), "unknown provider retention blocks destructive action");
  assert.ok(plan.reviewFlags.some(f => f.startsWith("entitlement_revoked:")), "revocation is reflected for review, not treated as a deletion decision");
  assert.ok(byClass.signal_records.blockers.includes("protected_class"), "append-only lifecycle records are protected");
  assert.deepEqual(plan.deletableTables, ["runtime_health_samples"]);
  const samples = async () => (await db.query("SELECT count(*)::int AS n FROM vie.runtime_health_samples")).rows[0].n;
  const before = await samples();
  await repo.recordRun({ policyId: "it-retention", version: "1", mode: "dry_run", status: "planned", asOfMs: Date.now(), plan, environment: "test", actor: "it", authorizedBy: null, authorizationRef: null });
  assert.equal(await samples(), before, "dry-run deletes nothing");
  const archiveDir = mkdtempSync(path.join(tmpdir(), "spatium-retention-"));
  const auth = { enabled: true, authorizedBy: "owner", authorizationRef: "IT-RET-1", environment: "test", archiveDir };
  await assert.rejects(() => applyRetention(db, "it-retention", "1", Date.now(), "it", { ...auth, enabled: false }), /disabled/);
  await assert.rejects(() => applyRetention(db, "it-retention", "1", Date.now(), "it", { ...auth, environment: "production" }), /never be applied in production/);
  await assert.rejects(() => applyRetention(db, draft.policyId, draft.version, Date.now(), "it", auth), /not approved/);
  const hold = await repo.addHold("operational_logs", "legal", "investigation in progress", "it");
  const held = await applyRetention(db, "it-retention", "1", Date.now(), "it", auth);
  assert.deepEqual(held.actions, [], "a hold prevents deletion");
  assert.equal(await samples(), before);
  await repo.releaseHold(hold, "it", "investigation closed");
  const applied = await applyRetention(db, "it-retention", "1", Date.now(), "it", auth);
  assert.equal(applied.actions.length, 1);
  assert.equal(applied.actions[0].table, "runtime_health_samples");
  assert.equal(await samples(), before - 1, "only the row older than 30 days is removed");
  const actions = (await db.query("SELECT action, table_name, archive_sha256 FROM vie.retention_actions WHERE run_id = $1 ORDER BY action_id", [applied.runId])).rows;
  assert.deepEqual(actions.filter(a => a.table_name === "runtime_health_samples").map(a => a.action), ["archived", "deleted"]);
  assert.ok(actions.some(a => a.action === "skipped_protected"), "protected candidates are recorded as skipped");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.audit_events WHERE event_type = 'retention_applied'")).rows[0].n, 2, "every authorised run (held and applied) is audited");
  await assert.rejects(() => db.query("DELETE FROM vie.signal_events"), /append-only/);
  assert.deepEqual((await reconcileRetention(db)).problems.filter(p => !p.includes("failed")), []);
  // Tampered archive and a stuck run are detected.
  writeFileSync(path.join(archiveDir, applied.runId + ".runtime_health_samples.jsonl"), "tampered\n");
  await repo.recordRun({ policyId: "it-retention", version: "1", mode: "apply", status: "applying", asOfMs: Date.now(), plan: { deletableTables: [] }, environment: "test", actor: "it", authorizedBy: "owner", authorizationRef: "stuck" });
  const problems = (await reconcileRetention(db)).problems;
  assert.ok(problems.some(p => p.includes("archive hash mismatch")));
  assert.ok(problems.some(p => p.includes("never finished")));
});

test("end-to-end: fixture signal event → atomic intent → claim → mock send → sent attempt → PostgreSQL restart → replay creates no duplicate", async () => {
  await buildFixture(db, { full: false });
  const stored = await firstForwardSignal();
  const writer = new NotifyingSignalWriter(db);
  const iss = newIssuance(stored, "e2e").issuance;
  await writer.issueWithNotification(newIssuance(stored, "e2e"), { ...signalIntent("e2e:issue", stored), sourceKind: "signal_issuance" });
  const render = { type: "triggered_signal", occurredAtMs: iss.issuedAtMs + 1000, instrument: { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1d" },
    strategy: { id: iss.strategyId, version: iss.strategyVersion }, fields: { entry: iss.entryReferencePrice }, testOnly: true };
  const intent = buildIntent({ idempotencyKey: "e2e:entry", render, recipientKey: "owner", recordClass: "test_only", environment: "test", dataClass: "synthetic",
    dataQualityState: "valid", provenance: { signal: iss.signalId }, sourceKind: "signal_event" },
    { version: "e2e-test-policy", approvedStrategies: [{ id: iss.strategyId, version: iss.strategyVersion }], dedupeWindowMs: 0, degradedDebounceMs: 0, failingDebounceMs: 0, repeatAfterMs: null, quietHoursUtc: null });
  assert.equal(intent.initialStatus, "pending");
  assert.ok(intent.renderedText.startsWith("<b>[TEST ONLY — SYNTHETIC]</b>"));
  assert.equal(intent.renderedText, renderMessage(render).text);
  const event = { type: "entry_filled", eventId: iss.signalId + ":entry", sequence: 1, occurredAtMs: iss.issuedAtMs + 1000, sourceCandleOpenTimeMs: null,
    referencePrice: iss.entryReferencePrice, fillPrice: iss.entryReferencePrice };
  const appended = await writer.appendWithNotification(iss.signalId, event, intent);
  const mock = new MockTelegramSender();
  const pass = await runDeliveryPass(db, mock, PASS);
  assert.equal(pass.sent, 1);
  assert.equal(mock.sent.length, 1);
  assert.equal(mock.sent[0].recordClass, "test_only");
  const sentRow = (await db.query("SELECT delivery_status, provider_message_id FROM vie.notification_outbox WHERE notification_id = $1", [appended.notificationId])).rows[0];
  assert.equal(sentRow.delivery_status, "sent");
  assert.match(sentRow.provider_message_id, /^mock-/);
  // Restart PostgreSQL itself, then replay the same event: no duplicate intent, nothing re-sent.
  await db.close();
  const container = process.env.VIE_TEST_PG_CONTAINER;
  if (container !== undefined && container !== "") {
    execFileSync("docker", ["restart", container], { stdio: "ignore" });
    for (let i = 0; i < 60; i += 1) {
      try { execFileSync("docker", ["exec", container, "pg_isready", "-U", "vie_it"], { stdio: "ignore" }); break; } catch { await new Promise(r => setTimeout(r, 1000)); }
    }
  }
  db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 8 });
  for (let i = 0; i < 30; i += 1) { try { await db.query("SELECT 1"); break; } catch { await new Promise(r => setTimeout(r, 1000)); } }
  const replay = await new NotifyingSignalWriter(db).appendWithNotification(iss.signalId, event, intent);
  assert.deepEqual([replay.event, replay.notification, replay.notificationId], ["duplicate", "duplicate", appended.notificationId]);
  const secondPass = await runDeliveryPass(db, new MockTelegramSender(), PASS);
  assert.equal(secondPass.claimed, 0, "nothing is re-sent after restart");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.notification_attempts WHERE notification_id = $1 AND outcome = 'sent'", [appended.notificationId])).rows[0].n, 1);
});

test("operator CLI: VIE-002 commands fail closed and never print secrets", async () => {
  await buildFixture(db, { full: true });
  const { spawnSync } = await import("node:child_process");
  const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  const secretToken = "123456789:AAEexampleexampleexampleexample_x1";
  const env = { ...process.env, DATABASE_URL: url, VIE_DATABASE_SSL_MODE: "disable", VIE_LOG_LEVEL: "error", SPATIUM_TELEGRAM_BOT_TOKEN: secretToken,
    SPATIUM_TELEGRAM_ALLOWED_CHAT_IDS: "555000111", SPATIUM_TELEGRAM_RECIPIENTS: "owner:555000111" };
  const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), ...args], { env, encoding: "utf8" });
  for (const args of [["telegram:validate-config"], ["telegram:status"], ["notifications:status"], ["notifications:preview"], ["notifications:drain"], ["telegram:test-adapter"], ["ops:status"]]) {
    const r = run(...args);
    assert.equal(r.status, 0, args.join(" ") + ": " + r.stderr);
    assert.ok(!r.stdout.includes(secretToken) && !r.stdout.includes("AAEexample") && !r.stdout.includes("555000111"), args[0] + " leaks no token or chat ID");
  }
  const readiness = JSON.parse(run("telegram:validate-config").stdout).readiness;
  assert.equal(readiness.ready, false);
  assert.ok(readiness.reasons.includes("delivery_disabled") && readiness.reasons.includes("dry_run"));
  assert.equal(JSON.parse(run("notifications:drain").stdout).mode, "dry_run");
  const execute = run("notifications:drain", "--execute", "true");
  assert.notEqual(execute.status, 0);
  assert.match(execute.stderr, /not ready/);
  assert.ok(!execute.stderr.includes(secretToken));
  assert.match(JSON.parse(run("telegram:test-adapter").stdout).note, /no network request/);
  assert.equal(run("retention:register-draft").status, 0);
  const plan = JSON.parse(run("retention:plan", "--policy", "spatium-retention@draft-1").stdout);
  assert.deepEqual(plan.plan.deletableTables, []);
  const apply = run("retention:apply", "--policy", "spatium-retention@draft-1", "--authorized-by", "x", "--authorization-ref", "y", "--archive-dir", "/tmp/x");
  assert.notEqual(apply.status, 0, "apply refuses without SPATIUM_RETENTION_APPLY_ENABLED and an approved policy");
  const backup = JSON.parse(run("backup:status").stdout);
  assert.equal(backup.readiness.ready, false);
  assert.notEqual(run("backup:run").status, 0, "backup refuses without destination/key configuration");
  assert.equal(JSON.parse(run("backup:schedule").stdout).ran, false, "scheduling disabled by default: jobs recorded only");
});
