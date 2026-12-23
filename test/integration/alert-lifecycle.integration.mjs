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
test.after(async () => { await app?.close(); await admin.query("DROP SCHEMA IF EXISTS net CASCADE"); if (role !== null) await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`); await admin.close(); });

const one = async (sql, params = []) => (await admin.query(sql, params)).rows[0];
const n = async (sql, params = []) => Number((await one("SELECT count(*) AS n FROM " + sql, params)).n);
const purgeAll = (atMs, limit = 10_000) => one("SELECT vie_app.alert_purge($1, $2) AS r", [new Date(atMs), limit]).then(r => r.r);
/** For the tests without scanner rows: the event part must succeed and find nothing. */
const purge = async (atMs, limit) => { const { deletedEvents, ...r } = await purgeAll(atMs, limit); if (r.skipped === undefined) assert.equal(deletedEvents, 0, JSON.stringify(r)); return r; };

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

for (const level of ["039", "044", "051"]) test(`[AL09] at migration level ${level} the same application closes a backlog, delivers, and reports that retention is not available; 052 is then applied under it`, async () => {
  const { service, store } = await fresh({ level });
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

// ---------------------------------------------------------------------------------------------------
// Detected surges and their liquidity assessments (vie.volume_surge_events, vie.liquidity_assessments)
// ---------------------------------------------------------------------------------------------------
async function market(symbol) {
  return (await one("INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset, active, quote_volume_24h) VALUES ('binance', 'spot', $1, $2, true, 900000000) RETURNING market_id", [symbol, symbol.replace("USDT", "")])).market_id;
}
/** One detected surge, optionally assessed. */
async function event(marketId, symbol, ageMs, { severity = "high", tier = "A", ruleId = "surge_1h_1_3d" } = {}) {
  const at = Date.now() - ageMs;
  const id = (await one(`INSERT INTO vie.volume_surge_events (market_id, venue, product_type, symbol, window_start, window_end, window_turnover, baseline_turnover, multiple, severity, price_open, price_close, price_change_pct, quote_volume_24h, baseline_days, settings, detected_at, rule_id, window_minutes)
    VALUES ($1, 'binance', 'spot', $2, $3, $4, 80, 10, 8, $5, 1, 1.1, 10, 900000000, 7, '{}', $4, $6, 60) RETURNING event_id`, [marketId, symbol, new Date(at - HOUR), new Date(at), severity, ruleId])).event_id;
  if (tier !== null) await admin.query(`INSERT INTO vie.liquidity_assessments (event_id, market_id, venue, product_type, symbol, assessed_at, liquidity_tier, tradeability_status, assessment_status, policy_version, retry_count, refresh_count)
    VALUES ($1, $2, 'binance', 'spot', $3, $4, $5, $6, $7, 'spatium-liquidity-v1-provisional', 4, 4)`, [id, marketId, symbol, new Date(at), tier === "unverified" ? null : tier, tier === "unverified" ? "unverified" : tier === "C" ? "restricted" : "qualified", tier === "unverified" ? "unverified" : "assessed"]);
  return id;
}
/** An investigation of the event with one cited source event, without the sources themselves. */
async function investigate(eventId, marketId, ageMs, catalysts = 0) {
  const c = await admin.pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL session_replication_role = replica"); // only the link to the surge matters here; 043's own tests cover the evidence
    const at = new Date(Date.now() - ageMs);
    const id = (await c.query(`INSERT INTO vie.fi_surge_investigations (surge_event_id, market_id, crosswalk_id, asset_id, methodology_version, move_started_at, observed_at, attribution_as_of, status, event_count, potential_catalyst_count, source_policy_versions, input_metrics, attribution_hash, created_at)
      VALUES ($1, $2, gen_random_uuid(), 'fixture', 'fixture-v1', $3, $4, $4, $5, 1, $6, '[]', '{"multiple": 8}', $7, $4) RETURNING investigation_id`,
      [eventId, marketId, new Date(at.getTime() - HOUR), at, catalysts > 0 ? "POTENTIAL_CATALYST_CANDIDATE" : "RELATED_CONTEXT_ONLY", catalysts, String(catalysts).repeat(64)])).rows[0].investigation_id;
    await c.query(`INSERT INTO vie.fi_surge_investigation_events (investigation_id, event_id, event_version, tier, timing, relationship, link_confidence, version_recorded_at, link_recorded_at)
      VALUES ($1, gen_random_uuid(), 1, 'TIMING_UNKNOWN', 'UNKNOWN', 'DIRECT', 'LOW', $2, $2)`, [id, at]);
    await c.query("COMMIT");
    return id;
  } finally { c.release(); }
}
/** Every stored row, in any table of the product or the engine, whose text contains the needle. */
async function traces(needle) {
  const found = [];
  for (const { t } of (await admin.query("SELECT format('%I.%I', n.nspname, c.relname) AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('vie', 'vie_app', 'vie_pub') AND c.relkind IN ('r', 'p', 'm') AND NOT c.relispartition ORDER BY 1")).rows) {
    const rows = Number((await admin.query(`SELECT count(*) AS n FROM ${t} x WHERE strpos(x::text, $1) > 0`, [needle])).rows[0].n);
    if (rows > 0) found.push(t + ":" + rows);
  }
  return found;
}
const surgeTotals = async () => (await admin.query("SELECT day::text, symbol, rule_id, events, high, critical, tier_a, tier_b, tier_c, unverified, qualified, investigations, potential_catalysts FROM vie_app.v_surge_event_counts ORDER BY 1, 2, 3")).rows;
/** pg_net as the scanner sees it; there is nothing to fetch. */
const withPgNet = () => admin.query("CREATE SCHEMA IF NOT EXISTS net; CREATE TABLE IF NOT EXISTS net._http_response (id BIGINT, status_code INTEGER, content TEXT, headers JSONB, timed_out BOOLEAN, error_msg TEXT, created TIMESTAMPTZ)");

test("[AL10] a detected surge and its assessment expire together at 24 hours, the counts stay, and the scanner does not queue the old event again", async () => {
  await fresh();
  await withPgNet();
  await admin.query("UPDATE vie.scan_liquidity_policies SET qualified_from = now() - interval '30 days'");
  const m = await market("AAAUSDT");
  const old = await event(m, "AAAUSDT", 25 * HOUR), critical = await event(m, "AAAUSDT", 26 * HOUR, { severity: "critical", tier: "C" });
  await event(m, "AAAUSDT", 27 * HOUR, { tier: "unverified" });
  const young = await event(m, "AAAUSDT", 23 * HOUR);
  const before = await surgeTotals();
  assert.deepEqual(before.reduce((a, r) => [a[0] + Number(r.events), a[1] + Number(r.critical), a[2] + Number(r.tier_a), a[3] + Number(r.tier_c), a[4] + Number(r.unverified), a[5] + Number(r.qualified)], [0, 0, 0, 0, 0, 0]), [4, 1, 2, 1, 1, 2]);
  const tick = () => admin.query("SELECT vie.scan_orderbook_tick()");

  // Why both must go at once: an event without its assessment looks new to the scanner. The database refuses that.
  await assert.rejects(admin.query("DELETE FROM vie.liquidity_assessments WHERE event_id = $1", [old]), /only together with its surge event/u);
  await assert.rejects(admin.query("DELETE FROM vie.volume_surge_events WHERE event_id = $1", [old]), /foreign key/u);
  await assert.rejects(admin.query("UPDATE vie.volume_surge_events SET multiple = 9 WHERE event_id = $1", [old]), /append-only/u);
  await tick();
  assert.equal(await n("vie_app.market_alerts"), 0);

  assert.deepEqual(await purgeAll(Date.now()), { closedObsolete: 0, deletedAlerts: 0, deletedMessages: 0, deletedEvents: 3 });
  assert.deepEqual((await admin.query("SELECT event_id FROM vie.volume_surge_events UNION SELECT event_id FROM vie.liquidity_assessments")).rows, [{ event_id: young }]);
  assert.deepEqual(await surgeTotals(), before, "the same totals, now from the counts");
  await tick(); await tick();
  assert.equal(await n("vie_app.market_alerts"), 0, "nothing is announced again");
  assert.equal((await one("SELECT vie.liquidity_assess_and_publish($1, NULL, now(), 'LATE_RESPONSE') AS r", [critical])).r, null, "a late order-book result for a deleted event is ignored");
  assert.equal(await n("vie_app.market_alerts"), 0);

  // The control: the same event without an assessment is queued by the scanner, so the checks above can fail.
  await event(m, "AAAUSDT", 28 * HOUR, { tier: null });
  await tick();
  assert.equal(await n("vie_app.market_alerts"), 1);
  await assert.rejects(admin.query("DELETE FROM vie.volume_surge_events WHERE detected_at > now() - interval '1 minute'").then(async () => { await event(m, "AAAUSDT", MIN, { tier: null }); return admin.query("DELETE FROM vie.volume_surge_events WHERE detected_at > now() - interval '1 hour'"); }), /append-only/u, "a recent event cannot be deleted by anyone");
  for (const sql of ["DELETE FROM vie.surge_event_stats", "UPDATE vie.surge_event_stats SET events = events - 1", "TRUNCATE vie.surge_event_stats"]) await assert.rejects(admin.query(sql), /permanent|only increase/u, sql);
});

test("[AL10b] two cleanups in one transaction both work", async () => {
  await fresh();
  const m = await market("AAAUSDT");
  await event(m, "AAAUSDT", 25 * HOUR); await event(m, "AAAUSDT", 26 * HOUR);
  const c = await admin.pool.connect();
  try {
    await c.query("BEGIN");
    for (let i = 0; i < 2; i++) assert.equal((await c.query("SELECT vie_app.alert_purge(now(), 1) AS r")).rows[0].r.deletedEvents, 1, "cleanup " + (i + 1));
    await c.query("COMMIT");
  } finally { c.release(); }
  assert.deepEqual([await n("vie.volume_surge_events"), await n("vie.liquidity_assessments")], [0, 0]);
});

test("[AL11] a rule's cooldown outlives the deleted event: the real detector stays quiet until the cooldown is over", async () => {
  await fresh();
  await admin.query("UPDATE vie.scan_surge_rules SET enabled = (rule_id = 'surge_30m_3d')");
  await admin.query("UPDATE vie.scan_surge_rules SET cooldown_minutes = 10080 WHERE rule_id = 'surge_30m_3d'");
  const m = await market("AAAUSDT");
  const slot = 30 * MIN, t0 = Math.floor((Date.now() - 9 * 24 * HOUR) / slot) * slot;
  /** Seven quiet days in this half-hour slot, then a half hour at 20 times the volume that ends at `end`; returns the detector's event id. */
  const spike = async end => {
    await admin.query(`INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, fetched_at)
      SELECT $1, t, 1, 1, 1, 1, 1, CASE d WHEN 0 THEN 2000000 ELSE 100000 END, t + interval '5 minutes'
        FROM generate_series(0, 7) d, LATERAL (SELECT $2::timestamptz - d * interval '1 day' - i * interval '5 minutes' AS t FROM generate_series(1, 6) i) b ON CONFLICT DO NOTHING`, [m, new Date(end)]);
    return (await one("SELECT vie.scan_detect($1, $2) AS id", [m, new Date(end + 30_000)])).id;
  };
  const status = async () => (await one("SELECT last_eval_status AS s FROM vie.scan_surge_rule_state WHERE market_id = $1 AND rule_id = 'surge_30m_3d'", [m])).s;
  assert.notEqual(await spike(t0), null);
  assert.equal((await purgeAll(t0 + 25 * HOUR)).deletedEvents, 1);
  assert.equal(await n("vie.volume_surge_events"), 0);
  assert.equal(await spike(t0 + 26 * HOUR), null);
  assert.equal(await status(), "cooldown");
  assert.equal(await spike(t0 + 7 * 24 * HOUR - slot), null, "one window before the end of the 7 days");
  assert.notEqual(await spike(t0 + 7 * 24 * HOUR + 14 * HOUR), null, "a new surge after the cooldown is still detected");
  // The control: without the remembered time the detector repeats itself.
  await purgeAll(Date.now() + 24 * HOUR);
  await admin.query("UPDATE vie.scan_surge_rule_state SET last_surge_window_end = NULL");
  assert.notEqual(await spike(t0 + 8 * 24 * HOUR + 6 * HOUR), null);
});

test("[AL12] an interrupted purge changes nothing: a killed connection leaves every record and count as it was, and the next run completes it", async () => {
  const { service, ids } = await fresh();
  const m = await market("AAAUSDT");
  for (let i = 0; i < 20; i++) await event(m, "AAAUSDT", 25 * HOUR + i * MIN);
  await admin.query(`INSERT INTO vie_app.market_alerts (kind, source_ref, venue, product_type, symbol, audience, severity, payload, created_at, fanned_out_at, recipients)
    SELECT 'volume_surge', 'fixture:' || i, 'binance', 'spot', 'AAAUSDT', 'public', 'high', '{"windowMinutes": 60}', now() - interval '25 hours', now() - interval '25 hours', 1 FROM generate_series(1, 20) i`);
  await admin.query(`INSERT INTO vie_app.bot_messages (dedupe_key, user_id, chat_id, event, priority, body, state, sent_at, created_at)
    SELECT 'x|' || i, $1, 6100, 'market.volume_surge', 'high', '{}', 'sent', now() - interval '25 hours', now() - interval '25 hours' FROM generate_series(1, 20) i`, [ids[0]]);
  const state = async () => ({ stored: [await n("vie_app.market_alerts"), await n("vie_app.bot_messages"), await n("vie.volume_surge_events"), await n("vie.liquidity_assessments")],
    counted: [await n("vie_app.alert_market_stats"), await n("vie_app.alert_user_stats"), await n("vie.surge_event_stats")], market: await marketTotals(), user: await userTotals(ids[0]), surges: await surgeTotals() });
  const before = await state();
  assert.deepEqual([before.stored, before.counted], [[20, 20, 20, 20], [0, 0, 0]]);
  // Stop inside the last step, after the alerts, the messages and the assessments were deleted and counted.
  await admin.query(`CREATE FUNCTION vie.test_hang() RETURNS TRIGGER LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(30); RETURN OLD; END';
    CREATE TRIGGER zz_hang BEFORE DELETE ON vie.volume_surge_events FOR EACH STATEMENT EXECUTE FUNCTION vie.test_hang()`);
  const doomed = new Database({ connectionString: url, sslMode: "disable", maxConnections: 1 });
  const run = doomed.query("SELECT vie_app.alert_purge()").then(() => "finished", e => e.message);
  let pid = null;
  for (let i = 0; i < 100 && pid === null; i++) { pid = (await admin.query("SELECT pid FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND query LIKE '%alert_purge%' AND pid <> pg_backend_pid()")).rows[0]?.pid ?? null; if (pid === null) await sleep(50); }
  assert.notEqual(pid, null, "the purge reached its last step");
  assert.equal((await one("SELECT vie_app.alert_purge() AS r")).r.skipped, "another purge is running");
  await admin.query("SELECT pg_terminate_backend($1)", [pid]);
  assert.match(await run, /terminat|connection/iu);
  await doomed.close().catch(() => {});
  assert.deepEqual(await state(), before);

  // An error in the scanner part alone does not hold back the alert records; it is reported and retried.
  await admin.query("CREATE OR REPLACE FUNCTION vie.test_hang() RETURNS TRIGGER LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''fixture''; END'");
  assert.deepEqual(await purgeAll(Date.now()), { closedObsolete: 0, deletedAlerts: 20, deletedMessages: 20, eventError: "P0001" });
  assert.deepEqual((await state()).stored, [0, 0, 20, 20], "event and assessment both still there");
  await admin.query("DROP FUNCTION vie.test_hang() CASCADE");
  assert.equal((await purgeAll(Date.now())).deletedEvents, 20);
  const after = await state();
  assert.deepEqual([after.stored, after.market, after.user, after.surges], [[0, 0, 0, 0], before.market, before.user, before.surges]);
  assert.equal((await service.admin.alertTotals()).alerts, 20);
});

test("[AL13] an event in use is left alone: being assessed, waiting for its order book, or having an investigation written; concurrent purges count once", async () => {
  await fresh();
  const m = await market("AAAUSDT");
  const assessing = await event(m, "AAAUSDT", 30 * HOUR, { tier: null }), waiting = await event(m, "AAAUSDT", 31 * HOUR), cited = await event(m, "AAAUSDT", 32 * HOUR), revising = await event(m, "AAAUSDT", 33 * HOUR);
  for (let i = 0; i < 300; i++) await event(m, "AAAUSDT", 40 * HOUR + i * MIN);
  await admin.query("INSERT INTO vie.liquidity_orderbook_requests (request_id, event_id, market_id, venue, product_type, symbol, url) VALUES (1, $1, $2, 'binance', 'spot', 'AAAUSDT', 'https://example.invalid')", [waiting, m]);
  const before = await surgeTotals();
  const worker = await admin.pool.connect();
  try {
    await worker.query("BEGIN");
    await worker.query("SELECT 1 FROM vie.volume_surge_events WHERE event_id = $1 FOR KEY SHARE", [cited]); // what the foreign key of a new investigation takes
    await worker.query("INSERT INTO vie.liquidity_assessments (event_id, market_id, venue, product_type, symbol, assessed_at, tradeability_status, assessment_status, policy_version) VALUES ($1, $2, 'binance', 'spot', 'AAAUSDT', now(), 'unverified', 'unverified', 'x')", [assessing, m]);
    await worker.query("UPDATE vie.liquidity_assessments SET revision = revision + 1 WHERE event_id = $1", [revising]);
    const results = await Promise.all([1, 2, 3, 4].map(() => purgeAll(Date.now(), 100)));
    assert.ok(results.every(r => r.eventError === undefined), JSON.stringify(results));
    let removed = results.reduce((a, r) => a + (r.deletedEvents ?? 0), 0);
    for (let i = 0; i < 5; i++) removed += (await purgeAll(Date.now(), 100)).deletedEvents;
    assert.equal(removed, 300, "locked rows neither block the purge nor go with it");
    await worker.query("COMMIT");
  } finally { worker.release(); }
  assert.equal((await purgeAll(Date.now())).deletedEvents, 3, "free again");
  assert.deepEqual((await admin.query("SELECT e.event_id FROM vie.volume_surge_events e JOIN vie.liquidity_assessments a USING (event_id) ORDER BY e.detected_at")).rows.map(r => r.event_id), [waiting]);
  await admin.query("UPDATE vie.liquidity_orderbook_requests SET requested_at = now() - interval '61 minutes'");
  assert.equal((await purgeAll(Date.now())).deletedEvents, 1, "an abandoned request does not keep its event");
  assert.equal(await n("vie.liquidity_orderbook_requests"), 0);
  const total = (rows, k) => rows.reduce((a, r) => a + Number(r[k]), 0), after = await surgeTotals();
  for (const k of ["events", "high", "tier_a", "qualified"]) assert.equal(total(after, k), total(before, k), k);
  assert.equal(total(after, "unverified"), 1, "the assessment written meanwhile is counted too");
});

test("[AL14] a worker that dies after claiming a message, and a Telegram outage, lose nothing: each alert arrives once", async () => {
  const { service, another, store, ids } = await fresh();
  service.stillEligible = async () => ({ ok: true, reason: null });
  const s2 = another(); s2.stillEligible = service.stillEligible;
  for (let i = 0; i < 40; i++) await store.enqueue({ dedupeKey: "signal|" + i, userId: ids[0], chatId: String(1000 + i), event: "signal.confirmed", feature: null, priority: "high", body: { reply: { text: "n" + i, buttons: [] } }, notBeforeMs: clock });
  // Dies with 25 claimed and the first 10 sent and recorded.
  let calls = 0;
  const first = telegram(async () => { if (++calls > 10) throw new Error("process killed"); return null; });
  await assert.rejects(send(service, first), /process killed/u);
  assert.equal(await n("vie_app.bot_messages WHERE state = 'sending'"), 15);
  const second = telegram();
  assert.equal((await send(s2, second)).sent, 15, "the other worker takes what was not claimed");
  assert.equal((await send(s2, second)).sent, 0, "and not what may still be in progress");
  clock += 61_000;
  const outage = telegram(async () => ({ ok: false, blocked: false, permanent: false, retryAfterSeconds: null, description: "network" }));
  assert.equal((await send(s2, outage)).failed, 15);
  for (let i = 0; i < 12 && second.sent.length < 30; i++) { clock += 5 * MIN; await send(s2, second); }
  const texts = [...first.sent, ...second.sent].map(s => s.text);
  assert.equal(texts.length, 40);
  assert.equal(new Set(texts).size, 40);
  assert.equal(await n("vie_app.bot_messages WHERE state = 'sent'"), 40);
});

test("[AL15] nothing keeps an alert alive: its investigations expire with it, the counts stay, and no table holds a trace of it", async () => {
  const { service, store, ids } = await fresh();
  const m = await market("AAAUSDT");
  const old = await event(m, "AAAUSDT", 25 * HOUR), young = await event(m, "AAAUSDT", 3 * HOUR), recent = await event(m, "AAAUSDT", HOUR);
  const inv = await investigate(old, m, 25 * HOUR), inv2 = await investigate(old, m, 25 * HOUR, 1), kept = await investigate(young, m, 3 * HOUR);
  await investigate(recent, m, HOUR);
  // The same event as an alert: queued, sent, and its button pressed and answered, which returns the text to the bot.
  await surge("AAAUSDT", { eventId: old });
  await service.fanOutMarketAlerts();
  const tg = telegram();
  await send(service, tg);
  assert.equal(tg.sent.length, 1);
  const text = tg.sent[0].text, marker = "Marker" + old, from = { id: 6100, is_bot: false, first_name: "F" }, chat = { id: 6100, type: "private" };
  const alertMessage = { message_id: 1, date: 1, chat, text: text + marker, reply_markup: { inline_keyboard: [[{ text: marker, callback_data: "x" }]] } };
  await store.storeUpdate(1, { update_id: 1, callback_query: { id: "1", from, data: "volume:open", message: alertMessage } }, clock);
  await store.storeUpdate(2, { update_id: 2, message: { message_id: 2, from, chat, text: "/start", reply_to_message: alertMessage, quote: { text: marker } } }, clock);
  assert.deepEqual(await traces(marker), [], "the text that comes back is not stored");
  assert.equal(await n("vie_app.telegram_updates"), 2);
  assert.ok((await traces(old)).length >= 5, "the check finds the stored event: " + await traces(old));

  // Evidence is protected while its event is there, for every role.
  for (const sql of ["UPDATE vie.fi_surge_investigations SET event_count = 2", "UPDATE vie.fi_surge_investigation_events SET tier = 'POTENTIAL_CATALYST'", "DELETE FROM vie.fi_surge_investigation_events", "DELETE FROM vie.fi_surge_investigations"]) {
    await assert.rejects(admin.query(sql), /append-only|foreign key/u, sql);
  }
  await assert.rejects(admin.query("DELETE FROM vie.fi_surge_investigation_events WHERE investigation_id = $1", [inv]), /only together with its surge event/u);
  await assert.rejects(admin.pool.connect().then(async c => {
    try {
      await c.query("BEGIN");
      await c.query("DELETE FROM vie.fi_surge_investigation_events WHERE investigation_id = $1", [inv]);
      await c.query("DELETE FROM vie.fi_surge_investigations WHERE investigation_id = $1", [inv]);
      await c.query("COMMIT");
    } finally { await c.query("ROLLBACK"); c.release(); }
  }), /only together with its surge event/u);

  const before = await surgeTotals();
  await admin.query("UPDATE vie_app.market_alerts SET created_at = created_at - interval '25 hours'");
  await admin.query("UPDATE vie_app.bot_messages SET expires_at = now() - interval '1 minute'");
  const r = await purgeAll(Date.now());
  assert.equal(r.eventError, undefined, JSON.stringify(r));
  for (const needle of [old, inv, inv2, text.slice(0, 40)]) assert.deepEqual(await traces(needle), [], needle);
  assert.deepEqual((await admin.query("SELECT investigation_id FROM vie.fi_surge_investigations ORDER BY created_at")).rows.length, 2, "current ones stay");
  assert.equal(await n("vie.fi_surge_investigation_events WHERE investigation_id = $1", [kept]), 1);
  assert.deepEqual(await surgeTotals(), before, "events, investigations and catalysts are still counted");
  assert.deepEqual(before.reduce((a, x) => [a[0] + Number(x.events), a[1] + Number(x.investigations), a[2] + Number(x.potential_catalysts)], [0, 0, 0]), [3, 4, 1]);
  assert.equal((await userTotals(ids[0])).delivered, 1);
});
