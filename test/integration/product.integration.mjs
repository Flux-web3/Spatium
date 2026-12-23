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

import { Database, PublicationRepository, applyMigrations, ensureProductLoginRole, loadMigrationFiles, scramSha256Verifier } from "../../packages/persistence/dist/index.js";
import {
  CONSENT_VERSION, DEFAULT_PREFERENCES, DRIVER_EXPLANATION_FLAG, FakePaymentProvider, FixedWindowLimiter, PostgresProductData, PostgresProductStore, ProductService, SendPacer, loadProductContract, renderVolumeSurgeGroup, signInitDataForTest
} from "../../packages/product/dist/index.js";
import { BotApi, WEBHOOK_ALLOWED_UPDATES, createProductServer, deliver, holdSingleton, processUpdates, runOperator, verifyRuntimeRole, webhookUrl } from "../../apps/product/dist/index.js";

const QUALIFIED_LIQUIDITY = Object.freeze({ status: "assessed", tier: "A", tradeabilityStatus: "qualified", revision: 1 });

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
const CONFIG = Object.freeze({ environment: "test", botToken: TOKEN, botUsername: "spatium_fixture_bot", miniAppUrl: "https://miniapp.example.invalid/", freeActiveDelaySeconds: 0,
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
  const adminA = { user: (await service.authenticate(admin.token)).user, recentSignIn: true };
  await service.adminSetStatus(adminA, victim.user.userId, "suspended", "fixture suspension", "req_fixture");
  for (const t of [victim.token, v2.token]) await assert.rejects(service.authenticate(t), e => e.code === "unauthorized");
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.sessions WHERE user_id = $1 AND revoked_at IS NULL", [victim.user.userId]), 0);
  await assert.rejects(service.createSession(initData(5003)), e => e.code === "user_suspended");
  const audit = (await db.query("SELECT action, detail FROM vie_app.audit_log WHERE entity_id = $1 AND action = 'user.suspended'", [victim.user.userId])).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].detail.sessionsRevoked, 2);
});

test("[PI03] AC-ACC-05: admin mutations need admin/owner and a recent admin-website sign-in; support may only read", async () => {
  const { service, store } = await fresh();
  const target = await signIn(service, 6001);
  const support = await signIn(service, 6002);
  await store.setRole(support.user.userId, "support", true, "fixture", clock);
  const supportA = { user: (await service.authenticate(support.token)).user, recentSignIn: true };
  await assert.rejects(service.adminGrant(supportA, target.user.userId, { tier: "pro", endsAt: null, reason: "nope" }, "r"), e => e.code === "forbidden_role");
  assert.ok((await service.adminUser(supportA, target.user.userId, "r")).userId === target.user.userId);
  const admin = await signIn(service, 6003);
  await store.setRole(admin.user.userId, "admin", true, "fixture", clock);
  const adminUser = (await service.authenticate(admin.token)).user;
  // The admin website passes recentSignIn = false once its 30-minute sign-in window has passed.
  await assert.rejects(service.adminGrant({ user: adminUser, recentSignIn: false }, target.user.userId, { tier: "pro", endsAt: null, reason: "late" }, "r"), e => e.code === "step_up_required");
  const fresh2 = { user: adminUser, recentSignIn: true };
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
const SAMPLE = { publicId: "sg_" + "1".padStart(24, "0"), kind: "daily", label: "2027-01-30", watchlistId: "wl_" + "0".repeat(24), userId: "usr_" + "0".repeat(24), grantId: "gr_" + "0".repeat(24),
  eventId: "00000000-0000-4000-8000-000000000000", surgeEventId: "00000000-0000-4000-8000-000000000000", symbol: "BTCUSDT" };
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

test("[PI10] AC-API-03 / AC-ACC-02 / AC-ACC-05: no cross-user writes; free users receive the full product feature set but cannot access admin endpoints", async () => {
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
    const defaultsA = (await call(base, "GET", "/api/app/v1/preferences", { token: a.token })).json;
    const personalAlerts = { ...defaultsA.alerts, maxVolumeAlertsPerHour: 7,
      volumeTargets: defaultsA.alerts.volumeTargets.map(t => t.windowMinutes === 60 ? { ...t, minMultiple: 4.5, cooldownMinutes: 15 } : t) };
    assert.equal((await call(base, "PUT", "/api/app/v1/preferences", { token: a.token, body: { alerts: personalAlerts, display: defaultsA.display } })).status, 200);
    const savedA = (await call(base, "GET", "/api/app/v1/preferences", { token: a.token })).json;
    const untouchedB = (await call(base, "GET", "/api/app/v1/preferences", { token: b.token })).json;
    assert.equal(savedA.alerts.maxVolumeAlertsPerHour, 7);
    assert.equal(savedA.alerts.volumeTargets.find(t => t.windowMinutes === 60).minMultiple, 4.5);
    assert.equal(untouchedB.alerts.maxVolumeAlertsPerHour, 20, "another user keeps independent defaults");
    assert.equal(untouchedB.alerts.volumeTargets.find(t => t.windowMinutes === 60).minMultiple, 3);
    // Free and Pro receive the same product capabilities: analytics breakdowns work and active signals are immediate.
    assert.equal((await call(base, "GET", "/api/app/v1/performance/breakdown?by=venue", { token: a.token })).status, 200);
    const active = await call(base, "GET", "/api/app/v1/signals?view=active", { token: a.token });
    assert.equal(active.status, 200);
    assert.deepEqual(active.json.items.map(i => [i.publicId, i.delayed]), [[SIGNALS[0].publicId, false], [SIGNALS[1].publicId, false]]);
    assert.equal(active.json.realTime, true);
    // Stage 12: the admin API left the Mini App; nothing under /api/app/v1/admin answers any more.
    assert.equal(contract.endpoints.filter(x => x.path.includes("/admin/")).length, 0);
    for (const [m, p] of [["GET", "/api/app/v1/admin/users"], ["POST", "/api/app/v1/admin/grants"]]) {
      assert.equal((await call(base, m, p, { token: a.token, body: m === "POST" ? {} : undefined })).status, 404, p);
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
    await service.adminGrant({ user: { ...u.user, roles: ["owner"] }, recentSignIn: true }, u.user.userId, { tier: "pro", endsAt: null, reason: "fixture pro" }, "r");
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
  const status = await service.adminDelivery({ user: { ...u.user, roles: ["support"] }, recentSignIn: true });
  assert.ok(status.deadLetters24h >= 1);
  assert.equal(status.deliveryEnabled, true);
});

test("[PI15c] Telegram commands can configure volume rules and manage personal watchlists", async () => {
  const { service } = await fresh();
  const u = await consented(service, 9451);
  const command = (update_id, text) => service.handleUpdate({ update_id, message: {
    message_id: update_id, from: { id: 9451, first_name: "Fixture", is_bot: false },
    chat: { id: 9451, type: "private" }, text
  } });
  assert.equal((await command(1, "/volume 60 4.5 15 25000")).outcome, "volume_target_saved");
  let prefs = await service.store.preferences(u.user.userId);
  assert.deepEqual(prefs.alerts.volumeTargets.find(t => t.windowMinutes === 60),
    { windowMinutes: 60, enabled: true, minMultiple: 4.5, minTurnoverUsdt: 25000, minBaselineSamples: 3, scope: "all", cooldownMinutes: 15 });
  assert.equal((await command(2, "/volume limit 8")).outcome, "volume_limit_saved");
  prefs = await service.store.preferences(u.user.userId);
  assert.equal(prefs.alerts.maxVolumeAlertsPerHour, 8);
  assert.equal((await command(3, "/volume scope 60 watchlists")).outcome, "volume_scope_saved");
  prefs = await service.store.preferences(u.user.userId);
  assert.equal(prefs.alerts.volumeTargets.find(t => t.windowMinutes === 60).scope, "watchlists");
  assert.equal((await command(4, "/volume")).outcome, "volume_settings");
  assert.equal((await command(5, "/watchlist create Telegram Majors")).outcome, "watchlist_updated");
  let lists = (await service.watchlists(u.user)).items;
  assert.equal(lists[0].name, "Telegram Majors");
  assert.equal((await command(6, "/watchlist rename Telegram Majors|Core Majors")).outcome, "watchlist_updated");
  lists = (await service.watchlists(u.user)).items;
  assert.equal(lists[0].name, "Core Majors");
  assert.equal((await command(7, "/watchlist delete Core Majors")).outcome, "watchlist_updated");
  assert.equal((await service.watchlists(u.user)).items.length, 0);
  assert.equal((await command(8, "/stop")).outcome, "stopped");
  prefs = await service.store.preferences(u.user.userId);
  assert.equal(prefs.alerts.signalLifecycle, false);
  assert.equal(prefs.alerts.reports, false);
  assert.equal(prefs.alerts.volumeSurges, false, "/stop must disable every alert category");
});

test("[PI15b] per-user volume rules, cooldowns, hourly caps and digests remain isolated", async () => {
  const { service, store } = await fresh();
  const a = await consented(service, 9401);
  const b = await consented(service, 9402);
  const capped = await consented(service, 9403);
  for (const id of ["9401","9402","9403"]) await store.setChat(id,id,clock);
  const surge = (alertId, symbol = "BTCUSDT", windowMinutes = 60, multiple = 5.2) => ({
    event: "market.volume_surge", alertId: String(alertId),
    alert: { venue: "binance", productType: "spot", symbol, audience: "public", severity: "high",
      payload: { windowMinutes, multiple, turnover: 48_000_000, baseline: 9_000_000, baselineSamples: windowMinutes === 5 ? 12 : windowMinutes === 240 ? 14 : windowMinutes === 1440 ? 90 : 3, windowStart: new Date(clock-60_000).toISOString(),
        windowEnd: new Date(clock).toISOString(), detectedAt: new Date(clock).toISOString(), baselineMode: "same_slot_daily",
        baselineLookbackDays: 3, sourceTimeframe: "5m", priceOpen: 100, priceClose: 101, priceChangePct: 1, liquidity: QUALIFIED_LIQUIDITY } }
  });
  const prefsA = await store.preferences(a.user.userId);
  await store.savePreferences(a.user.userId, { ...prefsA, alerts: { ...prefsA.alerts,
    volumeTargets: prefsA.alerts.volumeTargets.map(t => t.windowMinutes === 60 ? { ...t, minMultiple: 6 } : t) } }, clock);
  assert.equal(await service.notifyUser(a.user.userId, surge(1)), false, "user A's 6x threshold suppresses 5.2x");
  assert.equal(await service.notifyUser(b.user.userId, surge(1)), true, "user B's default threshold remains independent");
  const queuedAlert = { event: "market.volume_surge", feature: "alerts.volume_surge", body: {
    instrument: { venue: "binance", productType: "spot", symbol: "BTCUSDT" },
    marketAlert: { alertId: "1", audience: "public", severity: "high", payload: { windowMinutes: 60, multiple: 5.2, turnover: 48_000_000, baselineSamples: 3, eventId: "fixture-event-1", liquidity: QUALIFIED_LIQUIDITY } }
  } };
  assert.deepEqual(await service.stillEligible({ ...queuedAlert, userId: b.user.userId }), { ok: true, reason: null }, "send-time recheck retains scanner facts for an eligible recipient");
  assert.deepEqual(await service.stillEligible({ ...queuedAlert, userId: a.user.userId }), { ok: false, reason: "below_user_threshold" }, "send-time recheck applies the recipient's current threshold");
  const lower = await store.preferences(a.user.userId);
  await store.savePreferences(a.user.userId, { ...lower, alerts: { ...lower.alerts,
    volumeTargets: lower.alerts.volumeTargets.map(t => t.windowMinutes === 60 ? { ...t, minMultiple: 3 } : t) } }, clock);
  assert.equal(await service.notifyUser(a.user.userId, surge(2)), true, "user A can change their own threshold");
  assert.equal(await service.notifyUser(a.user.userId, surge(3)), false, "same instrument/window is suppressed by user cooldown");

  const p = await store.preferences(capped.user.userId);
  await store.savePreferences(capped.user.userId, { ...p, alerts: { ...p.alerts, maxVolumeAlertsPerHour: 1 } }, clock);
  assert.equal(await service.notifyUser(capped.user.userId, surge(4, "BTCUSDT", 30)), true);
  assert.equal(await service.notifyUser(capped.user.userId, surge(5, "ETHUSDT", 30)), false, "hourly cap suppresses excess alerts");
  assert.equal(await service.notifyUser(capped.user.userId, surge(6, "SOLUSDT", 30)), false, "only one cap notice is created per hour");
  const budget = (await db.query("SELECT sent_count,suppressed_count FROM vie_app.user_volume_alert_budget WHERE user_id=$1", [capped.user.userId])).rows[0];
  assert.deepEqual([budget.sent_count,budget.suppressed_count],[1,2]);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.bot_messages WHERE user_id=$1 AND dedupe_key LIKE 'volume-cap|%'",[capped.user.userId]),1);
  clock += 3_600_000;
  await service.fanOutMarketAlerts();
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.bot_messages WHERE user_id=$1 AND dedupe_key LIKE 'volume-digest|%'",[capped.user.userId]),1);

  // The same 1h DOGEUSDT surge appears on three exchanges. One user must receive one message
  // containing all eligible venue observations, without combining their turnover/baseline values.
  const windowStart = new Date(clock - 3_600_000).toISOString();
  const windowEnd = new Date(clock).toISOString();
  const venueEvents = [
    { venue: "binance", multiple: 5.2, turnover: 48_000_000, baseline: 9_000_000, severity: "high" },
    { venue: "bybit", multiple: 4.8, turnover: 31_200_000, baseline: 6_500_000, severity: "alert" },
    { venue: "okx", multiple: 16, turnover: 18_400_000, baseline: 1_150_000, severity: "critical" }
  ];
  for (const v of venueEvents) {
    const payload = { windowMinutes: 60, multiple: v.multiple, turnover: v.turnover, baseline: v.baseline, baselineSamples: 14,
      windowStart, windowEnd, detectedAt: windowEnd, baselineMode: "same_slot_daily", baselineLookbackDays: 14,
      sourceTimeframe: "5m", priceOpen: 100, priceClose: 101, priceChangePct: 1,
      quoteVolume24h: 987654321, tickerRank: 7, internalTickerSnapshot: { rawRank: 7 }, liquidity: QUALIFIED_LIQUIDITY, eventId: "fixture-" + v.venue };
    await db.query(
      `INSERT INTO vie_app.market_alerts(kind,source_ref,venue,product_type,symbol,audience,severity,payload,created_at)
       VALUES ('volume_surge',$1,$2,'spot','DOGEUSDT','public',$4,$3::jsonb,$5)`,
      ["cross_exchange_" + v.venue + "_grouped_fixture",v.venue,JSON.stringify(payload),v.severity,new Date(clock-60_000)]
    );
  }
  const prefsBeforeGroup = await store.preferences(a.user.userId);
  await store.savePreferences(a.user.userId, { ...prefsBeforeGroup, alerts: { ...prefsBeforeGroup.alerts,
    volumeTargets: prefsBeforeGroup.alerts.volumeTargets.map(t => t.windowMinutes === 60 ? { ...t, minMultiple: 5.5 } : t) } }, clock);
  const groupedFanout = await service.fanOutMarketAlerts();
  assert.equal(groupedFanout.alerts, 3, "all venue scanner rows are claimed together");
  assert.equal(groupedFanout.queued, 3, "eligible users each receive one grouped message");
  const groupedRows = (await db.query(
    "SELECT message_id::text,event,feature,body FROM vie_app.bot_messages WHERE user_id=$1 AND dedupe_key LIKE 'volume-group|u:%DOGEUSDT%'",
    [b.user.userId]
  )).rows;
  assert.equal(groupedRows.length, 1, "three venue events enqueue one user-facing message");
  assert.equal(groupedRows[0].body.marketAlerts.length, 3);

  const stricterRows = (await db.query(
    "SELECT body FROM vie_app.bot_messages WHERE user_id=$1 AND dedupe_key LIKE 'volume-group|u:%DOGEUSDT%'",
    [a.user.userId]
  )).rows;
  assert.equal(stricterRows.length, 1);
  assert.equal(stricterRows[0].body.marketAlerts.length, 1,
    "the 5.5x user threshold filters venue observations independently");
  assert.equal(stricterRows[0].body.marketAlerts[0].venue, "okx",
    "only the 16x critical venue observation clears the stricter threshold");
  assert.equal(stricterRows[0].body.marketAlert.severity, "critical");
  const cappedRows = (await db.query(
    "SELECT body FROM vie_app.bot_messages WHERE user_id=$1 AND dedupe_key LIKE 'volume-group|u:%DOGEUSDT%'",
    [capped.user.userId]
  )).rows;
  assert.equal(cappedRows.length, 1, "the hourly cap counts one grouped notification");
  assert.equal(cappedRows[0].body.marketAlerts.length, 3);
  for (const venueAlert of groupedRows[0].body.marketAlerts) {
    assert.equal("quoteVolume24h" in venueAlert.payload, false, "ticker-derived 24h turnover is not persisted in delivery body");
    assert.equal("tickerRank" in venueAlert.payload, false, "internal ticker rank is not persisted in delivery body");
    assert.equal("internalTickerSnapshot" in venueAlert.payload, false, "raw internal ticker metadata is not persisted in delivery body");
  }
  assert.match(groupedRows[0].body.reply.text,/Detected on 3 exchanges/u);
  assert.match(groupedRows[0].body.reply.text,/Binance/u);
  assert.match(groupedRows[0].body.reply.text,/Bybit/u);
  assert.match(groupedRows[0].body.reply.text,/okx/u);
  assert.match(groupedRows[0].body.reply.text,/not pooled/u);
  assert.equal(groupedRows[0].body.marketAlert.severity,"critical","a critical constituent upgrades the grouped notification");
  assert.match(groupedRows[0].body.reply.text,/Synchronized CRITICAL volume alert/u);
  assert.match(groupedRows[0].body.reply.text,/okx · CRITICAL · 16.0×/u);
  assert.deepEqual(await service.stillEligible({
    userId: b.user.userId, event: groupedRows[0].event, feature: groupedRows[0].feature, body: groupedRows[0].body
  }),{ok:true,reason:null},"send-time checks every constituent venue independently");
  const groupedRecipientCounts = (await db.query(
    "SELECT venue,recipients FROM vie_app.market_alerts WHERE source_ref LIKE 'cross_exchange_%_grouped_fixture' ORDER BY venue"
  )).rows;
  assert.deepEqual(groupedRecipientCounts.map(r => [r.venue, r.recipients]), [
    ["binance",2], ["bybit",2], ["okx",3]
  ], "source-row recipient counts reflect per-user per-venue eligibility");
  assert.equal(await count(
    "SELECT count(*)::text AS n FROM vie_app.market_alerts WHERE source_ref LIKE 'cross_exchange_%_grouped_fixture' AND fanned_out_at IS NOT NULL",
    []
  ),3,"every source venue row is marked as fanned out after the single grouped notification");

  // Critical cross-exchange groups bypass quiet-hour deferral and enter the critical delivery lane.
  const criticalStart = new Date(clock - 3_600_000).toISOString();
  const criticalEnd = new Date(clock).toISOString();
  for (const v of [
    { venue: "binance", severity: "high", multiple: 5.2 },
    { venue: "bybit", severity: "critical", multiple: 16.4 }
  ]) {
    const payload = { windowMinutes: 60, multiple: v.multiple, turnover: 16_400_000, baseline: 1_000_000,
      baselineSamples: 14, windowStart: criticalStart, windowEnd: criticalEnd, detectedAt: criticalEnd,
      baselineMode: "same_slot_daily", baselineLookbackDays: 14, sourceTimeframe: "5m",
      priceOpen: 100, priceClose: 104, priceChangePct: 4, liquidity: QUALIFIED_LIQUIDITY, eventId: "critical-" + v.venue };
    await db.query(
      `INSERT INTO vie_app.market_alerts(kind,source_ref,venue,product_type,symbol,audience,severity,payload,created_at)
       VALUES ('volume_surge',$1,$2,'spot','AVAXUSDT','public',$3,$4::jsonb,$5)`,
      ["critical_group_" + v.venue + "_fixture",v.venue,v.severity,JSON.stringify(payload),new Date(clock-60_000)]
    );
  }
  await service.fanOutMarketAlerts();
  const criticalRows = (await db.query(
    "SELECT priority,not_before,body FROM vie_app.bot_messages WHERE user_id=$1 AND dedupe_key LIKE 'volume-group|u:%AVAXUSDT%'",
    [b.user.userId]
  )).rows;
  assert.equal(criticalRows.length,1,"critical cross-exchange event still produces one grouped notification");
  assert.equal(criticalRows[0].priority,"critical","critical venue severity raises grouped message to the critical queue");
  assert.equal(criticalRows[0].body.marketAlert.severity,"critical","group envelope preserves the highest constituent severity");
  assert.match(criticalRows[0].body.reply.text,/Synchronized CRITICAL volume alert/u);
  assert.equal(new Date(criticalRows[0].not_before).getTime(),clock,"critical group is not delayed by quiet-hour scheduling");

  // A late-arriving venue row must extend the grace period; do not send an early partial alert.
  const staggerStart = new Date(clock - 3_600_000).toISOString();
  const staggerEnd = new Date(clock).toISOString();
  const staggerPayload = (multiple, turnover, baseline) => ({ windowMinutes: 60, multiple, turnover, baseline, baselineSamples: 3,
    windowStart: staggerStart, windowEnd: staggerEnd, detectedAt: staggerEnd, baselineMode: "same_slot_daily",
    baselineLookbackDays: 3, sourceTimeframe: "5m", priceOpen: 100, priceClose: 102, priceChangePct: 2, liquidity: QUALIFIED_LIQUIDITY, eventId: "staggered-" + multiple });
  await db.query(
    `INSERT INTO vie_app.market_alerts(kind,source_ref,venue,product_type,symbol,audience,severity,payload,created_at)
     VALUES ('volume_surge','staggered_binance_fixture','binance','spot','ADAUSDT','public','high',$1::jsonb,$2)`,
    [JSON.stringify(staggerPayload(4.1,12_000_000,2_900_000)),new Date(clock-60_000)]
  );
  await db.query(
    `INSERT INTO vie_app.market_alerts(kind,source_ref,venue,product_type,symbol,audience,severity,payload,created_at)
     VALUES ('volume_surge','staggered_bybit_fixture','bybit','spot','ADA-USDT','public','high',$1::jsonb,$2)`,
    [JSON.stringify(staggerPayload(5.0,9_000_000,1_800_000)),new Date(clock-10_000)]
  );
  const waiting = await service.fanOutMarketAlerts();
  assert.equal(waiting.alerts,0,"the group waits while a matching venue row is inside the aggregation grace period");
  clock += 30_000;
  const released = await service.fanOutMarketAlerts();
  assert.equal(released.alerts,2,"both venue rows are released after the newest row clears grace");
  const lateGroupRows = (await db.query(
    "SELECT body FROM vie_app.bot_messages WHERE user_id=$1 AND dedupe_key LIKE 'volume-group|u:%ADAUSDT%'",
    [b.user.userId]
  )).rows;
  assert.equal(lateGroupRows.length,1,"late venue arrival still produces one logical alert");
  assert.equal(lateGroupRows[0].body.marketAlerts.length,2);
});

test("[PI15e] restricted volume surges are suppressed and stale queued revisions are replaced by liquidity corrections", async () => {
  // fresh() does not return db; destructuring it shadowed the module-level pool with undefined.
  const { service, store } = await fresh();
  const u = await consented(service, 9499);
  await store.setChat("9499", "9499", clock);
  const windowStart = new Date(clock - 60 * 60_000).toISOString();
  const windowEnd = new Date(clock).toISOString();
  const basePayload = {
    eventId: "evt_liquidity_gate_9499", windowMinutes: 60, multiple: 8, turnover: 12_000_000,
    baseline: 1_500_000, baselineSamples: 14, windowStart, windowEnd,
    detectedAt: new Date(clock - 60_000).toISOString(), baselineMode: "same_slot_daily",
    baselineLookbackDays: 14, sourceTimeframe: "5m", priceOpen: 100, priceClose: 104, priceChangePct: 4
  };
  const initial = {
    ...basePayload,
    liquidity: { status: "assessed", tier: "C", tradeabilityStatus: "restricted", revision: 1 }
  };
  const inserted = await db.query(
    `INSERT INTO vie_app.market_alerts(kind,source_ref,venue,product_type,symbol,audience,severity,payload,created_at)
     VALUES ('volume_surge','liquidity_gate_9499','binance','spot','GATEUSDT','public','high',$1::jsonb,$2)
     RETURNING alert_id::text`,
    [JSON.stringify(initial), new Date(clock - 60_000)]
  );
  const alertId = inserted.rows[0].alert_id;
  const blocked = await service.fanOutMarketAlerts();
  assert.equal(blocked.alerts, 1);
  assert.equal(blocked.queued, 0, "an initially restricted market is not sent to Telegram");
  assert.equal((await db.query("SELECT recipients FROM vie_app.market_alerts WHERE alert_id=$1", [alertId])).rows[0].recipients, 0);

  const restrictedWithoutPriorDelivery = { ...basePayload,
    liquidity: { status: "assessed", tier: "B", tradeabilityStatus: "restricted", revision: 2 } };
  await db.query(
    "UPDATE vie_app.market_alerts SET payload=$2::jsonb,fanned_out_at=NULL,recipients=NULL,created_at=$3 WHERE alert_id=$1",
    [alertId, JSON.stringify(restrictedWithoutPriorDelivery), new Date(clock - 60_000)]
  );
  const stillBlocked = await service.fanOutMarketAlerts();
  assert.equal(stillBlocked.queued, 0, "a restricted reassessment is not sent when no qualified alert reached the user");

  const qualified = { ...basePayload, liquidity: { status: "assessed", tier: "A", tradeabilityStatus: "qualified", revision: 3 } };
  await db.query(
    "UPDATE vie_app.market_alerts SET payload=$2::jsonb,fanned_out_at=NULL,recipients=NULL,created_at=$3 WHERE alert_id=$1",
    [alertId, JSON.stringify(qualified), new Date(clock - 60_000)]
  );
  const firstDelivery = await service.fanOutMarketAlerts();
  assert.equal(firstDelivery.queued, 1, "a qualified revision becomes deliverable");
  const messages = () => db.query(
    "SELECT body,event,feature FROM vie_app.bot_messages WHERE user_id=$1 AND event='market.volume_surge' ORDER BY message_id",
    [u.user.userId]
  );
  const firstMessage = (await messages()).rows.at(-1);
  assert.equal(firstMessage.body.marketAlerts[0].payload.liquidity.revision, 3);
  assert.deepEqual(await service.stillEligible({
    userId: u.user.userId, event: firstMessage.event, feature: firstMessage.feature, body: firstMessage.body
  }), { ok: true, reason: null });
  await db.query("UPDATE vie_app.bot_messages SET state='sent',sent_at=$2,telegram_message_id=999 WHERE user_id=$1 AND event='market.volume_surge'",
    [u.user.userId, new Date(clock)]);

  const restrictedUpdate = { ...basePayload, liquidity: { status: "assessed", tier: "C", tradeabilityStatus: "restricted", revision: 4 } };
  await db.query(
    "UPDATE vie_app.market_alerts SET payload=$2::jsonb,fanned_out_at=NULL,recipients=NULL,created_at=$3 WHERE alert_id=$1",
    [alertId, JSON.stringify(restrictedUpdate), new Date(clock - 60_000)]
  );
  assert.deepEqual(await service.stillEligible({
    userId: u.user.userId, event: firstMessage.event, feature: firstMessage.feature, body: firstMessage.body
  }), { ok: false, reason: "market_alert_superseded" },
  "a queued qualified snapshot cannot be sent after the source has become restricted");

  const correction = await service.fanOutMarketAlerts();
  assert.equal(correction.queued, 1, "the material restricted reassessment is delivered as a correction");
  const updatedMessage = (await messages()).rows.at(-1);
  assert.equal(updatedMessage.body.marketAlerts[0].payload.liquidity.revision, 4);
  assert.equal(updatedMessage.body.marketAlerts[0].payload.liquidity.tradeabilityStatus, "restricted");
  assert.deepEqual(await service.stillEligible({
    userId: u.user.userId, event: updatedMessage.event, feature: updatedMessage.feature, body: updatedMessage.body
  }), { ok: true, reason: null });
});

test("[PI15d] same-pair volume surges form a user-scoped four-hour thread across intervals and exchanges", async () => {
  const { service, store } = await fresh();
  const u = await consented(service, 9411);
  await store.setChat("9411", "9411", clock);

  const addAndFanOut = async (windowMinutes, venues, baseMultiple) => {
    const windowEnd = new Date(clock).toISOString();
    const windowStart = new Date(clock - windowMinutes * 60_000).toISOString();
    for (let i = 0; i < venues.length; i++) {
      const venue = venues[i];
      const multiple = baseMultiple - i * 0.5;
      const payload = {
        windowMinutes, multiple, turnover: 30_000_000 + i * 1_000_000, baseline: 3_000_000,
        baselineSamples: windowMinutes === 30 ? 7 : windowMinutes === 60 ? 14 : windowMinutes === 240 ? 30 : 90,
        windowStart, windowEnd, detectedAt: new Date(clock - 60_000).toISOString(),
        baselineMode: "same_slot_daily", baselineLookbackDays: windowMinutes === 30 ? 7 : windowMinutes === 60 ? 14 : 30,
        sourceTimeframe: windowMinutes === 1440 ? "1d" : "5m", priceOpen: 100, priceClose: 103, priceChangePct: 3, liquidity: QUALIFIED_LIQUIDITY, eventId: "thread-" + windowMinutes + "-" + venue + "-" + clock
      };
      await db.query(
        `INSERT INTO vie_app.market_alerts(kind,source_ref,venue,product_type,symbol,audience,severity,payload,created_at)
         VALUES ('volume_surge',$1,$2,'spot','LINKUSDT','public',$3,$4::jsonb,$5)`,
        [`thread_${windowMinutes}_${venue}_${clock}_fixture`,venue,multiple > 15 ? "critical" : multiple > 5 ? "high" : "alert",
          JSON.stringify(payload),new Date(clock - 60_000)]
      );
    }
    const result = await service.fanOutMarketAlerts();
    assert.equal(result.queued, 1, "the user receives one logical message for the current same-window exchange group");
    const rows = (await db.query(
      "SELECT body FROM vie_app.bot_messages WHERE user_id=$1 AND event='market.volume_surge' AND body #>> '{instrument,symbol}'='LINKUSDT' ORDER BY message_id",
      [u.user.userId]
    )).rows;
    return rows.at(-1).body;
  };

  const first = await addAndFanOut(30, ["binance", "bybit"], 10);
  assert.equal(first.marketAlerts.length, 2, "the first interval is grouped across exchanges");
  assert.doesNotMatch(first.reply.text, /Earlier activity/u, "no history is added to the first alert");

  clock += 2 * 60 * 60_000;
  const second = await addAndFanOut(60, ["binance", "bybit"], 6.5);
  assert.match(second.reply.text, /Earlier activity for LINKUSDT \(last 4 hours\):/u);
  assert.match(second.reply.text, /30m: Binance 10\.0×, Bybit 9\.5× \(2 hours ago\)/u);
  assert.equal(second.marketAlerts.length, 2, "the new interval still preserves each current venue observation");

  clock += 60 * 60_000;
  const third = await addAndFanOut(240, ["binance", "bybit"], 5.8);
  assert.match(third.reply.text, /1h: Binance 6\.5×, Bybit 6\.0× \(1 hour ago\)/u);
  assert.match(third.reply.text, /30m: Binance 10\.0×, Bybit 9\.5× \(3 hours ago\)/u);
  assert.equal(third.marketAlerts.length, 2, "the current 4h alert is still grouped across exchanges");

  clock += 5 * 60 * 60_000;
  const isolated = await addAndFanOut(30, ["binance"], 8);
  assert.doesNotMatch(isolated.reply.text, /Earlier activity/u, "same-pair alerts outside the intraday context window stay standalone");
});

test("[PI15f] B27: the driver-explanation flag is owner-controlled; off leaves live surge alerts byte-identical and makes no lookup", async () => {
  const { service, store } = await fresh();
  const a = await consented(service, 9511);
  const b = await consented(service, 9512);
  await store.setChat("9511", "9511", clock);
  await store.setChat("9512", "9512", clock);
  const windowEnd = new Date(clock).toISOString();
  const alert = venue => ({ venue, productType: "spot", symbol: "AAVEUSDT", audience: "public", severity: "high", payload: {
    windowMinutes: 60, multiple: 7.5, turnover: 22_000_000, baseline: 2_900_000, baselineSamples: 14, windowStart: new Date(clock - 3_600_000).toISOString(), windowEnd,
    detectedAt: new Date(clock - 60_000).toISOString(), baselineMode: "same_slot_daily", baselineLookbackDays: 14, sourceTimeframe: "5m",
    priceOpen: 100, priceClose: 104, priceChangePct: 4, liquidity: QUALIFIED_LIQUIDITY, eventId: "00000000-0000-4000-8000-00000000b027" } });
  const entries = [{ alertId: "b27-binance", alert: alert("binance") }, { alertId: "b27-bybit", alert: alert("bybit") }];
  const lookups = [];
  const original = service.data.surgeExplanation.bind(service.data);
  service.data.surgeExplanation = async id => { lookups.push(id); return original(id); };
  const lastText = async userId => (await db.query(
    "SELECT body FROM vie_app.bot_messages WHERE user_id=$1 AND event='market.volume_surge' ORDER BY message_id DESC LIMIT 1", [userId])).rows[0].body.reply.text;

  // Flag absent (contract default false): no lookup, no section, and exactly the pre-B27 renderer output.
  assert.equal((await service.flags()).has(DRIVER_EXPLANATION_FLAG), false, "the flag defaults to off");
  assert.deepEqual(await service.notifyVolumeAlertGroup(a.user.userId, entries), ["b27-binance", "b27-bybit"]);
  const off = await lastText(a.user.userId);
  assert.equal(lookups.length, 0, "flag off: the delivery path makes no fundamentals lookup");
  assert.doesNotMatch(off, /fundamental driver|fundamental events|Fundamental context/iu);
  assert.equal(off, renderVolumeSurgeGroup(entries, CONFIG.miniAppUrl, [], 240).text, "flag off: text equals the unchanged renderer output");

  // Owner turns it on: the same alert for another user carries the section, the disclaimer stays last.
  await store.setFlag(DRIVER_EXPLANATION_FLAG, true, "owner fixture: explain alerts without a driver", "test", clock);
  assert.deepEqual(await service.notifyVolumeAlertGroup(b.user.userId, entries), ["b27-binance", "b27-bybit"]);
  const on = await lastText(b.user.userId);
  assert.deepEqual(lookups, ["00000000-0000-4000-8000-00000000b027"], "one lookup for the group");
  assert.match(on, /Not checked against fundamental events yet, so no fundamental driver is established\./u,
    "no investigation exists for this surge: it reads as not checked, never as 'no news'");
  assert.equal(on.split("\n").at(-1), "Market-data alert only: not a trading signal and not financial advice.");
  assert.doesNotMatch(on, /caused by|because of|bullish|bearish|due to/iu, "no causal or directional wording");
  const onLines = on.split("\n");
  const at = onLines.findIndex(line => line.startsWith("Not checked against fundamental events"));
  assert.deepEqual(onLines.slice(at, at + 3).slice(1), ["This alert reports unusual trading volume only; it does not say why the market moved.", ""]);
  onLines.splice(at, 3);
  assert.deepEqual(onLines, off.split("\n"), "flag on changes nothing but the added section");

  // A lookup failure is reported as not checked; delivery still succeeds.
  service.data.surgeExplanation = async () => { throw new Error("fixture outage"); };
  assert.deepEqual(await service.alertDriverLines("00000000-0000-4000-8000-00000000b027", false),
    ["Not checked against fundamental events yet, so no fundamental driver is established.",
      "This alert reports unusual trading volume only; it does not say why the market moved."]);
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

// ---------------------------------------------------------------------------
// Telegram test integration: /myid, owner bootstrap, role administration, webhook safeguards
// ---------------------------------------------------------------------------
const runtimeConfig = (environment = "telegram_test", over = {}) => ({
  product: { ...CONFIG, environment, ...over }, databaseUrl: url, sslMode: "disable", host: "127.0.0.1", port: 0, webhookSecret: WEBHOOK_SECRET, staticDir: null,
  loops: { updates: false, delivery: false, fanOut: false, sweep: false }, trustProxy: false
});
/** A recording fake of the Bot API: never contacts Telegram. */
function fakeTelegram({ setWebhookError = null } = {}) {
  const calls = [];
  const state = { url: "", allowed_updates: undefined, pending_update_count: 3 };
  const reply = result => ({ status: 200, json: async () => ({ ok: true, result }) });
  const fetchImpl = async (u, init) => {
    const method = u.slice(u.lastIndexOf("/") + 1);
    const params = JSON.parse(init.body);
    calls.push({ method, test: u.includes("/test/" + method), params });
    if (method === "getMe") return reply({ id: 123456789, is_bot: true, first_name: "SPATIUM test", username: "spatium_fixture_bot", can_join_groups: false, has_main_web_app: true });
    if (method === "getWebhookInfo") return reply({ url: state.url, has_custom_certificate: false, pending_update_count: state.pending_update_count, max_connections: 10, ...(state.allowed_updates ? { allowed_updates: state.allowed_updates } : {}) });
    if (method === "setWebhook") {
      if (setWebhookError !== null) return { status: 400, json: async () => ({ ok: false, error_code: 400, description: setWebhookError }) };
      state.url = params.url; state.allowed_updates = params.allowed_updates; if (params.drop_pending_updates) state.pending_update_count = 0;
      return reply(true);
    }
    if (method === "deleteWebhook") { state.url = ""; if (params.drop_pending_updates) state.pending_update_count = 0; return reply(true); }
    return { status: 404, json: async () => ({ ok: false, description: "Not Found" }) };
  };
  return { calls, state, fetchImpl };
}
async function operatorRun(service, argv, { env = { SPATIUM_OPERATOR: "ops.fixture" }, config = runtimeConfig(), api = null } = {}) {
  const out = [], err = [];
  const code = await runOperator(argv, { env, config, service, api, out: t => out.push(t), err: t => err.push(t), now });
  const text = out.join("");
  return { code, text, json: text === "" ? null : JSON.parse(text), err: err.join("") };
}
const auditCount = (action, extra = "") => count("SELECT count(*)::text AS n FROM vie_app.audit_log WHERE action = $1" + extra, [action]);
const privateMsg = (updateId, tgId, text, chat = { id: tgId, type: "private" }) => ({ update_id: updateId, message: { message_id: updateId, from: { id: tgId, first_name: "Private", last_name: "Person", username: "private_person_" + tgId, is_bot: false }, chat, text } });

test("[PI17] /myid: private chats only, replies with the caller's numeric id and nothing else, works before the product is enabled, creates no account", async () => {
  const { service } = await fresh({ flags: [] });
  const r = await service.handleUpdate(privateMsg(501, 8101, "/myid"));
  assert.equal(r.outcome, "myid");
  const rows = (await db.query("SELECT chat_id::text AS chat, user_id, body FROM vie_app.bot_messages")).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].chat, "8101", "the reply goes only to the caller's own private chat");
  assert.equal(rows[0].user_id, null);
  const text = rows[0].body.reply.text;
  assert.equal(text, "Your Telegram user ID: 8101\n\nShare it only with the SPATIUM operator who is setting up your access.");
  for (const leak of ["Private", "Person", "private_person", "@"]) assert.equal(text.includes(leak), false, "no name or username in the /myid reply: " + leak);
  assert.deepEqual(rows[0].body.reply.buttons, []);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.users"), 0, "/myid never registers anyone");
  // Groups and channels: ignored, nothing is queued (an id must never be posted where others can read it).
  for (const [i, chat] of [[502, { id: -100123, type: "supergroup" }], [503, { id: -4567, type: "group" }]]) {
    const g = await service.handleUpdate(privateMsg(i, 8102, "/myid@spatium_fixture_bot", chat));
    assert.equal(g.outcome, "ignored:non_private_chat");
  }
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.bot_messages"), 1);
  // Another bot's /myid is not ours to answer.
  assert.equal((await service.handleUpdate(privateMsg(504, 8101, "/myid@other_bot"))).outcome.startsWith("ignored"), true);
});

test("[PI18] owner bootstrap: needs SPATIUM_OPERATOR and a registered user, refuses unknown ids, is atomic under concurrency, refuses a second owner, and is audited; /start never grants owner", async () => {
  const { service } = await fresh();
  // Two users register through the bot; /start grants no role.
  for (const [i, tg] of [[601, 8201], [602, 8202]]) assert.notEqual((await service.handleUpdate(privateMsg(i, tg, "/start"))).outcome, "ignored:non_private_chat");
  const startParam = await service.handleUpdate(privateMsg(603, 8203, "/start owner"));
  assert.ok(startParam.outcome);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.user_roles"), 0, "/start (even with a start parameter) never grants a role");
  const before = await signIn(service, 8203);
  assert.deepEqual(before.user.roles.filter(r => r !== "user"), [], "Mini App sign-in grants no role");

  // Unauthorized operator: nothing changes and nothing personal is printed.
  for (const env of [{}, { SPATIUM_OPERATOR: "" }, { SPATIUM_OPERATOR: "x" }, { SPATIUM_OPERATOR: "bad name with spaces" }]) {
    const r = await operatorRun(service, ["bootstrap-owner", "--telegram-id", "8201", "--reason", "fixture bootstrap"], { env });
    assert.equal(r.code, 3); assert.equal(r.text, ""); assert.match(r.err, /SPATIUM_OPERATOR/u);
    const lookup = await operatorRun(service, ["user", "--telegram-id", "8201"], { env });
    assert.equal(lookup.code, 3); assert.equal(lookup.text, "");
  }
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.audit_log WHERE action LIKE 'owner.%'"), 0);

  // Usage errors.
  assert.equal((await operatorRun(service, ["bootstrap-owner", "--telegram-id", "abc", "--reason", "fixture bootstrap"])).code, 2);
  assert.equal((await operatorRun(service, ["bootstrap-owner", "--telegram-id", "0", "--reason", "fixture bootstrap"])).code, 2);
  assert.equal((await operatorRun(service, ["bootstrap-owner", "--telegram-id", "8201"])).code, 2, "a reason is required");
  assert.equal((await operatorRun(service, ["bootstrap-owner", "--telegram-id", "--reason", "x"])).code, 2);

  // Unknown Telegram id: refused and audited.
  const unknown = await operatorRun(service, ["bootstrap-owner", "--telegram-id", "8299", "--reason", "fixture bootstrap"]);
  assert.equal(unknown.code, 3);
  assert.equal(unknown.json.reason, "unknown_telegram_id");
  assert.equal(await auditCount("owner.bootstrap_refused", " AND detail->>'reason' = 'unknown_telegram_id' AND actor_id = 'ops.fixture'"), 1);
  const missing = await operatorRun(service, ["user", "--telegram-id", "8299"]);
  assert.equal(missing.code, 3); assert.equal(missing.json.found, false);

  // Suspended users cannot be bootstrapped.
  const suspendedId = (await service.store.lookupByTelegram("8203")).userId;
  await service.store.setUserStatus(suspendedId, "suspended", db, clock);
  assert.equal((await operatorRun(service, ["bootstrap-owner", "--telegram-id", "8203", "--reason", "fixture bootstrap"])).json.reason, "user_not_active");
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.user_roles WHERE role = 'owner'"), 0);

  // 24 concurrent attempts for two different users: exactly one owner, one success audit.
  const attempts = await Promise.all(Array.from({ length: 24 }, (_, i) =>
    operatorRun(service, ["bootstrap-owner", "--telegram-id", i % 2 === 0 ? "8201" : "8202", "--reason", "fixture concurrent bootstrap"], { env: { SPATIUM_OPERATOR: "ops-" + i } })));
  assert.equal(attempts.filter(a => a.code === 0).length, 1, "exactly one bootstrap succeeds");
  assert.ok(attempts.filter(a => a.code !== 0).every(a => a.code === 3 && a.json.reason === "owner_exists"));
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.user_roles WHERE role = 'owner'"), 1);
  assert.equal(await auditCount("owner.bootstrapped"), 1);
  assert.equal(await auditCount("owner.bootstrap_refused", " AND detail->>'reason' = 'owner_exists'"), 23);
  const winner = attempts.find(a => a.code === 0).json;
  const ownerTg = winner.telegramUserId, otherTg = ownerTg === "8201" ? "8202" : "8201";
  const audit = (await db.query("SELECT actor_kind, actor_id, entity_id, detail FROM vie_app.audit_log WHERE action = 'owner.bootstrapped'")).rows[0];
  assert.equal(audit.actor_kind, "operator_cli");
  assert.equal(audit.entity_id, winner.userId);
  assert.deepEqual(audit.detail, { role: "owner", reason: "fixture concurrent bootstrap" });
  assert.match((await db.query("SELECT granted_by FROM vie_app.user_roles WHERE role = 'owner'")).rows[0].granted_by, /^bootstrap:ops-\d+$/u);

  // A later duplicate is refused, even for the same user.
  for (const tg of [ownerTg, otherTg]) {
    const dup = await operatorRun(service, ["bootstrap-owner", "--telegram-id", tg, "--reason", "fixture second bootstrap"]);
    assert.equal(dup.code, 3); assert.equal(dup.json.reason, "owner_exists");
  }
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.user_roles WHERE role = 'owner'"), 1);

  // Lookup by Telegram id (operator only) shows the owner role; the Mini App session sees it too.
  const look = await operatorRun(service, ["user", "--telegram-id", ownerTg]);
  assert.equal(look.code, 0);
  assert.deepEqual(look.json.roles, ["user", "owner"]);
  assert.deepEqual(look.json.recentOrders, []);
  assert.equal(look.json.userId, winner.userId);
  assert.ok((await signIn(service, Number(ownerTg))).user.roles.includes("owner"));
  // /start again does not change roles.
  await service.handleUpdate(privateMsg(604, Number(otherTg), "/start"));
  assert.deepEqual((await service.store.lookupByTelegram(otherTg)).roles, ["user"]);
});

test("[PI19] role administration after bootstrap is owner-authorized and audited; the owner role cannot be granted or removed with role", async () => {
  const { service } = await fresh();
  for (const [i, tg] of [[701, 8301], [702, 8302], [703, 8303]]) await service.handleUpdate(privateMsg(i, tg, "/start"));
  const id = async tg => (await service.store.lookupByTelegram(String(tg))).userId;
  const [ownerId, staffId, otherId] = [await id(8301), await id(8302), await id(8303)];
  // Before any owner exists nobody can authorize a role change.
  const early = await operatorRun(service, ["role", staffId, "admin", "on", "--owner-telegram-id", "8301", "--reason", "fixture grant"]);
  assert.equal(early.code, 3); assert.equal(early.json.reason, "owner_not_authorized");
  assert.equal((await operatorRun(service, ["bootstrap-owner", "--telegram-id", "8301", "--reason", "fixture bootstrap"])).code, 0);

  const ownerRole = await operatorRun(service, ["role", otherId, "owner", "on", "--owner-telegram-id", "8301", "--reason", "fixture owner grant"]);
  assert.equal(ownerRole.code, 3); assert.match(ownerRole.err, /owner role/u);
  assert.equal((await operatorRun(service, ["role", ownerId, "owner", "off", "--owner-telegram-id", "8301", "--reason", "fixture owner removal"])).code, 3);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.user_roles WHERE role = 'owner'"), 1);

  // A non-owner cannot authorize; refusal is audited and nothing changes.
  const notOwner = await operatorRun(service, ["role", otherId, "admin", "on", "--owner-telegram-id", "8302", "--reason", "fixture self grant"]);
  assert.equal(notOwner.code, 3); assert.equal(notOwner.json.reason, "owner_not_authorized");
  assert.equal(await auditCount("role.change_refused"), 2);
  // Missing operator: refused before anything is read.
  assert.equal((await operatorRun(service, ["role", staffId, "admin", "on", "--owner-telegram-id", "8301", "--reason", "fixture grant"], { env: {} })).code, 3);
  assert.equal((await operatorRun(service, ["role", "usr_" + "0".repeat(24), "admin", "on", "--owner-telegram-id", "8301", "--reason", "fixture grant"])).json.reason, "unknown_user");
  assert.equal((await operatorRun(service, ["role", staffId, "admin", "on", "--reason", "fixture grant"])).code, 2, "the authorizing owner must be named");

  const grant = await operatorRun(service, ["role", staffId, "admin", "on", "--owner-telegram-id", "8301", "--reason", "fixture grant"]);
  assert.equal(grant.code, 0); assert.equal(grant.json.changed, true);
  assert.equal((await operatorRun(service, ["role", staffId, "admin", "on", "--owner-telegram-id", "8301", "--reason", "fixture grant again"])).json.changed, false);
  const g = (await db.query("SELECT actor_id, detail FROM vie_app.audit_log WHERE action = 'role.granted' ORDER BY audit_id")).rows;
  assert.equal(g.length, 2);
  assert.deepEqual(g[0].detail, { role: "admin", authorizedByOwner: ownerId, reason: "fixture grant", changed: true });
  assert.equal(g[0].actor_id, "ops.fixture");
  assert.deepEqual((await service.store.lookupByTelegram("8302")).roles, ["user", "admin"]);
  // The new admin is still not an owner and cannot authorize role changes.
  assert.equal((await operatorRun(service, ["role", otherId, "support", "on", "--owner-telegram-id", "8302", "--reason", "fixture"])).json.reason, "owner_not_authorized");
  const off = await operatorRun(service, ["role", staffId, "admin", "off", "--owner-telegram-id", "8301", "--reason", "fixture removal"]);
  assert.equal(off.code, 0); assert.equal(off.json.changed, true);
  assert.equal(await auditCount("role.removed"), 1);
  // A suspended owner cannot authorize.
  await service.store.setUserStatus(ownerId, "suspended", db, clock);
  assert.equal((await operatorRun(service, ["role", staffId, "support", "on", "--owner-telegram-id", "8301", "--reason", "fixture"])).json.reason, "owner_not_authorized");
});

test("[PI20] Telegram preflight, status and webhook commands: operator-only, confirmed, test endpoint, secret token, exact update types, pending updates kept by default, secrets never printed", async () => {
  const { service, store } = await fresh();
  const tg = fakeTelegram();
  const api = new BotApi(TOKEN, true, tg.fetchImpl);
  const opts = { api };
  const noSecrets = r => { for (const s of [TOKEN, WEBHOOK_SECRET, TOKEN.split(":")[1]]) { assert.equal(r.text.includes(s), false); assert.equal(r.err.includes(s), false); } };
  const setCalls = () => tg.calls.filter(c => c.method === "setWebhook" || c.method === "deleteWebhook").length;

  // Status (read-only) needs a token; it never shows secrets.
  assert.equal((await operatorRun(service, ["telegram", "status"])).code, 3, "no token configured: refused");
  const status = await operatorRun(service, ["telegram", "status"], opts);
  assert.equal(status.code, 0); noSecrets(status);
  assert.equal(status.json.endpoint, "test");
  assert.equal(status.json.bot.username, "spatium_fixture_bot");
  assert.equal(status.json.webhook.url, "");
  assert.ok(tg.calls.every(c => c.test), "every call uses Telegram's test environment path");

  // Webhook safeguards: no operator, no confirmation, wrong bot, bad URL -> no Telegram write.
  const setArgs = ["telegram", "webhook-set", "--confirm", "spatium_fixture_bot"];
  assert.equal((await operatorRun(service, setArgs, { ...opts, env: {} })).code, 3);
  assert.equal((await operatorRun(service, ["telegram", "webhook-set"], opts)).code, 2);
  const wrong = await operatorRun(service, ["telegram", "webhook-set", "--confirm", "some_other_bot"], opts);
  assert.equal(wrong.code, 3); assert.match(wrong.err, /does not match/u);
  for (const bad of ["http://miniapp.example.invalid/telegram/webhook", "https://miniapp.example.invalid/other", "https://u:p@miniapp.example.invalid/telegram/webhook", "https://miniapp.example.invalid/telegram/webhook?x=1", "https://miniapp.example.invalid:9000/telegram/webhook"]) {
    assert.equal((await operatorRun(service, [...setArgs, "--url", bad], opts)).code, 2, bad);
  }
  const mismatchedUsername = await operatorRun(service, setArgs, { ...opts, config: runtimeConfig("telegram_test", { botUsername: "another_bot" }) });
  assert.equal(mismatchedUsername.code, 3);
  assert.equal((await operatorRun(service, setArgs, { ...opts, config: { ...runtimeConfig(), webhookSecret: null } })).code, 3, "never registered without a secret token");
  // Production endpoint needs an explicit owner release reference.
  const prodApi = new BotApi(TOKEN, false, tg.fetchImpl);
  const prod = await operatorRun(service, setArgs, { api: prodApi, config: runtimeConfig("production") });
  assert.equal(prod.code, 3); assert.match(prod.err, /release-authorization/u);
  assert.equal(webhookUrl("https://miniapp.example.invalid:8443/app/", null), "https://miniapp.example.invalid:8443/telegram/webhook", "port 8443 is allowed and the path is fixed");
  assert.equal(webhookUrl("https://miniapp.example.invalid/", null), "https://miniapp.example.invalid/telegram/webhook");
  assert.throws(() => webhookUrl("https://miniapp.example.invalid:8090/", null), e => e.exitCode === 2);
  assert.throws(() => webhookUrl(null, null), e => e.exitCode === 2);
  // Invalid local input never reaches Telegram at all (not even getMe).
  const before = tg.calls.length;
  assert.equal((await operatorRun(service, [...setArgs, "--url", "http://x/telegram/webhook"], opts)).code, 2);
  assert.equal((await operatorRun(service, setArgs, { ...opts, config: { ...runtimeConfig(), webhookSecret: null } })).code, 3);
  assert.equal(tg.calls.length, before, "local validation happens before any Telegram call");
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.audit_log WHERE entity = 'telegram_webhook'"), 0);

  // Confirmed set: exact URL, secret token, update types, pending updates kept.
  const set = await operatorRun(service, setArgs, opts);
  assert.equal(set.code, 0, set.err); noSecrets(set);
  const call = tg.calls.find(c => c.method === "setWebhook");
  assert.equal(call.test, true);
  assert.deepEqual(call.params, { url: "https://miniapp.example.invalid/telegram/webhook", secret_token: WEBHOOK_SECRET, allowed_updates: [...WEBHOOK_ALLOWED_UPDATES], drop_pending_updates: false, max_connections: 10 });
  assert.deepEqual([...WEBHOOK_ALLOWED_UPDATES].sort(), ["callback_query", "message", "my_chat_member", "pre_checkout_query"]);
  assert.equal(set.json.secretToken, "set (not shown)");
  assert.equal(set.json.verify.url, "https://miniapp.example.invalid/telegram/webhook");
  assert.equal(set.json.verify.pendingUpdateCount, 3, "pending updates were not dropped");
  const a = (await db.query("SELECT actor_id, entity_id, detail FROM vie_app.audit_log WHERE action = 'telegram.webhook_set'")).rows;
  assert.equal(a.length, 1);
  assert.equal(a[0].actor_id, "ops.fixture");
  assert.equal(a[0].entity_id, "spatium_fixture_bot");
  assert.equal(a[0].detail.dropPendingUpdates, false);
  assert.equal(JSON.stringify(a[0].detail).includes(WEBHOOK_SECRET), false, "the secret is never audited");

  // Preflight: fails while publication flags are on; passes once they are off.
  const pf1 = await operatorRun(service, ["telegram", "preflight"], opts);
  assert.equal(pf1.code, 3); noSecrets(pf1);
  assert.equal(pf1.json.checks.find(c => c.id === "publication_flags_off").status, "fail");
  for (const f of ["market.publication.enabled", "signals.publication.enabled", "performance.publication.enabled"]) await store.setFlag(f, false, "fixture", "test", clock);
  const pf2 = await operatorRun(service, ["telegram", "preflight"], { ...opts, config: runtimeConfig("telegram_test", { publicationRights: false }) });
  assert.equal(pf2.code, 0, JSON.stringify(pf2.json));
  const byId = Object.fromEntries(pf2.json.checks.map(c => [c.id, c.status]));
  assert.deepEqual([byId.environment, byId.bot_token, byId.webhook_secret, byId.miniapp_url, byId.get_me, byId.bot_username, byId.webhook, byId.webhook_allowed_updates, byId.publication_flags_off, byId.publication_rights],
    ["pass", "pass", "pass", "pass", "pass", "pass", "pass", "pass", "pass", "pass"]);
  const pfLocal = await operatorRun(service, ["telegram", "preflight"], { config: runtimeConfig("test", { botToken: null }) });
  assert.equal(pfLocal.code, 3, "a config with no Telegram connection fails preflight");

  // Remove keeps pending updates unless explicitly asked.
  const rm = await operatorRun(service, ["telegram", "webhook-remove", "--confirm", "@spatium_fixture_bot"], opts);
  assert.equal(rm.code, 0); noSecrets(rm);
  assert.deepEqual(tg.calls.filter(c => c.method === "deleteWebhook").at(-1).params, { drop_pending_updates: false });
  assert.equal(tg.state.pending_update_count, 3);
  await operatorRun(service, ["telegram", "webhook-remove", "--confirm", "spatium_fixture_bot", "--drop-pending-updates"], opts);
  assert.deepEqual(tg.calls.filter(c => c.method === "deleteWebhook").at(-1).params, { drop_pending_updates: true });
  assert.equal(await auditCount("telegram.webhook_removed"), 2);

  // A Telegram error that echoes the token or the secret is redacted.
  const echo = fakeTelegram({ setWebhookError: "Bad Request: bad webhook for bot" + TOKEN + " secret " + WEBHOOK_SECRET });
  const failed = await operatorRun(service, setArgs, { api: new BotApi(TOKEN, true, echo.fetchImpl) });
  assert.equal(failed.code, 3); noSecrets(failed);
  assert.match(failed.text, /<redacted>/u);
  assert.equal(await auditCount("telegram.webhook_set_failed"), 1);
  const failAudit = (await db.query("SELECT detail FROM vie_app.audit_log WHERE action = 'telegram.webhook_set_failed'")).rows[0].detail;
  assert.equal(JSON.stringify(failAudit).includes(WEBHOOK_SECRET), false);
});

test("[PI21] operator lookup lists a user's recent orders without charge ids or invoice links, so a test charge can be refunded by order id", async () => {
  const { service, payments } = await fresh();
  const u = await consented(service, 8401);
  const q = await service.createInvoice(u.user, { planId: "quarterly", offer: null });
  assert.equal((await service.handleUpdate(pay({ tg: 8401, amountStars: 7500, orderId: q.orderId, charge: "ch_lookup" }))).outcome, "payment_granted");
  const look = await operatorRun(service, ["user", "--telegram-id", "8401"]);
  assert.equal(look.code, 0);
  assert.equal(look.json.recentOrders.length, 1);
  assert.deepEqual([look.json.recentOrders[0].orderId, look.json.recentOrders[0].planId, look.json.recentOrders[0].amountStars, look.json.recentOrders[0].state], [q.orderId, "quarterly", 7500, "paid"]);
  assert.equal(look.text.includes("ch_lookup"), false, "charge ids are not printed");
  assert.equal(look.text.includes("invoice"), false, "invoice links are not printed");
  const refund = await operatorRun(service, ["refund", q.orderId, "--reason", "test-environment refund check"]);
  assert.equal(refund.code, 0, refund.text + refund.err);
  assert.equal((await operatorRun(service, ["user", "--telegram-id", "8401"])).json.recentOrders[0].state, "refunded");
  assert.equal((await operatorRun(service, ["refund", q.orderId, "--reason", "second refund attempt"])).code, 3, "a refunded order cannot be refunded again");
  assert.equal((await operatorRun(service, ["refund", q.orderId], {})).code, 2, "a reason is required");
  assert.equal((await operatorRun(service, ["refund", q.orderId, "--reason", "no operator"], { env: {} })).code, 3);
  assert.ok(payments);
});

// ---------------------------------------------------------------------------
// Production hardening: erasure, retention, login role, runtime role guard, singleton, release locks, proxy hops
// ---------------------------------------------------------------------------
test("[PI22] erase-user: operator-only; personal data removed, account suspended, audit kept; owner and unknown ids refused; re-sign-in neither revives nor refreshes", async () => {
  const { service } = await fresh();
  const victim = await signIn(service, 8201);
  await signIn(service, 8202);
  assert.equal((await operatorRun(service, ["bootstrap-owner", "--telegram-id", "8202", "--reason", "first owner"])).code, 0);
  assert.equal((await operatorRun(service, ["erase-user", "--telegram-id", "8201", "--reason", "x"], { env: {} })).code, 3, "operator identity required");
  const r = await operatorRun(service, ["erase-user", "--telegram-id", "8201", "--reason", "data subject request 1"]);
  assert.deepEqual([r.code, r.json.erased, r.json.userId], [0, true, victim.user.userId]);
  const u = (await db.query("SELECT u.status, u.display_name, u.language_code, u.erased_at IS NOT NULL AS erased, t.username, t.chat_id FROM vie_app.users u JOIN vie_app.telegram_identities t USING (user_id) WHERE u.user_id = $1", [victim.user.userId])).rows[0];
  assert.deepEqual(u, { status: "suspended", display_name: "Erased user", language_code: null, erased: true, username: null, chat_id: null });
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.sessions WHERE user_id = $1", [victim.user.userId]), 0);
  await assert.rejects(service.authenticate(victim.token));
  await assert.rejects(service.createSession(initData(8201)));
  assert.equal((await db.query("SELECT display_name FROM vie_app.users WHERE user_id = $1", [victim.user.userId])).rows[0].display_name, "Erased user", "a new sign-in must not restore personal data");
  for (const [id, reason] of [["8201", "already_erased"], ["8202", "owner_cannot_be_erased"], ["8299", "unknown_telegram_id"]]) {
    const x = await operatorRun(service, ["erase-user", "--telegram-id", id, "--reason", "refusal check"]);
    assert.deepEqual([x.code, x.json.reason], [3, reason]);
  }
  assert.equal(await auditCount("user.erased"), 1);
  assert.equal(await auditCount("user.erase_refused"), 3);
});

test("[PI23] retention: sweep prunes processed updates (14 d), stale sessions (7 d) and finished outbox messages (30 d), and nothing younger", async () => {
  const { service, store } = await fresh();
  const old = await signIn(service, 8301);
  const recent = await signIn(service, 8302);
  await service.handleUpdate(privateMsg(8303, 8301, "/myid"));
  await service.handleUpdate(privateMsg(8304, 8302, "/myid"));
  for (const id of [9_000_001, 9_000_002]) { await store.storeUpdate(id, { update_id: id }, clock); }
  await db.query("UPDATE vie_app.telegram_updates SET state = 'done', processed_at = $2 WHERE update_id = $1", [9_000_001, new Date(clock - 15 * DAY)]);
  await db.query("UPDATE vie_app.telegram_updates SET state = 'done', processed_at = $2 WHERE update_id = $1", [9_000_002, new Date(clock - 13 * DAY)]);
  const hashOf = t => createHash("sha256").update(t).digest("hex");
  await db.query("UPDATE vie_app.sessions SET created_at = $2, last_seen_at = $2 WHERE token_hash = $1", [hashOf(old.token), new Date(clock - 8 * DAY)]);
  const msgs = (await db.query("SELECT message_id FROM vie_app.bot_messages ORDER BY created_at, message_id")).rows.map(r => r.message_id);
  assert.equal(msgs.length >= 2, true);
  await db.query("UPDATE vie_app.bot_messages SET state = 'sent', sent_at = $2, created_at = $2 WHERE message_id = $1", [msgs[0], new Date(clock - 31 * DAY)]);
  await db.query("UPDATE vie_app.bot_messages SET state = 'pending', created_at = $2 WHERE message_id = $1", [msgs[1], new Date(clock - 31 * DAY)]);
  const swept = await service.sweep();
  assert.deepEqual([swept.prunedUpdates, swept.prunedSessions, swept.prunedMessages], [1, 1, 1]);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.telegram_updates WHERE update_id = 9000002"), 1);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.sessions WHERE token_hash = $1", [hashOf(recent.token)]), 1);
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.bot_messages WHERE message_id = $1", [msgs[1]]), 1, "unsent messages are never pruned");
  assert.deepEqual(Object.values(await service.sweep()).slice(-3), [0, 0, 0], "a second sweep finds nothing");
});

test("[PI24] login role: SCRAM verifier only, member of vie_product_app, no access to vie; runtime guard refuses the owner role and accepts the login role", async () => {
  await fresh();
  const role = "spatium_it_app";
  const password = "it-" + hex(16);
  await db.query("DROP ROLE IF EXISTS " + role).catch(() => undefined);
  assert.deepEqual(await ensureProductLoginRole(db, role, password), { role, created: true });
  assert.deepEqual(await ensureProductLoginRole(db, role, password), { role, created: false });
  const superuser = (await db.query("SELECT current_user AS u")).rows[0].u;
  await assert.rejects(ensureProductLoginRole(db, superuser, password), /exists and is not a vie_product_app-only login role/u);
  await assert.rejects(ensureProductLoginRole(db, "vie_product_app", password));
  await assert.rejects(ensureProductLoginRole(db, role, "short"));
  assert.match(scramSha256Verifier(password, Buffer.alloc(16, 1)), /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/u);
  const r = (await db.query("SELECT rolsuper, rolcreaterole, rolcreatedb, rolcanlogin, pg_has_role($1, 'vie_product_app', 'MEMBER') AS member, has_schema_privilege($1, 'vie', 'USAGE') AS vie FROM pg_roles WHERE rolname = $1", [role])).rows[0];
  assert.deepEqual(r, { rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolcanlogin: true, member: true, vie: false });
  assert.deepEqual(await verifyRuntimeRole(db), { ok: false, reason: "the runtime role is a superuser" });
  const u = new URL(url); u.username = role; u.password = password;
  const appDb = new Database({ connectionString: u.href, sslMode: "disable", maxConnections: 1 });
  try {
    assert.deepEqual(await verifyRuntimeRole(appDb), { ok: true });
    await assert.rejects(appDb.query("SELECT count(*) FROM vie.schema_migrations"), /permission denied/u);
    assert.equal(Number((await appDb.query("SELECT count(*)::text AS n FROM vie_app.users")).rows[0].n) >= 0, true);
  } finally { await appDb.close(); }
});

test("[PI25] singleton: a second runtime waits for the lock and gives up after its wait; it takes over once the holder releases", async () => {
  await fresh();
  const events = [];
  const log = (e, d) => events.push([e, d]);
  const a = await holdSingleton(db, log, new AbortController().signal, 1_000, () => events.push(["lost"]), 50);
  assert.ok(a !== null);
  const b = await holdSingleton(db, log, new AbortController().signal, 200, () => undefined, 50);
  assert.equal(b, null);
  assert.ok(events.some(([e]) => e === "singleton_waiting"));
  await a.release();
  const c = await holdSingleton(db, log, new AbortController().signal, 1_000, () => undefined, 50);
  assert.ok(c !== null);
  await c.release();
  assert.equal(events.some(([e]) => e === "lost"), false);
});

test("[PI26] production release locks: payments and publication stay off whatever is stored; the CLI refuses to turn them on; preflight reports the locks", async () => {
  const { store } = await fresh();
  const cfg = runtimeConfig("production", { publicationRights: false, commercialRelease: false });
  const svc = new ProductService(contract, store, new PostgresProductData(db), null, cfg.product, null, now);
  const flags = await svc.flags();
  for (const f of ["payments.enabled", "commercial.automation.enabled", "subscriptions.recurring.enabled", "market.publication.enabled", "signals.publication.enabled", "performance.publication.enabled", "fundamentals.publication.enabled"]) {
    assert.equal(flags.has(f), false, f + " is locked off in production");
  }
  assert.equal(flags.has("registration.open"), true, "public registration is not locked");
  const refused = await operatorRun(svc, ["flag", "payments.enabled", "on", "--reason", "try"], { config: cfg });
  assert.equal(refused.code, 3);
  const authorized = runtimeConfig("production", { publicationRights: false, commercialRelease: true });
  const svc2 = new ProductService(contract, store, new PostgresProductData(db), null, authorized.product, null, now);
  assert.equal((await svc2.flags()).has("payments.enabled"), true, "the owner's commercial release authorization unlocks payments");
  const pre = await operatorRun(svc, ["telegram", "preflight"], { config: cfg, api: null });
  const lock = pre.json.checks.find(c => c.id === "release_locks");
  assert.equal(lock.status, "pass");
  assert.equal(pre.json.checks.find(c => c.id === "commercial_release").status, "pass");
});

test("[PI27] behind a trusted proxy the client is counted from the right of X-Forwarded-For; spoofed leftmost entries do not evade the auth rate limit", async () => {
  const ctx = await fresh();
  const server = createProductServer({ service: ctx.service, limiter: new FixedWindowLimiter(contract.rateLimits), webhookSecret: WEBHOOK_SECRET, bundle: new Map(),
    trustProxy: true, proxyHops: 1, log: () => undefined, now });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    const statuses = [];
    for (let i = 0; i < 40; i++) {
      const res = await fetch(base + "/api/app/v1/session", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "10.9." + i + ".1, 203.0.113.7" },
        body: JSON.stringify({ initData: "bad" }) });
      statuses.push(res.status);
      if (res.status === 429) break;
    }
    assert.equal(statuses.at(-1), 429, "rotating the spoofable leftmost entry must not reset the per-client limit");
  } finally { await new Promise(r => server.close(r)); }
});

// ---------------------------------------------------------------------------
// Free hosting (migration 014): Edge Function intake, wake requests, backstop, retention, shell-free admin
// ---------------------------------------------------------------------------
const { createWebhookHandler } = await import("../../supabase/functions/telegram-webhook/handler.ts");
const { startRuntime } = await import("../../apps/product/dist/index.js");
const EDGE_URL = "https://xvlahjereqrwamjhnqhc.supabase.co/functions/v1/telegram-webhook";
const WAKE_URL = "https://spatium-fixture.onrender.com/api/app/v1/health";
const sha = t => createHash("sha256").update(t, "utf8").digest("hex");
const dbIntake = async (secret, update) => (await db.query("SELECT public.spatium_telegram_intake($1, $2::jsonb) AS r", [secret, JSON.stringify(update)])).rows[0].r;
/** A stand-in for Supabase's pg_net with the same signature: records requests instead of sending them. */
async function fakePgNet() {
  await db.query(`DROP SCHEMA IF EXISTS net CASCADE; CREATE SCHEMA net;
    CREATE TABLE net.calls (id BIGSERIAL PRIMARY KEY, url TEXT NOT NULL, headers JSONB NOT NULL, timeout_ms INTEGER NOT NULL);
    CREATE FUNCTION net.http_get(url TEXT, params JSONB DEFAULT '{}', headers JSONB DEFAULT '{}', timeout_milliseconds INTEGER DEFAULT 2000) RETURNS BIGINT
      LANGUAGE sql AS $$ INSERT INTO net.calls (url, headers, timeout_ms) VALUES (url, headers, timeout_milliseconds) RETURNING id $$;`);
  return { calls: async () => (await db.query("SELECT url, headers, timeout_ms FROM net.calls ORDER BY id")).rows, drop: () => db.query("DROP SCHEMA IF EXISTS net CASCADE") };
}
const ageWake = () => db.query("UPDATE vie_app.runtime_settings SET value = '2000-01-01T00:00:00.000Z' WHERE key = 'wake_last_requested_at'");

test("[PI28] intake: the webhook secret is checked against its stored hash; updates are validated, stored once, and a rotated secret stays valid only for its grace period", async () => {
  const { store } = await fresh();
  const secret = randomBytes(32).toString("base64url"), next = randomBytes(32).toString("base64url");
  const upd = id => ({ update_id: id, message: { message_id: 1, chat: { id: 1, type: "private" }, from: { id: 1, first_name: "A" }, text: "/myid" } });
  assert.equal(await dbIntake(secret, upd(1)), "unauthorized", "no hash stored yet: nothing is accepted");
  assert.equal(await store.rotateWebhookSecretHash(sha(secret), "ops.fixture", clock), null);
  for (const bad of [null, "", "short", secret + "!", next]) assert.equal(await dbIntake(bad, upd(1)), "unauthorized", String(bad));
  for (const bad of [[1], { no: "id" }, { update_id: -1 }, { update_id: 1.5 }, { update_id: "7" }, { update_id: 2 ** 53 }, { update_id: 3, pad: "x".repeat(70_000) }]) {
    assert.equal(await dbIntake(secret, bad), "invalid", JSON.stringify(bad).slice(0, 40));
  }
  assert.equal(await dbIntake(secret, upd(10)), "stored");
  for (let i = 0; i < 5; i++) assert.equal(await dbIntake(secret, upd(10)), "duplicate", "Telegram retries are idempotent");
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.telegram_updates"), 1);
  const settings = await store.runtimeSettings();
  assert.equal(settings.get("telegram_webhook_secret_sha256"), sha(secret));
  assert.ok(![...settings.values()].includes(secret), "the secret itself is never stored");
  // Rotation: the previous secret keeps working for the grace period only.
  assert.equal(await store.rotateWebhookSecretHash(sha(next), "ops.fixture", clock), sha(secret));
  assert.equal(await dbIntake(next, upd(11)), "stored");
  assert.equal(await dbIntake(secret, upd(12)), "stored", "previous secret accepted during the grace period");
  await db.query("UPDATE vie_app.runtime_settings SET value = '2000-01-01T00:00:00.000Z' WHERE key = 'telegram_webhook_secret_previous_until'");
  assert.equal(await dbIntake(secret, upd(13)), "unauthorized", "and refused after it");
  // A failed setWebhook restores the secret Telegram still uses.
  await store.restoreWebhookSecretHash(sha(secret), "ops.fixture", clock);
  assert.equal(await dbIntake(secret, upd(14)), "stored");
  assert.equal(await dbIntake(next, upd(15)), "unauthorized");
  await assert.rejects(db.query("UPDATE vie_app.runtime_settings SET value = 'not-a-hash' WHERE key = 'telegram_webhook_secret_sha256'"), /check/u);
  await assert.rejects(db.query("UPDATE vie_app.runtime_settings SET value = 'http://evil.example/x' WHERE key = 'wake_url'"), /check/u, "the wake URL can only be an https health URL");
});

test("[PI29] Edge Function handler: rejects before the database without a well-formed secret, bounds the body, acknowledges only stored updates, and asks Telegram to retry on failure", async () => {
  const { store } = await fresh();
  const secret = randomBytes(32).toString("base64url");
  await store.rotateWebhookSecretHash(sha(secret), "ops.fixture", clock);
  const logs = [];
  let calls = 0, failNext = false;
  const handler = createWebhookHandler({ intake: async (s, u) => { calls++; if (failNext) { failNext = false; throw new Error("connection reset"); } return dbIntake(s, u); }, log: (e, d) => logs.push(JSON.stringify([e, d])) });
  const post = (body, headers = { "x-telegram-bot-api-secret-token": secret }) => handler(new Request(EDGE_URL, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }));
  const upd = id => ({ update_id: id, message: { message_id: id, chat: { id: 7, type: "private" }, from: { id: 7, first_name: "A" }, text: "/myid" } });
  assert.equal((await handler(new Request(EDGE_URL, { method: "GET" }))).status, 405);
  assert.equal((await post(upd(1), {})).status, 401);
  assert.equal((await post(upd(1), { "x-telegram-bot-api-secret-token": "bad secret" })).status, 401);
  assert.equal(calls, 0, "malformed or missing secrets never reach the database");
  assert.equal((await post(upd(1), { "x-telegram-bot-api-secret-token": randomBytes(32).toString("base64url") })).status, 401, "wrong secret refused by the database");
  assert.equal((await post("{not json")).status, 400);
  assert.equal((await post({ update_id: "x" })).status, 400);
  assert.equal((await post({ update_id: 1, pad: "x".repeat(70_000) })).status, 413);
  failNext = true;
  const failed = await post(upd(2));
  assert.equal(failed.status, 503, "not stored: Telegram must retry");
  assert.equal(failed.headers.get("retry-after"), "5");
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.telegram_updates WHERE update_id = 2"), 0);
  assert.equal((await post(upd(2))).status, 200, "the retry is stored");
  assert.equal((await post(upd(2))).status, 200, "a duplicate is acknowledged");
  assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.telegram_updates"), 1);
  for (const l of logs) assert.equal(l.includes(secret), false, "logs never contain the secret");
  for (const l of logs) assert.equal(l.includes("/myid"), false, "logs never contain message content");
});

test("[PI30] sleep and wake: updates arrive while the web service is down, a wake request is queued once, the backstop repeats it only while work is due, and the woken runtime processes each update exactly once, including one abandoned mid-processing", async () => {
  const { store, service } = await fresh({ flags: ["product.enabled", "registration.open"] });
  const net = await fakePgNet();
  try {
    const secret = randomBytes(32).toString("base64url");
    await store.rotateWebhookSecretHash(sha(secret), "ops.fixture", clock);
    assert.equal((await db.query("SELECT vie_app.request_wake('test') AS r")).rows[0].r, false, "no wake URL yet: nothing sent");
    await store.setWakeUrl(WAKE_URL, "ops.fixture", clock);
    const handler = createWebhookHandler({ intake: dbIntake, log: () => undefined });
    const post = u => handler(new Request(EDGE_URL, { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(u) }));
    // Asleep: two users write; Telegram retries one of them.
    assert.equal((await post(privateMsg(7001, 8601, "/start"))).status, 200);
    assert.equal((await post(privateMsg(7001, 8601, "/start"))).status, 200);
    assert.equal((await post(privateMsg(7002, 8602, "/myid"))).status, 200);
    let calls = await net.calls();
    assert.equal(calls.length, 1, "one wake request for a burst (debounced)");
    assert.equal(calls[0].url, WAKE_URL);
    assert.equal(calls[0].timeout_ms, 60000, "long enough for a cold start");
    assert.deepEqual(await store.dueWork(), { updates: 2, messages: 0 });
    // Backstop (pg_cron, every minute): debounced right after a wake, repeated once the debounce passes.
    assert.match((await db.query("SELECT vie_app.wake_if_work_due() AS r")).rows[0].r, /^debounced:updates=2,messages=0,alerts=0$/u);
    await ageWake();
    assert.match((await db.query("SELECT vie_app.wake_if_work_due() AS r")).rows[0].r, /^woken:updates=2,messages=0,alerts=0$/u);
    // A runtime that claimed 7001 and then went to sleep (Render stops the instance) leaves a lease.
    const claimed = await store.claimUpdates(1, Date.now());
    assert.equal(claimed[0].updateId, 7001);
    assert.deepEqual(await store.dueWork(), { updates: 1, messages: 0 }, "a leased update is not due until its lease expires");
    await db.query("UPDATE vie_app.telegram_updates SET locked_until = now() - interval '1 second' WHERE update_id = 7001");
    assert.deepEqual(await store.dueWork(), { updates: 2, messages: 0 });
    // Wake: a fresh runtime (cold start) takes the singleton and drains the queue.
    const events = [];
    const cfg = { product: { ...CONFIG, botToken: null }, databaseUrl: url, sslMode: "disable", sslRootCertificate: undefined, host: "127.0.0.1", port: 0, webhookSecret: null,
      webhookIntake: "edge", webhookUrl: null, staticDir: null, loops: { updates: true, delivery: false, fanOut: false, sweep: false }, trustProxy: false, proxyHops: 1 };
    let runtime = startRuntime(cfg, (e, d) => events.push([e, d]), () => undefined);
    try {
      for (let i = 0; i < 100 && (await count("SELECT count(*)::text AS n FROM vie_app.telegram_updates WHERE state = 'done'")) < 2; i++) await new Promise(r => setTimeout(r, 100));
    } finally { await runtime.stop(); }
    assert.ok(events.some(([e]) => e === "singleton_acquired"));
    const rows = (await db.query("SELECT update_id::int AS id, state, attempts FROM vie_app.telegram_updates ORDER BY update_id")).rows;
    assert.deepEqual(rows, [{ id: 7001, state: "done", attempts: 2 }, { id: 7002, state: "done", attempts: 1 }], "the abandoned update is reclaimed after its lease, once");
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.bot_messages"), 2, "one reply per update");
    // Replies are queued but not yet sent: the backstop keeps waking the service for them.
    assert.deepEqual(await store.dueWork(), { updates: 0, messages: 2 });
    await ageWake();
    assert.match((await db.query("SELECT vie_app.wake_if_work_due() AS r")).rows[0].r, /^woken:updates=0,messages=2,alerts=0$/u);
    clock = Date.now() + 1000; // the test service's clock catches up with the runtime's
    await deliver(service, mockSender(), new SendPacer(), () => undefined);
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.bot_messages WHERE state IN ('sent', 'skipped')"), 2);
    // Nothing due: the backstop sends nothing, so it never keeps the free service awake.
    await ageWake();
    const before = (await net.calls()).length;
    assert.equal((await db.query("SELECT vie_app.wake_if_work_due() AS r")).rows[0].r, "idle");
    assert.equal((await net.calls()).length, before);
    // A retry or outbox message scheduled in the future is not due yet.
    await store.enqueue({ dedupeKey: "later|1", userId: null, chatId: "8601", event: "bot.reply", feature: null, priority: "reply", body: { reply: { text: "x" } }, notBeforeMs: Date.now() + 60_000 });
    assert.equal((await db.query("SELECT vie_app.wake_if_work_due() AS r")).rows[0].r, "idle");
    // Restart: a second cold start reprocesses nothing.
    runtime = startRuntime(cfg, () => undefined, () => undefined);
    await new Promise(r => setTimeout(r, 1500));
    await runtime.stop();
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.bot_messages WHERE dedupe_key LIKE 'reply|%'"), 2);
  } finally { await net.drop(); }
});

test("[PI31] without pg_net (any non-Supabase database) wake requests are a no-op and never fail the intake", async () => {
  const { store } = await fresh();
  await db.query("DROP SCHEMA IF EXISTS net CASCADE");
  const secret = randomBytes(32).toString("base64url");
  await store.rotateWebhookSecretHash(sha(secret), "ops.fixture", clock);
  await store.setWakeUrl(WAKE_URL, "ops.fixture", clock);
  assert.equal(await dbIntake(secret, { update_id: 1 }), "stored");
  assert.equal((await db.query("SELECT vie_app.request_wake('x') AS r")).rows[0].r, false);
  assert.match((await db.query("SELECT vie_app.wake_if_work_due() AS r")).rows[0].r, /^debounced:updates=1/u);
});

test("[PI32] scheduled retention (pg_cron) prunes exactly what the runtime sweep prunes, without the web service", async () => {
  const { service, store } = await fresh();
  const old = await signIn(service, 8701);
  await signIn(service, 8702);
  await service.handleUpdate(privateMsg(8703, 8701, "/myid"));
  for (const id of [9_100_001, 9_100_002]) await store.storeUpdate(id, { update_id: id }, clock);
  await db.query("UPDATE vie_app.telegram_updates SET state = 'done', processed_at = now() - interval '15 days' WHERE update_id = 9100001");
  await db.query("UPDATE vie_app.telegram_updates SET state = 'done', processed_at = now() - interval '13 days' WHERE update_id = 9100002");
  await db.query("UPDATE vie_app.sessions SET created_at = now() - interval '8 days', last_seen_at = now() - interval '8 days' WHERE token_hash = $1", [createHash("sha256").update(old.token).digest("hex")]);
  await db.query("UPDATE vie_app.bot_messages SET state = 'sent', sent_at = now() - interval '31 days', created_at = now() - interval '31 days'");
  assert.deepEqual((await db.query("SELECT vie_app.retention_prune() AS r")).rows[0].r, { prunedUpdates: 1, prunedSessions: 1, prunedMessages: 1, prunedAdminSessions: 0, prunedLoginRequests: 0 });
  assert.deepEqual((await db.query("SELECT vie_app.retention_prune() AS r")).rows[0].r, { prunedUpdates: 0, prunedSessions: 0, prunedMessages: 0, prunedAdminSessions: 0, prunedLoginRequests: 0 });
  const platform = (await import("node:fs")).readFileSync(path.join(ROOT, "deploy/supabase/platform.sql"), "utf8");
  assert.match(platform, /cron\.schedule\('spatium-retention', '23 \* \* \* \*', \$\$SELECT vie_app\.retention_prune\(\)\$\$\)/u);
  assert.match(platform, /cron\.schedule\('spatium-wake-backstop', '\* \* \* \* \*', \$\$SELECT vie_app\.wake_if_work_due\(\)\$\$\)/u);
});

test("[PI33] shell-free administration: webhook-set (edge intake) registers the Edge Function, generates a secret that is never printed, stores only its hash and the wake URL, rolls back on failure, and preflight verifies it", async () => {
  const { service, store } = await fresh();
  const cfg = { ...runtimeConfig("production", { miniAppUrl: "https://spatium-fixture.onrender.com/" }), webhookSecret: null, webhookIntake: "edge", webhookUrl: EDGE_URL };
  const auth = ["--release-authorization", "owner authorization 2026-12-08 (fixture)"];
  // A failed registration keeps the secret Telegram already uses.
  const failing = fakeTelegram({ setWebhookError: "Bad Request: bad webhook" });
  const r0 = await operatorRun(service, ["telegram", "webhook-set", "--confirm", "spatium_fixture_bot", ...auth], { config: cfg, api: new BotApi(TOKEN, false, failing.fetchImpl) });
  assert.equal(r0.code, 3);
  assert.equal((await store.runtimeSettings()).get("telegram_webhook_secret_sha256"), null, "rolled back");
  const tg = fakeTelegram();
  const api = new BotApi(TOKEN, false, tg.fetchImpl);
  const r1 = await operatorRun(service, ["telegram", "webhook-set", "--confirm", "spatium_fixture_bot", ...auth], { config: cfg, api });
  assert.equal(r1.code, 0, r1.err);
  const set = tg.calls.find(c => c.method === "setWebhook").params;
  assert.equal(set.url, EDGE_URL);
  assert.match(set.secret_token, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(r1.text.includes(set.secret_token) || r1.err.includes(set.secret_token), false, "the secret is never printed");
  const settings = await store.runtimeSettings();
  assert.equal(settings.get("telegram_webhook_secret_sha256"), sha(set.secret_token));
  assert.equal(settings.get("wake_url"), WAKE_URL);
  assert.equal(await dbIntake(set.secret_token, { update_id: 1 }), "stored", "the database accepts what Telegram will send");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie_app.audit_log WHERE action = 'telegram.webhook_set' AND detail::text LIKE '%' || $1 || '%'", [set.secret_token])).rows[0].n, 0);
  assert.equal(await auditCount("telegram.webhook_set"), 1);
  // Rotation: a second run issues a different secret; the old one stays valid for the grace period.
  const r2 = await operatorRun(service, ["telegram", "webhook-set", "--confirm", "spatium_fixture_bot", ...auth], { config: cfg, api });
  assert.equal(r2.code, 0);
  const second = tg.calls.filter(c => c.method === "setWebhook").at(-1).params.secret_token;
  assert.notEqual(second, set.secret_token);
  assert.equal(await dbIntake(set.secret_token, { update_id: 2 }), "stored");
  // Preflight verifies the edge configuration end to end.
  const pre = await operatorRun(service, ["telegram", "preflight"], { config: cfg, api });
  const check = id => pre.json.checks.find(c => c.id === id);
  assert.equal(check("webhook_intake").status, "pass");
  assert.equal(check("webhook_secret").status, "pass");
  assert.equal(check("webhook_url").status, "pass");
  assert.equal(check("wake_url").status, "pass");
  assert.equal(check("webhook").status, "pass", JSON.stringify(check("webhook")));
  assert.equal(check("queue").status, "warn", "two stored updates are waiting");
  const q = await operatorRun(service, ["queue"], { config: cfg });
  assert.equal(q.json.updates, 2);
  // An edge configuration without its URL refuses before Telegram is contacted.
  const before = tg.calls.length;
  assert.equal((await operatorRun(service, ["telegram", "webhook-set", "--confirm", "spatium_fixture_bot", ...auth], { config: { ...cfg, webhookUrl: null }, api })).code, 2);
  assert.equal((await operatorRun(service, ["telegram", "webhook-set", "--confirm", "spatium_fixture_bot", "--url", "https://evil.example/telegram/webhook", ...auth], { config: cfg, api })).code, 2);
  assert.equal(tg.calls.length, before);
});

test("[PI34] fundamentals API: off by default (feature_disabled); with its flag on it serves honest coverage, no fabricated items, and surge context that never claims causality", async () => {
  const ctx = await fresh();
  const a = await consented(ctx.service, 8401);
  await withServer(ctx, async base => {
    const off = await call(base, "GET", "/api/app/v1/fundamentals/events", { token: a.token });
    assert.equal(off.status, 403);
    assert.equal(off.json.error, "feature_disabled");
    await ctx.store.setFlag("fundamentals.publication.enabled", true, "integration fixture", "test", clock);
    const cov = await call(base, "GET", "/api/app/v1/fundamentals/coverage", { token: a.token });
    assert.equal(cov.status, 200);
    assert.equal(cov.json.provisioned, true);
    assert.equal(cov.json.displayableSources, 0, "no source has display rights on a fresh database");
    assert.deepEqual(cov.json.sources.map(x => [x.sourceId, x.enabled]), [["bls-release-calendar", false], ["fed-board-monetary-policy", false]]);
    const ev = await call(base, "GET", "/api/app/v1/fundamentals/events?limit=5", { token: a.token });
    assert.equal(ev.status, 200);
    assert.deepEqual([ev.json.provisioned, ev.json.items, ev.json.nextCursor], [true, [], null]);
    assert.match(ev.json.label, /not proof/u);
    assert.equal((await call(base, "GET", "/api/app/v1/fundamentals/events?cursor=bad!", { token: a.token })).status, 400);
    assert.equal((await call(base, "GET", "/api/app/v1/fundamentals/events?asset=BTC", { token: a.token })).status, 400);
    assert.equal((await call(base, "GET", "/api/app/v1/fundamentals/events/" + SAMPLE.eventId, { token: a.token })).status, 404);
    const sx = await call(base, "GET", "/api/app/v1/surges/" + SAMPLE.surgeEventId + "/explanation", { token: a.token });
    assert.equal(sx.status, 200);
    assert.deepEqual([sx.json.investigated, sx.json.causality, sx.json.directionalImpact, sx.json.events], [false, "NOT_ESTABLISHED", "NOT_INFERRED", []]);
    // B27 asset detail: served over the real views, context visible only with fundamentals publication on.
    const asset = await call(base, "GET", "/api/app/v1/assets/BTCUSDT", { token: a.token });
    assert.equal(asset.status, 200);
    assert.deepEqual([asset.json.symbol, asset.json.surgeCount, asset.json.contextVisible, asset.json.causality, asset.json.directionalImpact, asset.json.driver.status],
      ["BTCUSDT", 0, true, "NOT_ESTABLISHED", "NOT_INFERRED", "not_checked"]);
    assert.equal((await call(base, "GET", "/api/app/v1/assets/BTCUSDT")).status, 401, "a session is required");
    assert.notEqual((await call(base, "GET", "/api/app/v1/assets/btc-usdt", { token: a.token })).status, 200, "symbols outside the pattern are refused");
    await ctx.store.setFlag("fundamentals.publication.enabled", false, "integration fixture", "test", clock);
    const noContext = await call(base, "GET", "/api/app/v1/assets/BTCUSDT", { token: a.token });
    assert.deepEqual([noContext.status, noContext.json.contextVisible, noContext.json.driver.status, noContext.json.driver.explanationEventId], [200, false, "hidden", null]);
    await ctx.store.setFlag("fundamentals.publication.enabled", true, "integration fixture", "test", clock);
    await ctx.store.setFlag("market.publication.enabled", false, "integration fixture", "test", clock);
    assert.equal((await call(base, "GET", "/api/app/v1/assets/BTCUSDT", { token: a.token })).status, 403, "asset detail needs market publication");
    assert.equal((await call(base, "GET", "/api/app/v1/surges/" + SAMPLE.surgeEventId + "/explanation", { token: a.token })).status, 403, "surge context also needs market publication");
    assert.equal((await call(base, "GET", "/api/app/v1/fundamentals/coverage", { token: a.token })).status, 200, "coverage does not");
  });
});
