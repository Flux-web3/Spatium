// Alert lifecycle (docs/ALERT-LIFECYCLE.md): individual alert records live for the retention period, their counts
// stay; a backlog never delays a fresh alert; cleanup and delivery run at the same time without losing, repeating or
// deleting a message in progress. Real PostgreSQL 17, the real service, store and delivery loop; a fake Telegram.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

import { Database, applyMigrations, ensureProductLoginRole, loadMigrationFiles, migrationsThrough } from "../../packages/persistence/dist/index.js";
import { ALERT_SEND_WITHIN_MS, EVENT_ANNOUNCE_WITHIN_MS, FakePaymentProvider, MARKET_ALERT_MAX_AGE_MS, PostgresProductData, PostgresProductStore, ProductService, SendPacer, loadProductContract, signInitDataForTest } from "../../packages/product/dist/index.js";
import { deliver, runOperator } from "../../apps/product/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (!url) throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FILES = await loadMigrationFiles(path.join(ROOT, "db/migrations"));
const TOKEN = "123456789:AAFixtureTokenForTestsOnly_notReal0123";
const admin = new Database({ connectionString: url, sslMode: "disable", maxConnections: 12 });
// Everything the web service does runs with its least-privilege role, so a missing grant fails here.
let app = null, role = null;
const HOUR = 3_600_000, MIN = 60_000;
let clock = Date.now();
const now = () => clock;
test.after(async () => { await app?.close(); if (role !== null) await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`); await admin.close(); });

const one = async (sql, params = []) => (await admin.query(sql, params)).rows[0];
const n = async (sql, params = []) => Number((await one("SELECT count(*) AS n FROM " + sql, params)).n);
const purge = (atMs, limit = 10_000) => one("SELECT vie_app.alert_purge($1, $2) AS r", [new Date(atMs), limit]).then(r => r.r);

async function fresh({ level = null, users = 1 } = {}) {
  await app?.close(); app = null;
  await admin.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(admin, level === null ? FILES : migrationsThrough(FILES, FILES.find(f => f.version.startsWith(level)).version));
  role = "spatium_alerts_" + process.pid;
  await ensureProductLoginRole(admin, role, "fixture-password-0123456789abcdef");
  const u = new URL(url); u.username = role; u.password = "fixture-password-0123456789abcdef";
  app = new Database({ connectionString: u.href, sslMode: "disable", maxConnections: 12 });
  clock = Date.now();
  const store = new PostgresProductStore(app);
  for (const f of ["product.enabled", "registration.open", "market.publication.enabled", "signals.publication.enabled", "telegram.delivery.enabled"]) await store.setFlag(f, true, "fixture", "test", clock);
  const service = () => new ProductService(loadProductContract(), new PostgresProductStore(app), new PostgresProductData(app), new FakePaymentProvider("test"),
    { environment: "test", botToken: TOKEN, botUsername: "spatium_fixture_bot", miniAppUrl: "https://miniapp.example.invalid/", freeActiveDelaySeconds: 0, publicationRights: true, termsUrl: null, supportContact: null, paySupportContact: null },
    { async answerCallbackQuery() {} }, now);
  const s = service(), ids = [];
  for (let i = 0; i < users; i++) {
    const id = 6100 + i;
    const session = await s.createSession(signInitDataForTest({ auth_date: String(Math.floor(clock / 1000)), query_id: "AA" + id, user: JSON.stringify({ id, first_name: "F" + id, username: "f_" + id, language_code: "en" }) }, TOKEN));
    await s.acceptConsent((await s.authenticate(session.token)).user);
    await store.setChat(String(id), String(id), clock);
    ids.push(session.user.userId);
  }
  await admin.query("DELETE FROM vie_app.bot_messages");
  return { service: s, another: service, store, ids };
}

/** Queue one surge as the database scanner does. */
let seq = 0;
async function surge(symbol, { venue = "binance", windowMinutes = 60, ageMs = MIN, severity = "high", multiple = 8, eventId = "evt-" + ++seq, detectedMsAgo = ageMs, sourceRef = "surge:" + eventId, revision = 1 } = {}) {
  const at = clock - ageMs, detected = new Date(clock - detectedMsAgo).toISOString();
  return (await one(`INSERT INTO vie_app.market_alerts (kind, source_ref, venue, product_type, symbol, audience, severity, payload, created_at)
      VALUES ('volume_surge', $1, $2, 'spot', $3, 'public', $4, $5::jsonb, $6)
      ON CONFLICT (source_ref) DO UPDATE SET payload = EXCLUDED.payload, fanned_out_at = NULL, recipients = NULL, created_at = EXCLUDED.created_at RETURNING alert_id::text`,
    [sourceRef, venue, symbol, severity, JSON.stringify({ eventId, windowMinutes, multiple, turnover: 48_000_000, baseline: 6_000_000, baselineSamples: 90, baselineMode: "same_slot_daily", baselineLookbackDays: 90, sourceTimeframe: "5m",
      windowStart: new Date(clock - detectedMsAgo - windowMinutes * MIN).toISOString(), windowEnd: detected, detectedAt: detected, priceOpen: 100, priceClose: 103, priceChangePct: 3,
      liquidity: { status: "assessed", tier: "A", tradeabilityStatus: "qualified", revision } }), new Date(at)])).alert_id;
}
/** A Telegram that records what it accepted; `behave` may throw, delay or refuse. */
function telegram(behave = async () => null) {
  const sent = [];
  return { sent, async sendMessage(chatId, reply) { const r = await behave(chatId, reply); if (r !== null) return r; sent.push({ chatId, text: reply.text }); return { ok: true, messageId: sent.length }; } };
}
const noPacing = { delayFor: () => 0, record: () => {} };
const send = (service, tg, batch = 25) => deliver(service, tg, noPacing, () => {}, batch);
const userTotals = async id => one(`SELECT sum(alerts)::int AS alerts, sum(delivered)::int AS delivered, sum(skipped)::int AS skipped, sum(failed)::int AS failed, sum(expired)::int AS expired, sum(waiting)::int AS waiting
  FROM vie_app.v_alert_user_counts WHERE $1::text IS NULL OR user_id = $1`, [id ?? null]);
const marketTotals = async () => (await admin.query("SELECT venue, symbol, sum(alerts)::int AS alerts, sum(reached)::int AS reached, sum(expired)::int AS expired, sum(recipients)::int AS recipients FROM vie_app.v_alert_market_counts GROUP BY 1, 2 ORDER BY 1, 2")).rows;

test("[AL01] every individual alert record is deleted at 24 hours, whatever its state, and not before; counts per user and symbol do not change", async () => {
  const { service, store, ids } = await fresh({ users: 2 });
  await surge("AAAUSDT"); await surge("AAAUSDT", { venue: "bybit" }); await surge("BBBUSDT", { severity: "critical" });
  await surge("OLDUSDT", { ageMs: 21 * MIN }); // too late to send
  const r = await service.fanOutMarketAlerts();
  assert.deepEqual([r.expired, r.queued], [1, 4], "one grouped AAA message and one BBB message for each of two users");
  // Delivered, dismissed (switched off before sending) and undelivered (Telegram down, never retried).
  const tg = telegram(async (chat, reply) => chat === "6101" && reply.text.includes("BBB") ? { ok: false, blocked: false, permanent: true, retryAfterSeconds: null, description: "Bad Request" } : null);
  await send(service, tg);
  assert.equal(tg.sent.length, 3);
  await store.enqueue({ dedupeKey: "sig|x|" + ids[0], userId: ids[0], chatId: "6100", event: "signal.confirmed", feature: null, priority: "high", body: { reply: { text: "x", buttons: [] } }, notBeforeMs: clock + 40 * HOUR });
  // Not alerts: they keep their own 30 days.
  for (const [k, e] of [["reply|update:1|0", "bot.reply"], ["access.ended|1", "access.ended"]]) await store.enqueue({ dedupeKey: k, userId: ids[0], chatId: "6100", event: e, feature: null, priority: "reply", body: { reply: { text: "x", buttons: [] } }, notBeforeMs: clock + 90 * HOUR });
  const users = await Promise.all(ids.map(userTotals)), market = await marketTotals();
  assert.deepEqual(users[0], { alerts: 3, delivered: 2, skipped: 0, failed: 0, expired: 0, waiting: 1 });
  assert.deepEqual(users[1], { alerts: 2, delivered: 1, skipped: 0, failed: 1, expired: 0, waiting: 0 });
  assert.deepEqual(market.map(m => Object.values(m)), [["binance", "AAAUSDT", 1, 1, 0, 2], ["binance", "BBBUSDT", 1, 1, 0, 2], ["binance", "OLDUSDT", 1, 0, 1, 0], ["bybit", "AAAUSDT", 1, 1, 0, 2]]);

  const newest = (await one("SELECT greatest((SELECT max(created_at) FROM vie_app.market_alerts), (SELECT max(created_at) FROM vie_app.bot_messages)) AS t")).t.getTime();
  const oldest = (await one("SELECT least((SELECT min(created_at) FROM vie_app.market_alerts WHERE symbol <> 'OLDUSDT'), (SELECT min(created_at) FROM vie_app.bot_messages)) AS t")).t.getTime();
  await admin.query("DELETE FROM vie_app.market_alerts WHERE symbol = 'OLDUSDT'");
  assert.deepEqual(await purge(oldest + 24 * HOUR - 1000), { closedObsolete: 0, deletedAlerts: 0, deletedMessages: 0 }, "one second before 24 hours: all kept");
  assert.deepEqual(await purge(newest + 24 * HOUR), { closedObsolete: 0, deletedAlerts: 3, deletedMessages: 5 });
  assert.deepEqual([await n("vie_app.market_alerts"), await n("vie_app.bot_messages")], [0, 2], "only the reply and the access notice remain");

  assert.deepEqual(await marketTotals(), market);
  assert.deepEqual(await userTotals(ids[1]), users[1]);
  assert.deepEqual(await userTotals(ids[0]), { ...users[0], expired: 1, waiting: 0 }, "the undelivered one is now counted as expired");
  const totals = await service.admin.alertTotals();
  assert.deepEqual([totals.alerts, totals.reached, totals.expired, totals.delivered, totals.undelivered, totals.symbols, totals.retention.hours], [4, 3, 1, 3, 2, 3, 24], "the admin page reads the same totals");
  // What is kept holds no payload, text or chat.
  const kept = JSON.stringify((await admin.query("SELECT * FROM vie_app.alert_user_stats")).rows) + JSON.stringify((await admin.query("SELECT * FROM vie_app.alert_market_stats")).rows);
  for (const secret of ["6100", "6101", "windowStart", "liquidity", "Synchronized"]) assert.equal(kept.includes(secret), false, secret);
});

test("[AL02] retention is a setting: the operator changes it without a deploy, it applies to stored alerts, and it is bounded and audited", async () => {
  const { service } = await fresh();
  await surge("AAAUSDT");
  await service.fanOutMarketAlerts();
  const run = async (...argv) => { const out = []; const err = []; const code = await runOperator(argv, { env: { SPATIUM_OPERATOR: "ops.fixture" }, config: { product: { environment: "test", botToken: TOKEN }, webhookSecret: null, databaseUrl: "postgres://fixture@127.0.0.1/none" }, service, api: null, out: t => out.push(t), err: t => err.push(t), now }); return { code, json: out.length ? JSON.parse(out.join("")) : null, err: err.join("") }; };
  assert.equal((await run("alert-retention")).json.hours, 24, "default");
  assert.equal((await run("alert-retention", "6")).code, 2, "a reason is required");
  for (const bad of ["1", "169", "-3", "6h", "2.5"]) assert.equal((await run("alert-retention", bad, "--reason", "fixture")).code, 2, bad);
  assert.deepEqual((await run("alert-retention", "6", "--reason", "fixture reason")).json, { previousHours: 24, hours: 6 });
  assert.equal(await n("vie_app.audit_log WHERE action = 'alert_retention.changed' AND detail->>'to' = '6' AND actor_id = 'ops.fixture'"), 1);
  assert.deepEqual(await purge(clock + 6 * HOUR + MIN), { closedObsolete: 0, deletedAlerts: 1, deletedMessages: 1 });
  await assert.rejects(app.query("UPDATE vie_app.alert_lifecycle SET retention_hours = 1"), /check constraint/u);
});

test("[AL03] a failed send is retried and delivered once within the period; an alert that waited 24 hours is closed, never sent", async () => {
  const { service, store, ids } = await fresh();
  await surge("AAAUSDT");
  await service.fanOutMarketAlerts();
  let down = true;
  const tg = telegram(async () => down ? { ok: false, blocked: false, permanent: false, retryAfterSeconds: 30, description: "Too Many Requests" } : null);
  assert.equal((await send(service, tg)).failed, 1);
  assert.deepEqual(await purge(Date.now()), { closedObsolete: 0, deletedAlerts: 0, deletedMessages: 0 }, "cleanup leaves a message that will be retried");
  assert.equal((await send(service, tg)).failed, 0, "not before its retry time");
  down = false; clock += 5 * MIN;
  assert.equal((await send(service, tg)).sent, 1);
  assert.equal((await send(service, tg)).sent, 0);
  assert.equal(tg.sent.length, 1);

  await admin.query("DELETE FROM vie_app.bot_messages");
  await store.enqueue({ dedupeKey: "signal|late", userId: ids[0], chatId: "6100", event: "signal.confirmed", feature: null, priority: "high", body: { reply: { text: "late", buttons: [] } }, notBeforeMs: clock });
  await store.enqueue({ dedupeKey: "reply|update:5|0", userId: ids[0], chatId: "6100", event: "bot.reply", feature: null, priority: "reply", body: { reply: { text: "An answer", buttons: [] } }, notBeforeMs: clock });
  await admin.query("UPDATE vie_app.bot_messages SET created_at = $1", [new Date(clock - ALERT_SEND_WITHIN_MS)]);
  tg.sent.length = 0;
  await send(service, tg);
  assert.deepEqual(tg.sent.map(s => s.text), ["An answer"], "replies and account notices have no such limit");
  assert.equal((await service.sweep()).expiredAlertMessages, 1);
  assert.deepEqual(await one("SELECT state, skip_reason FROM vie_app.bot_messages WHERE dedupe_key = 'signal|late'"), { state: "skipped", skip_reason: "expired" });
});

test("[AL04] no duplicate after deletion: an old event that the scanner queues again is closed, not announced a second time", async () => {
  const { service, ids } = await fresh();
  const tg = telegram();
  await surge("AAAUSDT", { eventId: "evt-again" });
  await service.fanOutMarketAlerts(); await send(service, tg);
  assert.equal(tg.sent.length, 1);
  // Queued again at once (same revision): the stored message and the cooldown stop it.
  await surge("AAAUSDT", { eventId: "evt-again" });
  assert.equal((await service.fanOutMarketAlerts()).queued, 0);
  // The records are gone, and even the user's cooldown has passed: only the event's own age is left to stop it.
  await purge(clock + 25 * HOUR);
  assert.equal(await n("vie_app.bot_messages"), 0);
  await admin.query("DELETE FROM vie_app.user_volume_alert_cooldowns WHERE user_id = $1", [ids[0]]);
  clock += 25 * HOUR;
  await surge("AAAUSDT", { eventId: "evt-again", detectedMsAgo: 25 * HOUR, revision: 2 });
  const r = await service.fanOutMarketAlerts();
  assert.deepEqual([r.expired, r.queued], [1, 0]);
  await send(service, tg);
  assert.equal(tg.sent.length, 1);
  assert.ok(EVENT_ANNOUNCE_WITHIN_MS <= 2 * HOUR, "not longer than the shortest retention period");
  assert.ok(EVENT_ANNOUNCE_WITHIN_MS > MARKET_ALERT_MAX_AGE_MS.volume_surge + 30 * MIN, "longer than the scanner's reassessments (30 minutes) plus the send limit");
});

test("[AL05] cleanup during a send: a message with a live lease is never deleted; one left by a crashed worker is, five minutes after its lease", async () => {
  const { service, store, ids } = await fresh();
  const put = k => store.enqueue({ dedupeKey: "signal|" + k, userId: ids[0], chatId: "6100", event: "signal.confirmed", feature: null, priority: "high", body: { reply: { text: k, buttons: [] } }, notBeforeMs: clock });
  service.stillEligible = async () => ({ ok: true, reason: null });
  await put("slow");
  let release, started;
  const begun = new Promise(r => { started = r; });
  const tg = telegram(async () => { started(); await new Promise(r => { release = r; }); return null; });
  // The row is past its retention while it is being sent.
  await admin.query("UPDATE vie_app.bot_messages SET expires_at = now() - interval '1 hour'");
  const sending = send(service, tg);
  await begun;
  assert.deepEqual(await purge(Date.now()), { closedObsolete: 0, deletedAlerts: 0, deletedMessages: 0 });
  release();
  assert.equal((await sending).sent, 1);
  assert.equal((await one("SELECT state FROM vie_app.bot_messages")).state, "sent", "the result of the send is recorded");
  assert.equal((await purge(Date.now())).deletedMessages, 1, "and then the record goes");
  assert.deepEqual(await userTotals(ids[0]), { alerts: 1, delivered: 1, skipped: 0, failed: 0, expired: 0, waiting: 0 });

  await put("crashed");
  await admin.query("UPDATE vie_app.bot_messages SET expires_at = now() - interval '1 hour'");
  await store.claimDue(1, clock); // the worker dies here
  assert.equal((await purge(clock + 5 * MIN)).deletedMessages, 0);
  assert.equal((await purge(clock + 6 * MIN + 5000)).deletedMessages, 1);
  assert.deepEqual(await userTotals(ids[0]), { alerts: 2, delivered: 1, skipped: 0, failed: 0, expired: 1, waiting: 0 });
});

test("[AL06] four delivery workers and continuous cleanup over 1,200 messages: each is sent at most once, none that is due is lost, and the counts add up", async () => {
  const { service, another, ids } = await fresh();
  // 600 past their retention (half of them already sent), 600 fresh.
  await admin.query(`INSERT INTO vie_app.bot_messages (dedupe_key, user_id, chat_id, event, priority, body, state, sent_at, not_before, created_at)
    SELECT 'fixture|' || i, $1, 1000000 + i, 'market.volume_surge', 'high', jsonb_build_object('reply', jsonb_build_object('text', CASE WHEN i <= 600 THEN 'old' ELSE 'fresh' END, 'buttons', '[]'::jsonb)),
           CASE WHEN i <= 300 THEN 'sent' ELSE 'pending' END, CASE WHEN i <= 300 THEN now() - interval '25 hours' END, now() - interval '26 hours', now() - CASE WHEN i <= 600 THEN interval '25 hours' ELSE interval '1 minute' END
      FROM generate_series(1, 1200) i`, [ids[0]]);
  const tg = telegram(async () => { await sleep(1); return null; });
  let busy = true, purged = 0;
  const cleaners = [1, 2].map(async () => { while (busy) { const r = await purge(Date.now(), 40); purged += r.deletedMessages ?? 0; await sleep(1); } });
  await Promise.all([service, another(), another(), another()].map(async s => {
    s.stillEligible = async () => ({ ok: true, reason: null });
    while ((await send(s, tg, 10)).sent > 0);
  }));
  busy = false;
  await Promise.all(cleaners);
  purged += (await purge(Date.now())).deletedMessages;
  const chats = tg.sent.map(s => s.chatId);
  assert.equal(chats.length, 600);
  assert.equal(new Set(chats).size, 600, "no chat received two");
  assert.ok(tg.sent.every(s => s.text === "fresh"), "nothing past its time was sent");
  assert.equal(purged, 600);
  assert.equal(await n("vie_app.bot_messages WHERE state = 'sent'"), 600, "a fresh record is not deleted");
  assert.deepEqual(await userTotals(ids[0]), { alerts: 1200, delivered: 900, skipped: 0, failed: 0, expired: 300, waiting: 0 });
});

test("[AL07] 5,000 expired alerts and 5,000 expired messages do not delay fresh ones: the first pass of the workers announces each fresh surge once", async () => {
  const { service, another, ids } = await fresh({ users: 2 });
  await admin.query(`INSERT INTO vie_app.market_alerts (kind, source_ref, venue, product_type, symbol, audience, severity, payload, created_at)
    SELECT 'volume_surge', 'backlog:' || i, (ARRAY['binance','bybit','okx'])[1 + i % 3], 'spot', 'B' || (i % 50) || 'USDT', 'public', 'critical', '{"windowMinutes": 60, "multiple": 20}', now() - interval '3 hours' - i * interval '1 second' FROM generate_series(1, 5000) i`);
  await admin.query(`INSERT INTO vie_app.bot_messages (dedupe_key, user_id, chat_id, event, priority, body, not_before, created_at)
    SELECT 'backlog|' || i, $1, 6100, 'market.volume_surge', 'critical', '{"reply": {"text": "old", "buttons": []}}', now() - interval '30 hours', now() - interval '30 hours' FROM generate_series(1, 5000) i`, [ids[0]]);
  // Fresh: one coin on three exchanges and two intervals, and two more coins.
  for (const windowMinutes of [60, 240]) for (const venue of ["binance", "bybit", "okx"]) await surge("AAAUSDT", { venue, windowMinutes });
  await surge("CCCUSDT"); await surge("DDDUSDT", { venue: "bybit" });
  const workers = [service, another(), another()];
  const t0 = performance.now();
  const passes = await Promise.all(workers.map(s => s.fanOutMarketAlerts()));
  const tg = telegram();
  await send(service, tg);
  const ms = performance.now() - t0;
  assert.equal(passes.reduce((a, r) => a + r.expired, 0), 5000, "the whole backlog is closed in one pass, once");
  assert.equal(passes.reduce((a, r) => a + r.queued, 0), 8, "four surges for two users");
  assert.equal(tg.sent.length, 8, "all in the first delivery batch, before the old messages of higher priority");
  assert.equal(new Set(tg.sent.map(s => s.chatId + s.text)).size, 8, "no duplicate across workers, exchanges or intervals");
  assert.ok(tg.sent.every(s => s.text !== "old"));
  const groups = (await admin.query(`SELECT (body#>>'{marketAlerts,0,payload,windowMinutes}')::int AS w, jsonb_array_length(body->'marketAlerts') AS venues, count(*)::int AS users
    FROM vie_app.bot_messages WHERE body#>>'{instrument,symbol}' = 'AAAUSDT' GROUP BY 1, 2 ORDER BY 1`)).rows;
  assert.deepEqual(groups, [{ w: 60, venues: 3, users: 2 }, { w: 240, venues: 3, users: 2 }], "one message per interval names all three exchanges");
  assert.equal(await n("vie_app.market_alerts WHERE fanned_out_at IS NULL"), 0);
  console.log(`5,000 expired alerts closed and ${tg.sent.length} fresh messages sent in ${Math.round(ms)} ms`);
  assert.ok(ms < 10_000, ms + " ms");
  // A second pass has nothing left to do, and what expired is counted.
  assert.deepEqual(await service.fanOutMarketAlerts(), { alerts: 0, queued: 0, expired: 0, suppressed: 0, waiting: 0 });
  assert.equal((await service.sweep()).expiredAlertMessages, 5000);
  const t1 = performance.now();
  assert.deepEqual(await purge(Date.now() + 1000), { closedObsolete: 0, deletedAlerts: 0, deletedMessages: 5000 });
  assert.ok(performance.now() - t1 < 10_000);
  assert.equal((await userTotals(ids[0])).expired, 5000);
});

test("[AL08] an alert waiting for its other exchanges is reported as waiting, so polling stays fast; an unchanged publication costs one query", async () => {
  const { service } = await fresh();
  await surge("AAAUSDT", { ageMs: 5000 });
  assert.deepEqual(await service.fanOutMarketAlerts(), { alerts: 0, queued: 0, expired: 0, suppressed: 0, waiting: 1 });
  clock += 30_000;
  assert.equal((await service.fanOutMarketAlerts()).queued, 1);
  let reads = 0;
  const all = service.data.allSignals.bind(service.data);
  service.data.allSignals = async (...a) => { reads++; return all(...a); };
  await service.fanOut(); await service.fanOut(); await service.fanOut();
  assert.equal(reads, 1);
});

test("[AL09] before migration 052 the same application closes a backlog, delivers, and reports that retention is not available", async () => {
  const { service, store } = await fresh({ level: "051" });
  for (let i = 0; i < 60; i++) await surge("B" + i + "USDT", { ageMs: 2 * HOUR, detectedMsAgo: 2 * HOUR });
  await surge("AAAUSDT");
  const r = await service.fanOutMarketAlerts();
  assert.deepEqual([r.expired, r.queued], [60, 1]);
  const tg = telegram();
  await send(service, tg);
  assert.equal(tg.sent.length, 1);
  assert.equal(await store.alertRetention(), null);
  assert.equal(await service.admin.alertTotals(), null);
  await service.sweep();
  // 052 is then applied under the running application: earlier records expire by their age.
  await applyMigrations(admin, FILES);
  assert.equal((await store.alertRetention()).hours, 24);
  assert.deepEqual(await purge(clock + 25 * HOUR), { closedObsolete: 0, deletedAlerts: 61, deletedMessages: 1 });
  assert.equal((await service.admin.alertTotals()).alerts, 61);
});
