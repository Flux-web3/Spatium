// VIE-009 SPATIUM product on PostgreSQL 17: identity, sessions, entitlements,
// commercial flows (one-time Stars invoices; recurring disabled), webhook
// exactly-once processing, the HTTP API contract, notifications fan-out and
// delivery against a mock Bot API. Fixture rows only: the publication is
// test_demo / synthetic, the bot token is a syntactically valid fake, and the
// payment provider is the test-only fake provider. Nothing contacts Telegram.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Database, PublicationRepository, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import {
  CONSENT_VERSION, FakePaymentProvider, FixedWindowLimiter, PostgresProductData, PostgresProductStore, ProductService, SendPacer, loadProductContract, signInitDataForTest
} from "../../packages/product/dist/index.js";
import { createProductServer, deliver, processUpdates } from "../../apps/product/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS = path.join(ROOT, "db/migrations");
const TOKEN = "123456789:AAFixtureTokenForTestsOnly_notReal0123";
const WEBHOOK_SECRET = "fixture-webhook-secret-not-real-0123456789";
const contract = loadProductContract();
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 12 });
test.after(async () => { await db.close(); });

let clock = Math.floor(Date.now() / 1000) * 1000;
const now = () => clock;
const DAY = 86_400_000;
const CONFIG = Object.freeze({ environment: "test", botToken: TOKEN, botUsername: "spatium_fixture_bot", miniAppUrl: "https://miniapp.example.invalid/", freeActiveDelaySeconds: 3600,
  publicationRights: true, termsUrl: "https://example.invalid/terms", supportContact: "@support_fixture", paySupportContact: "@paysupport_fixture" });
const ALL_ON = ["product.enabled", "registration.open", "market.publication.enabled", "signals.publication.enabled", "performance.publication.enabled", "telegram.delivery.enabled", "payments.enabled", "commercial.automation.enabled"];

// ---------------------------------------------------------------------------
// Fixtures: a test_demo publication of synthetic signals (clearly labelled, never evidence)
// ---------------------------------------------------------------------------
const hex = n => randomBytes(n).toString("hex");
function signal(i, state, issuedAtMs) {
  const resolved = !["qualified", "active"].includes(state);
  return { publicId: "sg_" + String(i).padStart(24, "0"), recordClass: "forward_shadow", dataClass: "synthetic", label: "SHADOW / SIMULATED — FIXTURE, NOT EVIDENCE",
    strategyId: "fixture_strategy", strategyVersion: "0.0.0-fixture", configHashPrefix: "fixture0", venue: i % 2 === 0 ? "binance" : "bybit", productType: i % 3 === 0 ? "linear_perpetual" : "spot",
    symbol: ["BTCUSDT", "ETHUSDT", "SOLUSDT"][i % 3], timeframe: "1h", direction: "long", issuedAt: new Date(issuedAtMs).toISOString(), entryReferencePrice: "100.00", initialStopPrice: "95.00",
    lifecycleState: state, outcome: resolved ? (state === "stopped" ? "loss" : "win") : "open", exitReason: resolved ? state : null, entryAt: new Date(issuedAtMs + 60_000).toISOString(),
    exitAt: resolved ? new Date(issuedAtMs + 3_600_000).toISOString() : null, holdingHours: resolved ? 1 : null, grossReturn: resolved ? "0.0100" : null, netReturn: resolved ? "0.0080" : null,
    netCompleteness: "complete", rMultiple: resolved ? "0.5" : null, maxFavorableExcursion: null, maxAdverseExcursion: null, unrealizedGrossReturn: null, fundingStatus: "not_applicable",
    fillModel: "next_open", flags: [], asOf: new Date(clock).toISOString() };
}
function snapshot(kind, label, startMs) {
  // Deterministic, as in production (publicIdFor("snapshot", reportKey + "#" + revision)): republication keeps the id.
  return { snapshotPublicId: "rp_" + createHash("sha256").update(kind + "|" + label + "#1").digest("hex").slice(0, 24), label: "SHADOW / SIMULATED — FIXTURE, NOT EVIDENCE", dataClass: "synthetic", periodKind: kind, periodLabel: label, periodStart: new Date(startMs).toISOString(),
    periodEnd: new Date(startMs + DAY).toISOString(), cutoff: new Date(startMs + DAY).toISOString(), partial: false, revision: 1, generatedAt: new Date(clock).toISOString(),
    funnel: null, independent: { completed: 2, open: 2, wins: 1, losses: 1, breakeven: 0, winRate: "0.5", netCompleteness: "complete", sampleAdequacy: "insufficient" }, portfolio: null,
    limitations: ["fixture"], sampleAdequacy: "insufficient", versions: {}, contentHash: hex(32) };
}
let SIGNALS = [];
async function publish(signals) {
  SIGNALS = signals;
  await new PublicationRepository(db).publish({ mode: "test_demo", asOfMs: clock, signals, snapshots: [{ record: snapshot("daily", "2027-01-30", clock - 2 * DAY), sourceSnapshotId: "fixture" }],
    methodology: { fixture: true, note: "test_demo fixture publication" }, createdBy: "product-integration" });
}

async function fresh({ flags = ALL_ON } = {}) {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
  clock = Math.floor(Date.now() / 1000) * 1000;
  await publish([signal(1, "active", clock - 10 * 60_000), signal(2, "qualified", clock - 2 * 3_600_000), signal(3, "exited", clock - 5 * 3_600_000), signal(4, "stopped", clock - 6 * 3_600_000)]);
  const store = new PostgresProductStore(db);
  for (const f of flags) await store.setFlag(f, true, "integration fixture", "test", clock);
  const answers = { calls: [], async answerCallbackQuery(id, text) { this.calls.push([id, text]); } };
  const payments = new FakePaymentProvider("test");
  const service = new ProductService(contract, store, new PostgresProductData(db), payments, CONFIG, answers, now);
  return { service, store, payments, answers };
}

const tgUser = (id, extra = {}) => JSON.stringify({ id, first_name: "Fixture" + id, username: "fixture_" + id, language_code: "en", ...extra });
const initData = (id, authDateMs = clock) => signInitDataForTest({ auth_date: String(Math.floor(authDateMs / 1000)), query_id: "AAfixture" + id, user: tgUser(id) }, TOKEN);
async function signIn(service, id) {
  const s = await service.createSession(initData(id));
  const a = await service.authenticate(s.token);
  return { token: s.token, a, user: a.user };
}
async function consented(service, id) {
  const s = await signIn(service, id);
  await service.acceptConsent(s.user);
  return { ...s, user: (await service.store.loadUser(s.user.userId)) };
}
const count = async (sql, params = []) => Number((await db.query(sql, params)).rows[0].n);

// ---------------------------------------------------------------------------
// Identity and sessions
// ---------------------------------------------------------------------------
test("[PI01] AC-AUTH-04: 50 concurrent first sign-ins of one Telegram user create exactly one SPATIUM user", async () => {
  const { service } = await fresh();
  const raw = initData(5001);
  const results = await Promise.all(Array.from({ length: 50 }, () => service.createSession(raw)));
  assert.equal(new Set(results.map(r => r.user.userId)).size, 1);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.users"), 1);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.telegram_identities WHERE telegram_user_id = 5001"), 1);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.sessions"), 50);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.sessions WHERE token_hash = ANY($1)", [results.map(r => r.token)]), 0, "raw tokens are never stored");
});

test("[PI02] sessions: tampered/stale initData refused, registration gate, idle expiry, logout; AC-AUTH-06 suspension revokes sessions in the same transaction", async () => {
  const { service, store } = await fresh();
  await assert.rejects(service.createSession(initData(5002).replace(/hash=([0-9a-f])/u, (_, c) => "hash=" + (c === "0" ? "1" : "0"))), e => e.code === "unauthorized");
  await assert.rejects(service.createSession(initData(5002, clock - 301_000)), e => e.code === "unauthorized" && e.detail === "stale");
  await store.setFlag("registration.open", false, "fixture", "test", clock);
  await assert.rejects(service.createSession(initData(5002)), e => e.code === "registration_closed");
  await store.setFlag("registration.open", true, "fixture", "test", clock);
  const u = await signIn(service, 5002);
  const second = await signIn(service, 5002);
  clock += 3_600_000; // idle TTL
  await assert.rejects(service.authenticate(u.token), e => e.code === "unauthorized");
  clock -= 3_600_000;
  await service.logout(second.a);
  await assert.rejects(service.authenticate(second.token), e => e.code === "unauthorized");
  const victim = await signIn(service, 5003);
  const v2 = await signIn(service, 5003);
  const admin = await signIn(service, 5004);
  await store.setRole(admin.user.userId, "admin", true, "fixture", clock);
  const adminA = await service.authenticate(admin.token);
  await service.adminSetStatus(adminA, victim.user.userId, "suspended", "fixture suspension", "req_fixture");
  for (const t of [victim.token, v2.token]) await assert.rejects(service.authenticate(t), e => e.code === "unauthorized");
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.sessions WHERE user_id = $1 AND revoked_at IS NULL", [victim.user.userId]), 0);
  await assert.rejects(service.createSession(initData(5003)), e => e.code === "user_suspended");
  const audit = (await db.query("SELECT action, detail FROM vie_app.audit_log WHERE entity_id = $1 AND action = 'user.suspended'", [victim.user.userId])).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].detail.sessionsRevoked, 2);
});

test("[PI03] AC-ACC-05: admin mutations need admin/owner and fresh authentication; support may only read", async () => {
  const { service, store } = await fresh();
  const target = await signIn(service, 6001);
  const support = await signIn(service, 6002);
  await store.setRole(support.user.userId, "support", true, "fixture", clock);
  const supportA = await service.authenticate(support.token);
  await assert.rejects(service.adminGrant(supportA, target.user.userId, { tier: "pro", endsAt: null, reason: "nope" }, "r"), e => e.code === "forbidden_role");
  assert.ok((await service.adminUser(supportA, target.user.userId, "r")).userId === target.user.userId);
  const admin = await signIn(service, 6003);
  await store.setRole(admin.user.userId, "admin", true, "fixture", clock);
  clock += 301_000; // step-up window (300 s) passed, session still valid
  const stale = await service.authenticate(admin.token);
  await assert.rejects(service.adminGrant(stale, target.user.userId, { tier: "pro", endsAt: null, reason: "late" }, "r"), e => e.code === "step_up_required");
  clock -= 301_000;
  const fresh2 = await service.authenticate(admin.token);
  const g = await service.adminGrant(fresh2, target.user.userId, { tier: "pro", endsAt: new Date(clock + 7 * DAY).toISOString(), reason: "fixture grant" }, "r1");
  await service.adminRevokeGrant(fresh2, g.grantId, "fixture revoke", "r2");
  await assert.rejects(service.adminRevokeGrant(fresh2, g.grantId, "again", "r3"), e => e.code === "conflict");
  const actions = (await db.query("SELECT action FROM vie_app.audit_log WHERE entity_id = $1 ORDER BY audit_id", [g.grantId])).rows.map(r => r.action);
  assert.deepEqual(actions, ["grant.created", "grant.revoked"], "AC-ACC-04: grant and revocation audited");
});

// ---------------------------------------------------------------------------
// Commercial: trial, offer, one-time invoices, idempotent payment, refunds
// ---------------------------------------------------------------------------
const pay = (order, over = {}) => ({ update_id: Number.parseInt(hex(3), 16), message: { message_id: 1, from: { id: order.tg, first_name: "F", is_bot: false }, chat: { id: order.tg, type: "private" },
  successful_payment: { currency: "XTR", total_amount: order.amountStars, invoice_payload: order.orderId, telegram_payment_charge_id: order.charge, ...over } } });

test("[PI04] AC-COM-01..04, AC-PAY-04: no-trial route buys 1,500 first month exactly once; recurring and annual refused; amount mismatch flagged", async () => {
  const { service, payments } = await fresh();
  const u = await consented(service, 7001);
  await assert.rejects(service.createInvoice(u.user, { planId: "monthly", offer: null }), e => e.code === "commercial_refused" && e.detail === "recurring_subscriptions_disabled");
  await assert.rejects(service.createInvoice(u.user, { planId: "annual", offer: null }), e => e.detail === "plan_unverified_in_telegram_test_environment");
  await assert.rejects(service.createInvoice(u.user, { planId: "monthly", offer: "first_month" }), e => e.detail === "no_route_selected");
  await service.waiveTrial(u.user);
  await assert.rejects(service.startTrial(u.user), e => e.detail === "trial_not_eligible");
  const inv = await service.createInvoice(u.user, { planId: "monthly", offer: "first_month" });
  assert.equal(inv.amountStars, 1500);
  assert.match(inv.disclosure, /second purchase/u);
  assert.equal(inv.continuation.available, false);
  assert.equal(inv.invoice.prices[0].amount, 1500);
  assert.equal("subscription_period" in payments.calls.at(-1).args[0], false);
  // Pre-checkout: wrong amount declined, exact approved
  assert.deepEqual(await service.preCheckout({ id: "q1", fromTelegramUserId: "7001", currency: "XTR", totalAmount: 1499, invoicePayload: inv.orderId }), { ok: false, reason: "amount_mismatch" });
  assert.deepEqual(await service.preCheckout({ id: "q2", fromTelegramUserId: "7001", currency: "XTR", totalAmount: 1500, invoicePayload: inv.orderId }), { ok: true, reason: null });
  // A mismatched successful_payment grants nothing and flags the order
  const bad = await service.handleUpdate(pay({ tg: 7001, amountStars: 1, orderId: inv.orderId, charge: "ch_bad" }));
  assert.equal(bad.outcome, "payment_not_granted:amount_mismatch");
  assert.equal((await service.store.order(inv.orderId)).state, "flagged");
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.entitlement_grants WHERE kind = 'purchase'"), 0);
  // A second invoice for the same offer, paid correctly, grants 30 days
  const inv2 = await service.createInvoice(u.user, { planId: "monthly", offer: "first_month" });
  const ok = await service.handleUpdate(pay({ tg: 7001, amountStars: 1500, orderId: inv2.orderId, charge: "ch_good" }));
  assert.equal(ok.outcome, "payment_granted");
  const g = (await db.query("SELECT starts_at, ends_at FROM vie_app.entitlement_grants WHERE order_id = $1", [inv2.orderId])).rows[0];
  assert.equal(g.ends_at.getTime() - g.starts_at.getTime(), 30 * DAY);
  await assert.rejects(service.createInvoice(u.user, { planId: "monthly", offer: "first_month" }), e => e.detail === "offer_already_used", "AC-COM-02: once per user");
  // Quarterly after the first month starts when the paid month ends (no lost time)
  const q = await service.createInvoice((await service.store.loadUser(u.user.userId)), { planId: "quarterly", offer: null });
  assert.equal(q.amountStars, 7500);
  assert.equal((await service.handleUpdate(pay({ tg: 7001, amountStars: 7500, orderId: q.orderId, charge: "ch_q" }))).outcome, "payment_granted");
  const gq = (await db.query("SELECT starts_at FROM vie_app.entitlement_grants WHERE order_id = $1", [q.orderId])).rows[0];
  assert.equal(gq.starts_at.getTime(), g.ends_at.getTime());
});

test("[PI04b] AC-COM-02: two open introductory invoices cannot both be fulfilled; a duplicate charge is refunded, never granted", async () => {
  const { service, payments } = await fresh();
  const u = await consented(service, 7051);
  await service.waiveTrial(u.user);
  const a = await service.createInvoice(u.user, { planId: "monthly", offer: "first_month" });
  assert.deepEqual(await service.preCheckout({ id: "qa", fromTelegramUserId: "7051", currency: "XTR", totalAmount: 1500, invoicePayload: a.orderId }), { ok: true, reason: null });
  // A second invoice supersedes the first: the first can no longer pass pre-checkout
  const b = await service.createInvoice(u.user, { planId: "monthly", offer: "first_month" });
  assert.equal((await service.store.order(a.orderId)).state, "expired");
  assert.deepEqual(await service.preCheckout({ id: "qa2", fromTelegramUserId: "7051", currency: "XTR", totalAmount: 1500, invoicePayload: a.orderId }), { ok: false, reason: "order_not_pending" });
  assert.deepEqual(await service.preCheckout({ id: "qb", fromTelegramUserId: "7051", currency: "XTR", totalAmount: 1500, invoicePayload: b.orderId }), { ok: true, reason: null });
  // Race: the first invoice had already passed pre-checkout, so Telegram completes it; it is honoured
  assert.equal((await service.handleUpdate(pay({ tg: 7051, amountStars: 1500, orderId: a.orderId, charge: "ch_a" }))).outcome, "payment_granted");
  // The second invoice is now declined at pre-checkout ...
  assert.deepEqual(await service.preCheckout({ id: "qb2", fromTelegramUserId: "7051", currency: "XTR", totalAmount: 1500, invoicePayload: b.orderId }), { ok: false, reason: "offer_already_used" });
  // ... and if it was still charged, nothing is granted and the charge is refunded automatically
  const dup = await service.handleUpdate(pay({ tg: 7051, amountStars: 1500, orderId: b.orderId, charge: "ch_b" }));
  assert.equal(dup.outcome, "payment_not_granted:offer_already_used");
  assert.deepEqual(payments.calls.filter(c => c.op === "refundStarPayment").map(c => c.args), [["7051", "ch_b"]]);
  assert.equal((await service.store.order(b.orderId)).state, "refunded");
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.entitlement_grants WHERE user_id = $1 AND kind = 'purchase' AND revoked_at IS NULL", [u.user.userId]), 1);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.audit_log WHERE action = 'payment.refunded' AND entity_id = $1 AND actor_kind = 'system'", [b.orderId]), 1);
  // A flagged (mismatched) charge keeps its charge id and can be refunded by an operator
  const q = await service.createInvoice(await service.store.loadUser(u.user.userId), { planId: "quarterly", offer: null });
  await service.handleUpdate(pay({ tg: 7051, amountStars: 1, orderId: q.orderId, charge: "ch_q_bad" }));
  const flagged = await service.store.order(q.orderId);
  assert.equal(flagged.state, "flagged");
  assert.equal(flagged.chargeId, "ch_q_bad");
  assert.deepEqual(await service.refundOrder(q.orderId, "operator-test"), { ok: true, reason: null });
  assert.equal((await service.store.order(q.orderId)).state, "refunded");
});

test("[PI05] AC-PAY-01: 1,000 replays of one successful_payment (concurrent and sequential) grant exactly once", async () => {
  const { service, store } = await fresh();
  const u = await consented(service, 7101);
  await store.setChat("7101", "7101", clock);
  const inv = await service.createInvoice(u.user, { planId: "quarterly", offer: null });
  const p = { fromTelegramUserId: "7101", currency: "XTR", totalAmount: 7500, invoicePayload: inv.orderId, telegramPaymentChargeId: "ch_replay", providerPaymentChargeId: null, isRecurring: false, subscriptionExpirationDate: null };
  const results = [];
  for (let batch = 0; batch < 10; batch++) results.push(...(await Promise.all(Array.from({ length: 100 }, () => service.successfulPayment(p).catch(e => ({ granted: false, reason: "error:" + e.code }))))));
  assert.equal(results.length, 1000);
  assert.equal(results.filter(r => r.granted).length, 1);
  assert.ok(results.filter(r => !r.granted).every(r => r.reason === "duplicate_charge" || r.reason === "order_not_pending" || /^error:/u.test(r.reason)));
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.entitlement_grants WHERE order_id = $1", [inv.orderId]), 1);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.payment_events WHERE order_id = $1 AND kind = 'paid'", [inv.orderId]), 1);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.bot_messages WHERE event = 'payment.received'"), 1, "one receipt");
});

test("[PI06] AC-PAY-02 / AC-COM-07: with payments disabled no invoice is created and every pre-checkout query is declined", async () => {
  const { service, store, payments } = await fresh();
  const u = await consented(service, 7201);
  const inv = await service.createInvoice(u.user, { planId: "quarterly", offer: null });
  await store.setFlag("payments.enabled", false, "fixture off", "test", clock);
  const before = payments.calls.filter(c => c.op === "createInvoiceLink").length;
  await assert.rejects(service.createInvoice(u.user, { planId: "quarterly", offer: null }), e => e.status === 403 || e.status === 503);
  assert.equal(payments.calls.filter(c => c.op === "createInvoiceLink").length, before);
  const d = await service.preCheckout({ id: "q", fromTelegramUserId: "7201", currency: "XTR", totalAmount: 7500, invoicePayload: inv.orderId });
  assert.deepEqual(d, { ok: false, reason: "payments_disabled" });
  assert.deepEqual(payments.calls.at(-1), { op: "answerPreCheckoutQuery", args: ["q", { ok: false, reason: "payments_disabled", message: "Purchases are not available right now." }] });
  await store.setFlag("commercial.automation.enabled", false, "fixture off", "test", clock);
  const v = await consented(service, 7202);
  await assert.rejects(service.startTrial(v.user), e => e.detail === "flag_disabled:commercial.automation.enabled");
});

test("[PI07] trial lifecycle: starts once, ends exactly at its end instant with an audit row; refund revokes a purchase grant", async () => {
  const { service } = await fresh();
  const u = await consented(service, 7301);
  const acc = await service.startTrial(u.user);
  assert.equal(acc.tier, "pro");
  assert.equal(acc.trial.state, "active");
  const end = Date.parse(acc.trial.endsAt);
  clock = end - 1;
  assert.equal((await service.me(await service.store.loadUser(u.user.userId))).tier, "pro");
  clock = end;
  assert.equal((await service.me(await service.store.loadUser(u.user.userId))).tier, "free");
  const sw = await service.sweep();
  assert.equal(sw.expiredTrials, 1);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.audit_log WHERE action = 'trial.expired' AND entity_id = $1", [u.user.userId]), 1);
  const offer = await service.createInvoice(await service.store.loadUser(u.user.userId), { planId: "monthly", offer: "first_month" });
  assert.equal(offer.amountStars, 2250, "trial path: 25% off");
  await service.handleUpdate(pay({ tg: 7301, amountStars: 2250, orderId: offer.orderId, charge: "ch_t" }));
  assert.equal((await service.me(await service.store.loadUser(u.user.userId))).tier, "pro");
  const refund = await service.handleUpdate({ update_id: 99, message: { message_id: 2, from: { id: 7301, first_name: "F" }, chat: { id: 7301, type: "private" },
    refunded_payment: { currency: "XTR", total_amount: 2250, invoice_payload: offer.orderId, telegram_payment_charge_id: "ch_t" } } });
  assert.equal(refund.outcome, "refund_recorded");
  assert.equal((await service.me(await service.store.loadUser(u.user.userId))).tier, "free");
  assert.equal((await service.store.order(offer.orderId)).state, "refunded");
  const replay = await service.refundRecorded("ch_t", "telegram", null);
  assert.deepEqual(replay, { ok: true, reason: "already_refunded" });
});

// ---------------------------------------------------------------------------
// HTTP API and webhook (contract-driven)
// ---------------------------------------------------------------------------
async function withServer(ctx, fn) {
  const server = createProductServer({ service: ctx.service, limiter: new FixedWindowLimiter(contract.rateLimits), webhookSecret: WEBHOOK_SECRET, bundle: new Map(), trustProxy: false, log: () => {}, now });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  try { return await fn(base); } finally { await new Promise(r => server.close(r)); }
}
/** fetch refuses a GET body, so that one case (AC-API-01: a GET with a body is 400) goes through node:http. */
const rawGetWithBody = (base, p, headers, body) => new Promise((resolve, reject) => {
  const req = http.request(base + p, { method: "GET", headers: { ...headers, "content-length": Buffer.byteLength(body) } }, res => {
    let text = ""; res.setEncoding("utf8"); res.on("data", c => { text += c; });
    res.on("end", () => resolve({ status: res.statusCode, headers: new Headers(Object.entries(res.headers).map(([k, v]) => [k, String(v)])), json: text.length > 0 ? JSON.parse(text) : null }));
  });
  req.on("error", reject); req.end(body);
});
const call = async (base, method, p, { token, body, headers = {} } = {}) => {
  if (method === "GET" && body !== undefined) return rawGetWithBody(base, p, { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json", ...headers }, typeof body === "string" ? body : JSON.stringify(body));
  const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text.length > 0 ? JSON.parse(text) : null };
};
const SAMPLE = { publicId: "sg_" + "1".padStart(24, "0"), kind: "daily", label: "2027-01-30", watchlistId: "wl_" + "0".repeat(24), userId: "usr_" + "0".repeat(24), grantId: "gr_" + "0".repeat(24) };
const pathOf = e => e.path.replace(/\{(\w+)\}/gu, (_, k) => SAMPLE[k]);

test("[PI08] AC-AUTH-05 / AC-SEC-03: every endpoint except health, session.create and the webhook refuses a missing or forged session; headers are restrictive", async () => {
  const ctx = await fresh();
  await withServer(ctx, async base => {
    let checked = 0;
    for (const e of contract.endpoints) {
      if (["health", "session.create", "telegram.webhook"].includes(e.id)) continue;
      for (const token of [undefined, "A".repeat(43), "short"]) {
        const r = await call(base, e.method, pathOf(e), { token, body: e.request === null ? undefined : {} });
        assert.equal(r.status, 401, e.id + " token=" + String(token) + " -> " + r.status);
        checked++;
      }
    }
    assert.ok(checked >= 3 * (contract.endpoints.length - 3));
    const h = await call(base, "GET", "/api/app/v1/health");
    assert.equal(h.status, 200);
    assert.match(h.headers.get("content-security-policy"), /default-src 'none'/u);
    assert.match(h.headers.get("content-security-policy"), /frame-ancestors 'none'/u);
    assert.equal(h.headers.get("x-content-type-options"), "nosniff");
    assert.match(h.headers.get("strict-transport-security"), /max-age=\d+/u);
    assert.match(h.headers.get("cache-control"), /no-store/u);
    assert.equal(h.headers.get("x-powered-by"), null);
    const miss = await call(base, "GET", "/index.html");
    assert.equal(miss.status, 404);
  });
});

test("[PI09] AC-API-01: unknown or duplicate query parameters, unexpected bodies, wrong content type and unknown fields are 400", async () => {
  const ctx = await fresh();
  const u = await consented(ctx.service, 8001);
  await withServer(ctx, async base => {
    const t = u.token;
    for (const [m, p, opt] of [["GET", "/api/app/v1/signals?view=history&bogus=1", {}], ["GET", "/api/app/v1/signals?view=history&view=active", {}], ["GET", "/api/app/v1/signals?limit=500", {}],
      ["GET", "/api/app/v1/me?x=1", {}], ["GET", "/api/app/v1/me", { body: "{}" }], ["PUT", "/api/app/v1/preferences", { body: '{"alerts":{},"alerts":{}}' }],
      ["POST", "/api/app/v1/watchlists", { body: { name: "x", instruments: [], extra: true } }], ["POST", "/api/app/v1/access/invoices", { body: { planId: "quarterly", priceStars: 1 } }],
      ["POST", "/api/app/v1/watchlists", { body: "name=x", headers: { "content-type": "application/x-www-form-urlencoded" } }]]) {
      const r = await call(base, m, p, { token: t, ...opt });
      assert.equal(r.status, 400, m + " " + p + " -> " + r.status + " " + JSON.stringify(r.json));
      assert.equal(r.json.error, "invalid_request");
      assert.match(r.json.requestId, /^[A-Za-z0-9_-]+$/u);
    }
    assert.equal((await call(base, "PATCH", "/api/app/v1/me", { token: t })).status, 405);
    assert.equal((await call(base, "GET", "/api/app/v2/me", { token: t })).status, 404);
  });
});

test("[PI10] AC-API-03 / AC-ACC-02 / AC-ACC-05: no cross-user writes; free users cannot reach paid features or admin endpoints through the API", async () => {
  const ctx = await fresh();
  const a = await consented(ctx.service, 8101);
  const b = await consented(ctx.service, 8102);
  await withServer(ctx, async base => {
    const created = await call(base, "POST", "/api/app/v1/watchlists", { token: a.token, body: { name: "A list", instruments: [{ venue: "binance", productType: "spot", symbol: "BTCUSDT" }] } });
    assert.equal(created.status, 201);
    const id = created.json.watchlistId;
    assert.equal((await call(base, "PUT", "/api/app/v1/watchlists/" + id, { token: b.token, body: { name: "hijack", instruments: [] } })).status, 404);
    assert.equal((await call(base, "DELETE", "/api/app/v1/watchlists/" + id, { token: b.token })).status, 404);
    assert.equal((await call(base, "GET", "/api/app/v1/watchlists", { token: b.token })).json.items.length, 0);
    assert.equal((await call(base, "GET", "/api/app/v1/watchlists", { token: a.token })).json.items[0].name, "A list");
    // Free tier: breakdowns are paid; active signals are delayed (the 10-minute-old signal is hidden, the 2-hour-old one is shown delayed)
    assert.equal((await call(base, "GET", "/api/app/v1/performance/breakdown?by=venue", { token: a.token })).status, 403);
    const active = await call(base, "GET", "/api/app/v1/signals?view=active", { token: a.token });
    assert.equal(active.status, 200);
    assert.deepEqual(active.json.items.map(i => [i.publicId, i.delayed]), [[SIGNALS[1].publicId, true]]);
    assert.equal(active.json.realTime, false);
    for (const e of contract.endpoints.filter(x => x.path.includes("/admin/"))) {
      const r = await call(base, e.method, pathOf(e), { token: a.token, body: e.request === null ? undefined : {} });
      assert.equal(r.status, 403, e.id);
    }
    // Pro (trial) sees active signals in real time
    await call(base, "POST", "/api/app/v1/access/trial", { token: a.token, body: {} });
    const pro = await call(base, "GET", "/api/app/v1/signals?view=active", { token: a.token });
    assert.deepEqual(pro.json.items.map(i => i.publicId).sort(), [SIGNALS[0].publicId, SIGNALS[1].publicId].sort());
    assert.equal(pro.json.realTime, true);
  });
});

test("[PI11] AC-SEC-02: the auth class is rate limited per client and returns Retry-After", async () => {
  const ctx = await fresh();
  await withServer(ctx, async base => {
    const statuses = [];
    for (let i = 0; i < 12; i++) statuses.push((await call(base, "POST", "/api/app/v1/session", { body: { initData: "x=1" } })).status);
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
    const limited = await call(base, "POST", "/api/app/v1/session", { body: { initData: initData(8201) } });
    assert.equal(limited.status, 429);
    assert.match(limited.headers.get("retry-after"), /^\d+$/u);
  });
});

test("[PI12] AC-BOT-01 / AC-BOT-03: webhook is authenticated, stores before acknowledging, and processes each update exactly once; consent gates signal content", async () => {
  const ctx = await fresh();
  const { service } = ctx;
  await withServer(ctx, async base => {
    const upd = (id, text) => ({ update_id: id, message: { message_id: id, from: { id: 9001, first_name: "Bo", is_bot: false }, chat: { id: 9001, type: "private" }, text } });
    const hook = (u, secret = WEBHOOK_SECRET) => call(base, "POST", "/telegram/webhook", { body: u, headers: { "x-telegram-bot-api-secret-token": secret } });
    assert.equal((await call(base, "POST", "/telegram/webhook", { body: upd(1, "/start") })).status, 401);
    assert.equal((await hook(upd(1, "/start"), "wrong-secret")).status, 401);
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.telegram_updates"), 0);
    for (let i = 0; i < 5; i++) assert.equal((await hook(upd(1, "/start"))).status, 200, "replays are acknowledged");
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.telegram_updates"), 1);
    assert.equal((await hook({ no: "id" })).status, 400);
    await processUpdates(service, () => {});
    await processUpdates(service, () => {});
    const replies = (await db.query("SELECT dedupe_key, body FROM vie_app.bot_messages ORDER BY message_id")).rows;
    assert.equal(replies.length, 1, "one reply for one update");
    assert.match(replies[0].body.reply.text, /not financial advice|consent|disclaimer/iu);
    assert.ok(replies[0].body.reply.buttons.flat().some(b => b.callbackData === "consent:" + CONSENT_VERSION));
    // /signals before consent shows no signal content
    await hook(upd(2, "/signals"));
    await processUpdates(service, () => {});
    const r2 = (await db.query("SELECT body FROM vie_app.bot_messages WHERE dedupe_key = 'reply|update:2|0'")).rows[0].body.reply.text;
    for (const s of SIGNALS) assert.ok(!r2.includes(s.symbol), "no signal content before consent");
    // consent via callback, then /signals lists the same records the API serves (AC-DATA-01)
    await hook({ update_id: 3, callback_query: { id: "cb1", from: { id: 9001, first_name: "Bo" }, message: { message_id: 1, chat: { id: 9001 } }, data: "consent:" + CONSENT_VERSION } });
    await hook(upd(4, "/signals"));
    await processUpdates(service, () => {});
    assert.deepEqual(ctx.answers.calls.at(-1), ["cb1", "Thank you."]);
    const r4 = (await db.query("SELECT body FROM vie_app.bot_messages WHERE dedupe_key = 'reply|update:4|0'")).rows[0].body.reply.text;
    const userId = await service.store.userIdByTelegram("9001");
    const api = await service.signals(await service.store.loadUser(userId), { view: "history", limit: "10" });
    assert.ok(api.items.length >= 2);
    for (const item of api.items) assert.ok(r4.includes(item.symbol), "bot lists the API's records");
    const states = (await db.query("SELECT state, count(*)::int AS n FROM vie_app.telegram_updates GROUP BY state ORDER BY state")).rows;
    assert.deepEqual(states, [{ state: "done", n: 4 }]);
  });
});

test("[PI13] malformed and unknown bot input fails safely (AC-BOT-02) and group chats are ignored", async () => {
  const { service } = await fresh();
  for (const [i, u] of [[10, { update_id: 10 }], [11, { update_id: 11, message: { from: { id: 1 }, chat: { id: 1, type: "private" }, text: "/doesnotexist" } }],
    [12, { update_id: 12, message: { from: { id: 2, first_name: "G" }, chat: { id: -100, type: "supergroup" }, text: "/signals" } }], [13, { update_id: 13, callback_query: { id: "c", from: { id: 3, first_name: "x" }, data: "drop table" } }]]) {
    await service.store.storeUpdate(i, u, clock);
  }
  await processUpdates(service, () => {});
  const st = (await db.query("SELECT update_id, state FROM vie_app.telegram_updates ORDER BY update_id")).rows.map(r => [Number(r.update_id), r.state]);
  assert.deepEqual(st, [[10, "ignored"], [11, "done"], [12, "ignored"], [13, "done"]]);
});

// ---------------------------------------------------------------------------
// Notifications: fan-out dedupe, send-time re-check, mock Bot API limits
// ---------------------------------------------------------------------------
function mockSender(script = []) {
  const sent = [];
  return { sent, async sendMessage(chatId, reply) { sent.push({ chatId, reply, at: clock }); return script.shift() ?? { ok: true, messageId: sent.length }; } };
}

test("[PI14] AC-NOT-01 / AC-NOT-03: fan-out queues once per recipient; repeated runs and replays add nothing; preferences re-checked at send", async () => {
  const ctx = await fresh();
  const { service, store } = ctx;
  const users = [];
  for (const id of [9101, 9102, 9103]) {
    const u = await consented(service, id);
    await store.setChat(String(id), String(id), clock);
    await service.adminGrant({ user: { ...u.user, roles: ["owner"] }, tokenHash: "x", authDateMs: clock }, u.user.userId, { tier: "pro", endsAt: null, reason: "fixture pro" }, "r");
    users.push(u);
  }
  await db.query("DELETE FROM vie_app.bot_messages");
  const first = await service.fanOut();
  assert.equal(first.signalEvents, 2, "two active/qualified signals seen for the first time");
  assert.equal(first.reportEvents, 1);
  assert.equal(first.queued, 9);
  assert.deepEqual(await service.fanOut(), { signalEvents: 0, reportEvents: 0, queued: 0 });
  // A lifecycle change produces exactly one new alert per recipient, even when fan-out runs concurrently
  await publish([{ ...SIGNALS[0], lifecycleState: "stopped", outcome: "loss", exitReason: "stopped", exitAt: new Date(clock).toISOString() }, ...SIGNALS.slice(1)]);
  const concurrent = await Promise.all([service.fanOut(), service.fanOut(), service.fanOut()]);
  assert.equal(concurrent.reduce((n, r) => n + r.queued, 0), 3);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.bot_messages WHERE event = 'signal.stopped'"), 3);
  // Opt-out after enqueue: skipped at send time
  const prefs = await store.preferences(users[0].user.userId);
  await store.savePreferences(users[0].user.userId, { ...prefs, alerts: { ...prefs.alerts, signalLifecycle: false, reports: false } }, clock);
  const sender = mockSender();
  let total = { sent: 0, skipped: 0 };
  for (let i = 0; i < 20; i++) { const r = await deliver(service, sender, new SendPacer(), () => {}); total = { sent: total.sent + r.sent, skipped: total.skipped + r.skipped }; clock += 1100; }
  assert.equal(total.skipped, 4, "user 1's four alerts are skipped at send time");
  assert.equal(total.sent, 8);
  assert.ok(sender.sent.every(m => m.chatId !== "9101"));
  const skipped = (await db.query("SELECT DISTINCT skip_reason FROM vie_app.bot_messages WHERE state = 'skipped'")).rows.map(r => r.skip_reason);
  assert.deepEqual(skipped, ["not_eligible_at_send:opted_out"]);
});

test("[PI15] AC-NOT-04: delivery honours the delivery flag, 429 retry_after, blocked users, dead letters and per-chat pacing", async () => {
  const ctx = await fresh();
  const { service, store } = ctx;
  const u = await consented(service, 9201);
  await store.setChat("9201", "9201", clock);
  const enqueue = (k, event = "bot.reply") => store.enqueue({ dedupeKey: "fx|" + k, userId: u.user.userId, chatId: "9201", event, feature: null, priority: "reply", body: { reply: { text: k, buttons: [] } }, notBeforeMs: clock });
  await enqueue("m1"); await enqueue("m2"); await enqueue("m3");
  // Delivery disabled: skipped, nothing sent
  await store.setFlag("telegram.delivery.enabled", false, "fixture", "test", clock);
  const off = mockSender();
  assert.equal((await deliver(service, off, new SendPacer(), () => {})).skipped, 3);
  assert.equal(off.sent.length, 0);
  await store.setFlag("telegram.delivery.enabled", true, "fixture", "test", clock);
  // Pacing: two due messages for one chat in the same second -> one sent, one deferred by >= 1 s
  await enqueue("p1"); await enqueue("p2");
  const pacer = new SendPacer();
  const s1 = mockSender();
  const r1 = await deliver(service, s1, pacer, () => {});
  assert.deepEqual([r1.sent, r1.deferred], [1, 1]);
  // Either of the two may go first (equal priority and due time); the other is deferred by the per-chat interval.
  const pacedRows = (await db.query("SELECT state, not_before FROM vie_app.bot_messages WHERE dedupe_key IN ('fx|p1', 'fx|p2') ORDER BY state")).rows;
  assert.deepEqual(pacedRows.map(r => r.state), ["pending", "sent"]);
  const deferred = pacedRows[0].not_before.getTime();
  assert.ok(deferred >= clock + 1000);
  clock += 1000;
  assert.equal((await deliver(service, s1, pacer, () => {})).sent, 1);
  // 429 with retry_after: failed, retried no earlier than retry_after
  await enqueue("r1");
  clock += 1000;
  const r429 = mockSender([{ ok: false, permanent: false, retryAfterSeconds: 7, blocked: false, description: "429 Too Many Requests" }]);
  assert.equal((await deliver(service, r429, new SendPacer(), () => {})).failed, 1);
  const row = (await db.query("SELECT state, not_before FROM vie_app.bot_messages WHERE dedupe_key = 'fx|r1'")).rows[0];
  assert.equal(row.state, "failed");
  assert.ok(row.not_before.getTime() >= clock + 7000);
  assert.equal((await deliver(service, r429, new SendPacer(), () => {})).sent, 0, "not due yet");
  clock += 7300;
  assert.equal((await deliver(service, r429, new SendPacer(), () => {})).sent, 1);
  // 403 blocked: dead letter and the identity is marked blocked; later alerts are not even queued
  await enqueue("b1");
  clock += 1000;
  const blocked = mockSender([{ ok: false, permanent: true, retryAfterSeconds: null, blocked: true, description: "403 Forbidden: bot was blocked by the user" }]);
  await deliver(service, blocked, new SendPacer(), () => {});
  assert.equal((await db.query("SELECT state FROM vie_app.bot_messages WHERE dedupe_key = 'fx|b1'")).rows[0].state, "dead");
  assert.equal((await store.loadUser(u.user.userId)).telegram.botBlocked, true);
  assert.equal(await service.notifyUser(u.user.userId, { event: "access.granted", grantId: "gr_x", state: "active", endsAt: null, tier: "pro" }), false);
  const status = await service.adminDelivery({ user: { ...u.user, roles: ["support"] }, tokenHash: "x", authDateMs: clock });
  assert.ok(status.deadLetters24h >= 1);
  assert.equal(status.deliveryEnabled, true);
});

test("[PI16] product reads come from the current publication only and agree across API views (AC-DATA-01/02)", async () => {
  const { service } = await fresh();
  const u = await consented(service, 9301);
  const hist = await service.signals(u.user, { view: "history", limit: "50" });
  assert.deepEqual(hist.items.map(i => i.publicId).sort(), [SIGNALS[2].publicId, SIGNALS[3].publicId].sort());
  for (const i of hist.items) assert.equal(i.label, "SHADOW / SIMULATED — FIXTURE, NOT EVIDENCE");
  const detail = await service.signal(u.user, SIGNALS[2].publicId);
  assert.equal(detail.outcome.netReturnPct, "0.80");
  const reports = await service.reports(u.user, { kind: "daily" });
  assert.equal(reports.items.length, 1);
  const perf = await service.performance(u.user);
  assert.ok(JSON.stringify(perf).includes(reports.items[0].snapshotId) || JSON.stringify(perf).includes("2027-01-30") || perf.periods.length === 1);
  const market = await service.market(u.user);
  assert.equal(market.pricesAvailable, false);
  await assert.rejects(service.signal(u.user, "sg_" + "f".repeat(24)), e => e.status === 404);
});
