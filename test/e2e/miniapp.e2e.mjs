// VIE-009 SPATIUM Mini App end-to-end: real Chromium (Playwright) against the real product server,
// the built Mini App bundle and PostgreSQL 17. Telegram is simulated: telegram-web-app.js is replaced
// by a stub that exposes server-signed *test* initData (fixture bot token, never valid), and Stars
// payments are completed by sending pre_checkout_query / successful_payment updates through the
// authenticated webhook, exactly as Telegram would. Data is a test_demo publication of synthetic
// records labelled FIXTURE, NOT EVIDENCE. Nothing contacts Telegram or any third party.
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Database, PublicationRepository, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import { FakePaymentProvider, FixedWindowLimiter, PostgresProductData, PostgresProductStore, ProductService, loadProductContract, signInitDataForTest } from "../../packages/product/dist/index.js";
import { createProductServer, loadStaticBundle, processUpdates } from "../../apps/product/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/e2e/run-e2e.sh).");
const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TOKEN = "123456789:AAFixtureTokenForTestsOnly_notReal0123";
const WEBHOOK_SECRET = "fixture-webhook-secret-not-real-0123456789";
const LABEL = "SHADOW / SIMULATED — FIXTURE, NOT EVIDENCE";
const contract = loadProductContract();
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 8 });
const CONFIG = Object.freeze({ environment: "test", botToken: TOKEN, botUsername: "spatium_fixture_bot", miniAppUrl: "https://miniapp.example.invalid/", freeActiveDelaySeconds: 0,
  publicationRights: true, termsUrl: "https://example.invalid/terms", supportContact: "@support_fixture", paySupportContact: "@paysupport_fixture" });
const FLAGS = ["product.enabled", "registration.open", "market.publication.enabled", "signals.publication.enabled", "performance.publication.enabled", "telegram.delivery.enabled", "payments.enabled", "commercial.automation.enabled"];
const PHONE = devices["Pixel 7"] ?? devices["Pixel 5"];

let browser, server, base, service, store;
/** Optional visual evidence: set VIE_E2E_SCREENSHOTS=<dir> to save phone-sized screenshots of key screens. */
const SHOTS = process.env.VIE_E2E_SCREENSHOTS ?? null;
const shot = async (page, name) => { if (SHOTS !== null) await page.screenshot({ path: path.join(SHOTS, name + ".png"), fullPage: true }); };
let updateId = 1000;
// The production limits stay in force; each simulated device is a distinct client address (as seen behind the reverse proxy).
let clientSeq = 0;
const clientHeaders = () => ({ "x-forwarded-for": "198.51.100." + (++clientSeq % 250 + 1) });

function signal(i, state, issuedAtMs) {
  const resolved = !["qualified", "active"].includes(state);
  return { publicId: "sg_" + String(i).padStart(24, "0"), recordClass: "forward_shadow", dataClass: "synthetic", label: LABEL, strategyId: "fixture_strategy", strategyVersion: "0.0.0-fixture",
    configHashPrefix: "fixture0", venue: i % 2 === 0 ? "binance" : "bybit", productType: i % 3 === 0 ? "linear_perpetual" : "spot", symbol: ["BTCUSDT", "ETHUSDT", "SOLUSDT"][i % 3], timeframe: "1h",
    direction: "long", issuedAt: new Date(issuedAtMs).toISOString(), entryReferencePrice: "100.00", initialStopPrice: "95.00", lifecycleState: state, outcome: resolved ? (state === "stopped" ? "loss" : "win") : "open",
    exitReason: resolved ? state : null, entryAt: new Date(issuedAtMs + 60_000).toISOString(), exitAt: resolved ? new Date(issuedAtMs + 3_600_000).toISOString() : null, holdingHours: resolved ? 1 : null,
    grossReturn: resolved ? "0.0100" : null, netReturn: resolved ? "0.0080" : null, netCompleteness: "complete", rMultiple: resolved ? "0.5" : null, maxFavorableExcursion: null, maxAdverseExcursion: null,
    unrealizedGrossReturn: null, fundingStatus: "not_applicable", fillModel: "next_open", flags: [], asOf: new Date().toISOString() };
}
function snapshot(kind, label, startMs) {
  return { snapshotPublicId: "rp_" + "c".repeat(24), label: LABEL, dataClass: "synthetic", periodKind: kind, periodLabel: label, periodStart: new Date(startMs).toISOString(), periodEnd: new Date(startMs + 86_400_000).toISOString(),
    cutoff: new Date(startMs + 86_400_000).toISOString(), partial: false, revision: 1, generatedAt: new Date().toISOString(), funnel: null,
    independent: { completed: 2, open: 2, wins: 1, losses: 1, breakeven: 0, winRate: "0.5", netReturnSum: "0.016", netCompleteness: "complete", sampleAdequacy: "insufficient" },
    portfolio: null, limitations: ["fixture"], sampleAdequacy: "insufficient", versions: {}, contentHash: "e".repeat(64) };
}

test.before(async () => {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(path.join(ROOT, "db/migrations")));
  const now = Date.now();
  await new PublicationRepository(db).publish({ mode: "test_demo", asOfMs: now, createdBy: "miniapp-e2e", methodology: { fixture: true, note: "test_demo fixture publication; not evidence" },
    signals: [signal(1, "active", now - 10 * 60_000), signal(2, "qualified", now - 20 * 60_000), signal(3, "exited", now - 5 * 3_600_000), signal(4, "stopped", now - 6 * 3_600_000)],
    snapshots: [{ record: snapshot("daily", new Date(now - 86_400_000).toISOString().slice(0, 10), now - 86_400_000), sourceSnapshotId: "fixture" }] });
  store = new PostgresProductStore(db);
  for (const f of FLAGS) await store.setFlag(f, true, "e2e fixture", "test", now);
  service = new ProductService(contract, store, new PostgresProductData(db), new FakePaymentProvider("test"), CONFIG, { async answerCallbackQuery() {} }, Date.now);
  server = createProductServer({ service, limiter: new FixedWindowLimiter(contract.rateLimits), webhookSecret: WEBHOOK_SECRET, bundle: loadStaticBundle(path.join(ROOT, "apps/miniapp/dist")), trustProxy: true, log: () => {} });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {});
});
test.after(async () => {
  await browser?.close();
  await new Promise(r => (server ? server.close(r) : r()));
  await db.close();
});

const tgUser = id => JSON.stringify({ id, first_name: "Fixture" + id, username: "fixture_" + id, language_code: "en", allows_write_to_pm: true });
const initDataFor = (id, extra = {}) => signInitDataForTest({ auth_date: String(Math.floor(Date.now() / 1000)), query_id: "AAe2e" + id, user: tgUser(id), ...extra }, TOKEN);

async function webhook(update) {
  const r = await fetch(base + "/telegram/webhook", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": WEBHOOK_SECRET }, body: JSON.stringify(update) });
  assert.equal(r.status, 200);
  await processUpdates(service, () => {});
}

/** Simulate Telegram completing a Stars payment for the invoice link the server created. */
async function telegramPays(telegramUserId, invoiceUrl) {
  const orderId = /\$fake_invoice_(ord_[0-9a-f]{32})$/u.exec(invoiceUrl)?.[1];
  assert.ok(orderId, "invoice url " + invoiceUrl);
  const order = (await db.query("SELECT amount_stars FROM vie_app.payment_orders WHERE order_id = $1", [orderId])).rows[0];
  const from = { id: telegramUserId, is_bot: false, first_name: "Fixture" + telegramUserId };
  await webhook({ update_id: ++updateId, pre_checkout_query: { id: "pcq_" + updateId, from, currency: "XTR", total_amount: order.amount_stars, invoice_payload: orderId } });
  await webhook({ update_id: ++updateId, message: { message_id: updateId, date: Math.floor(Date.now() / 1000), chat: { id: telegramUserId, type: "private" }, from,
    successful_payment: { currency: "XTR", total_amount: order.amount_stars, invoice_payload: orderId, telegram_payment_charge_id: "e2e_charge_" + updateId, provider_payment_charge_id: "" } } });
}

/** A phone-sized page inside a simulated Telegram client. Fails the test on CSP violations, page errors or third-party requests. */
async function openApp(telegramUserId, { hash = "#/", colorScheme = "light", inTelegram = true, startParam = null } = {}) {
  const context = await browser.newContext({ ...PHONE, colorScheme, extraHTTPHeaders: clientHeaders() });
  const page = await context.newPage();
  const problems = [];
  // Expected API refusals (401/403/404) are logged by Chromium as resource errors; the UI assertions cover them. Anything else is a problem.
  page.on("console", m => { if (m.type() === "error" && !/Failed to load resource: the server responded with a status of 40[134]/u.test(m.text())) problems.push("console: " + m.text()); });
  page.on("pageerror", e => problems.push("pageerror: " + e.message));
  page.on("request", r => { const u = new URL(r.url()); if (u.origin !== base && u.href !== "https://telegram.org/js/telegram-web-app.js") problems.push("third-party request: " + u.href); });
  const raw = inTelegram ? initDataFor(telegramUserId, startParam === null ? {} : { start_param: startParam }) : "";
  await page.exposeFunction("__e2ePay", async invoiceUrl => { await telegramPays(telegramUserId, invoiceUrl); return "paid"; });
  await page.route("https://telegram.org/js/telegram-web-app.js", route => route.fulfill({ contentType: "text/javascript", body: `
    (function () {
      var back = [];
      window.__backVisible = false;
      window.Telegram = { WebApp: {
        initData: ${JSON.stringify(raw)}, platform: "android", version: "8.0", colorScheme: ${JSON.stringify(colorScheme)},
        ready: function () {}, expand: function () {}, onEvent: function () {},
        BackButton: { show: function () { window.__backVisible = true; }, hide: function () { window.__backVisible = false; }, onClick: function (f) { back.push(f); }, offClick: function (f) { back = back.filter(function (x) { return x !== f; }); } },
        HapticFeedback: { notificationOccurred: function () {} },
        openInvoice: function (url, cb) { window.__invoiceUrl = url; window.__ePay(url).then(function (s) { cb(s); }); }
      } };
      window.__ePay = function (u) { return window.__e2ePay(u); };
      window.__pressBack = function () { back.forEach(function (f) { f(); }); };
    })();` }));
  await page.goto(base + "/" + hash);
  return { page, context, problems };
}

async function screenState(page, screen, state = "ready") {
  try {
    return await page.waitForSelector(`[data-screen="${screen}"][data-state="${state}"]`, { timeout: 15_000 });
  } catch (e) {
    const seen = await page.evaluate(() => { const s = document.querySelector("[data-screen]"); return s === null ? document.body.innerText.slice(0, 300) : s.getAttribute("data-screen") + "/" + s.getAttribute("data-state") + "/" + (s.getAttribute("data-error") ?? "") + " @" + location.hash + ": " + s.textContent.slice(0, 300); });
    throw new Error("expected " + screen + "/" + state + ", saw " + seen, { cause: e });
  }
}

/** WCAG 2.x contrast ratio of an element's text against the nearest opaque background. */
async function contrastOf(page, selector) {
  return page.evaluate(sel => {
    const parse = c => { const m = c.match(/rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)/); return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null; };
    const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const el = document.querySelector(sel);
    if (!el) return null;
    const fg = parse(getComputedStyle(el).color);
    let n = el, bg = null;
    while (n && n instanceof Element) { const c = parse(getComputedStyle(n).backgroundColor); if (c && c[3] >= 0.99) { bg = c; break; } n = n.parentElement; }
    bg = bg ?? parse(getComputedStyle(document.documentElement).backgroundColor) ?? [255, 255, 255, 1];
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  }, selector);
}

test("[E1] first launch: disclaimer consent, dashboard, signal explorer, signal detail with lifecycle; Telegram BackButton tracks navigation", async () => {
  const { page, context, problems } = await openApp(7001);
  await screenState(page, "onboarding");
  await shot(page, "01-onboarding");
  assert.match(await page.textContent("main"), /SHADOW \/ SIMULATED/u);
  assert.equal(await page.locator(".tabbar").count(), 0, "no navigation before consent");
  await page.click("#consent-accept");
  await screenState(page, "home");
  assert.equal(await page.textContent("[data-metric=active-count]"), "2", "Free registrants see current active/qualified signals without a delay");
  assert.doesNotMatch(await page.textContent("main"), /active signals appear after a delay/u);
  await page.click(".tabbar-item:has-text('Signals')");
  await screenState(page, "signals");
  await page.click("#tab-history");
  await page.waitForSelector("#tab-history[aria-selected=true]");
  await screenState(page, "signals");
  assert.equal(await page.locator("[data-signal]").count(), 2, "history lists resolved signals (exited, stopped)");
  await shot(page, "03-signals-history");
  await page.click("[data-signal=sg_000000000000000000000003]");
  await screenState(page, "signal_detail");
  await shot(page, "04-signal-detail");
  const text = await page.textContent("main");
  assert.match(text, /Hypothetical outcome/u);
  assert.match(text, /Not financial advice/u);
  assert.match(text, new RegExp(LABEL.replace(/[/]/gu, "\\/")));
  assert.equal(await page.evaluate(() => window.__backVisible), true);
  await page.evaluate(() => window.__pressBack());
  await screenState(page, "signals");
  assert.equal(await page.evaluate(() => location.hash.includes("tgWebAppData")), false);
  assert.deepEqual(problems, []);
  await context.close();
});

test("[E2] free user: analytics breakdowns are already available; a Pro trial does not change feature access", async () => {
  const { page, context, problems } = await openApp(7002, { hash: "#/welcome" });
  await page.click("#consent-accept");
  await screenState(page, "home");
  await page.goto(base + "/#/performance");
  await screenState(page, "performance");
  assert.doesNotMatch(await page.textContent("main"), /Breakdowns are part of SPATIUM Pro/u);
  assert.match(await page.textContent("main"), /Breakdown|Venue|Strategy|Instrument/u);
  await shot(page, "05-performance-free");
  await page.click(".tabbar-item:has-text('Account')");
  await screenState(page, "profile_access");
  await page.click("#trial-start");
  await page.waitForSelector(".toast:has-text('trial has started')");
  await screenState(page, "profile_access");
  assert.match(await page.textContent("main"), /Access\s*Pro/u);
  assert.match(await page.textContent("main"), /Trial\s*Active until/u);
  await page.click(".tabbar-item:has-text('Performance')");
  await screenState(page, "performance");
  assert.doesNotMatch(await page.textContent("main"), /Breakdowns are part of SPATIUM Pro/u);
  assert.match(await page.textContent("main"), /Breakdown|Venue|Strategy|Instrument/u);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie_app.entitlement_grants g JOIN vie_app.users u USING (user_id) JOIN vie_app.telegram_identities t USING (user_id) WHERE t.telegram_user_id = 7002 AND g.kind = 'trial'")).rows[0].n, 1);
  assert.deepEqual(problems, []);
  await context.close();
});

test("[E3] one-time Stars purchase: disclosure before invoice, Telegram payment via webhook, Pro granted once; recurring and annual not offered", async () => {
  const { page, context, problems } = await openApp(7003, { hash: "#/welcome", startParam: "plan" });
  await page.click("#consent-accept");
  await screenState(page, "home");
  await page.goto(base + "/#/account");
  await screenState(page, "profile_access");
  assert.match(await page.textContent("#recurring-note"), /Recurring subscriptions are not offered/u);
  assert.deepEqual(await page.$$eval("[data-plan]", els => els.map(e => e.getAttribute("data-plan"))), ["quarterly"]);
  assert.equal(await db.query("SELECT count(*)::int AS n FROM vie_app.payment_orders").then(r => r.rows[0].n), 0);
  await page.click("[data-plan=quarterly]");
  await page.waitForSelector("#pay-disclosure");
  await shot(page, "06-purchase-disclosure");
  assert.match(await page.textContent("#pay-disclosure"), /One-time payment of 7,500 Stars for 3 months.*does not renew automatically/su);
  assert.equal(await db.query("SELECT count(*)::int AS n FROM vie_app.payment_orders").then(r => r.rows[0].n), 0, "no invoice before confirmation");
  await page.click("#pay-confirm");
  await page.waitForFunction(() => typeof window.__invoiceUrl === "string");
  await screenState(page, "profile_access");
  await page.waitForFunction(() => /Access\s*Pro/u.test(document.querySelector("main")?.textContent ?? ""), null, { timeout: 15_000 });
  const rows = (await db.query("SELECT o.state, o.amount_stars, o.plan_id, (SELECT count(*)::int FROM vie_app.entitlement_grants g WHERE g.order_id = o.order_id) AS grants FROM vie_app.payment_orders o")).rows;
  assert.deepEqual(rows, [{ state: "paid", amount_stars: 7500, plan_id: "quarterly", grants: 1 }]);
  assert.match(await page.textContent("main"), /Payments[\s\S]*quarterly · 7,500 Stars[\s\S]*paid/u);
  assert.deepEqual(problems, []);
  await context.close();
});

test("[E4] offline and recovery: a lost connection shows the offline state; retry recovers without reloading the app", async () => {
  const { page, context, problems } = await openApp(7004, { hash: "#/welcome" });
  await page.click("#consent-accept");
  await screenState(page, "home");
  await context.setOffline(true);
  await page.click(".tabbar-item:has-text('Reports')");
  await screenState(page, "reports", "offline");
  assert.match(await page.textContent("main"), /You are offline/u);
  // Coming back online re-runs the screen by itself (window "online" event).
  await context.setOffline(false);
  await screenState(page, "reports");
  assert.match(await page.textContent("main"), /Daily/u);
  // A request lost in flight (connection drop while online) shows the offline state with a working retry.
  await page.route("**/api/app/v1/performance/**", route => route.abort("internetdisconnected"));
  await page.click(".tabbar-item:has-text('Performance')");
  await screenState(page, "performance", "offline");
  await page.unroute("**/api/app/v1/performance/**");
  await page.click("button:has-text('Try again')");
  await screenState(page, "performance");
  assert.deepEqual(problems.filter(p => !/ERR_INTERNET_DISCONNECTED|Failed to load resource/u.test(p)), []);
  await context.close();
});

test("[E5] outside Telegram, tampered or stale initData: no session and nothing loaded", async () => {
  const outside = await openApp(7005, { inTelegram: false });
  await outside.page.waitForSelector("[data-error=outside_telegram]");
  assert.equal(await outside.page.locator(".tabbar").count(), 0);
  await outside.context.close();
  const ctx = await browser.newContext({ ...PHONE, extraHTTPHeaders: clientHeaders() });
  const page = await ctx.newPage();
  const stale = signInitDataForTest({ auth_date: String(Math.floor(Date.now() / 1000) - 3600), query_id: "AAstale", user: tgUser(7006) }, TOKEN);
  const tampered = initDataFor(7006).replace(/hash=([0-9a-f])/u, (_, c) => "hash=" + (c === "0" ? "1" : "0"));
  for (const raw of [stale, tampered]) {
    await page.route("https://telegram.org/js/telegram-web-app.js", route => route.fulfill({ contentType: "text/javascript", body: "window.Telegram={WebApp:{initData:" + JSON.stringify(raw) + ",ready(){},expand(){},onEvent(){}}};" }));
    await page.goto(base + "/#/");
    await page.waitForSelector("[data-screen=boot][data-error=unauthorized]");
    await page.unroute("https://telegram.org/js/telegram-web-app.js");
  }
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie_app.telegram_identities WHERE telegram_user_id = 7006")).rows[0].n, 0);
  await ctx.close();
});

test("[E6] AC-UI-02 (automated part): light and dark themes keep body text, labels and buttons at WCAG AA contrast; content clears the bottom navigation", async () => {
  for (const scheme of ["light", "dark"]) {
    const { page, context, problems } = await openApp(7007, { hash: "#/", colorScheme: scheme });
    await page.waitForSelector('[data-state="ready"]');
    if (await page.locator("#consent-accept").count() > 0) await page.click("#consent-accept");
    await screenState(page, "home");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.scheme), scheme);
    await shot(page, "02-home-" + scheme);
    for (const sel of ["main p", ".shadow-label", ".tile-k", ".tabbar-item", ".tabbar-item.active", ".muted"]) {
      const ratio = await contrastOf(page, sel);
      assert.ok(ratio !== null && ratio >= 4.5, scheme + " " + sel + " contrast " + ratio);
    }
    const overlap = await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
      const nav = document.querySelector(".tabbar").getBoundingClientRect();
      const last = [...document.querySelectorAll("main *")].filter(e => e.getBoundingClientRect().height > 0).at(-1).getBoundingClientRect();
      return last.bottom > nav.top + 1;
    });
    assert.equal(overlap, false, scheme + ": last content element is hidden under the tab bar");
    assert.deepEqual(problems, []);
    await context.close();
  }
});

test("[E7] admin lives on the admin website: staff see no admin screen in the Mini App; a suspension made there ends the user's Mini App session", async () => {
  const victim = await openApp(7008, { hash: "#/welcome" });
  await victim.page.click("#consent-accept");
  await screenState(victim.page, "home");
  const staff = await openApp(7009, { hash: "#/welcome" });
  await staff.page.click("#consent-accept");
  await screenState(staff.page, "home");
  const staffUserId = (await db.query("SELECT user_id FROM vie_app.telegram_identities WHERE telegram_user_id = 7009")).rows[0].user_id;
  await store.setRole(staffUserId, "admin", true, "e2e fixture", Date.now());
  await staff.context.close();
  const staff2 = await openApp(7009, { hash: "#/admin" });
  await screenState(staff2.page, "home");
  assert.equal(await staff2.page.locator(".more-item:has-text('Admin')").count(), 0);
  // The admin website calls the same service; a fresh website sign-in is the recent sign-in.
  const victimId = (await db.query("SELECT user_id FROM vie_app.telegram_identities WHERE telegram_user_id = 7008")).rows[0].user_id;
  await service.adminSetStatus({ user: await store.loadUser(staffUserId), recentSignIn: true }, victimId, "suspended", "e2e fixture suspension", "e2e-req");
  assert.equal((await db.query("SELECT status FROM vie_app.users WHERE user_id = $1", [victimId])).rows[0].status, "suspended");
  await victim.page.click(".tabbar-item:has-text('Reports')");
  await screenState(victim.page, "reports", "error");
  assert.match(await victim.page.textContent("main"), /Account suspended|Session ended/u);
  assert.deepEqual([...victim.problems, ...staff2.problems].filter(p => !/status of 40[13]/u.test(p)), []);
  await victim.context.close();
  await staff2.context.close();
});

test("[E8] startapp deep link opens the requested screen; static assets are immutable-cached and the page carries the Mini App CSP", async () => {
  const { page, context, problems } = await openApp(7001, { startParam: "sg_000000000000000000000003" });
  await screenState(page, "signal_detail");
  const res = await fetch(base + "/");
  const csp = res.headers.get("content-security-policy");
  assert.match(csp, /script-src 'self' https:\/\/telegram\.org/u);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/u);
  const asset = (await res.text()).match(/assets\/[0-9a-f]{12}\/main\.js/u)[0];
  const a = await fetch(base + "/" + asset);
  assert.equal(a.status, 200);
  assert.match(a.headers.get("cache-control"), /immutable/u);
  assert.equal((await fetch(base + "/assets/../package.json")).status, 404);
  assert.deepEqual(problems, []);
  await context.close();
});

test("[E9] Build 20 volume dashboard: empty state is honest; a public surge on two venues renders as one group; its explanation never claims a cause", async () => {
  const { page, context, problems } = await openApp(7002, { startParam: "surges" });
  await screenState(page, "surges", "empty");
  assert.match(await page.textContent("main"), /No public surges in the last 48 hours/u);
  // Synthetic surges (FIXTURE, NOT EVIDENCE) on two venues for one pair and interval, via the scanner tables.
  const ids = [];
  for (const venue of ["binance", "bybit"]) {
    const marketId = (await db.query("INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ($1, 'spot', 'EEFIXUSDT', 'EEFIX') RETURNING market_id", [venue])).rows[0].market_id;
    ids.push((await db.query(`INSERT INTO vie.volume_surge_events (market_id, venue, product_type, symbol, window_start, window_end, window_turnover, baseline_turnover,
        multiple, severity, price_open, price_close, price_change_pct, baseline_days, settings, detected_at)
      VALUES ($1, $2, 'spot', 'EEFIXUSDT', now() - interval '10 minutes', now() - interval '5 minutes', 600, 100, $3, 'high', 1, 1.01, 1, 7, '{}'::jsonb, now() - interval '4 minutes')
      RETURNING event_id::text`, [marketId, venue, venue === "binance" ? 6 : 5])).rows[0].event_id);
  }
  const publicAudience = (await db.query("SELECT vie.market_alert_audience('binance', 'spot', now()) = 'public' AND vie.market_alert_audience('bybit', 'spot', now()) = 'public' AS ok")).rows[0].ok;
  await page.evaluate(() => { location.hash = "#/"; });
  await screenState(page, "home");
  await page.evaluate(() => { location.hash = "#/surges"; });
  assert.equal(publicAudience, true, "the replay database classifies Binance and Bybit spot as public market data");
  await screenState(page, "surges", "ready");
  const text = await page.textContent("main");
  assert.equal((text.match(/EEFIXUSDT/gu) ?? []).length, 1, "two venues, one group");
  assert.match(text, /Binance 6\.0× · Bybit 5\.0×/u);
  assert.match(text, /not signals/u);
  assert.doesNotMatch(text, /no news|caused by/iu);
  // Fundamental context is not enabled in this fixture: no context label and no explanation button are offered.
  assert.doesNotMatch(text, /driver established|context available/iu);
  assert.equal(await page.$$eval("main button", bs => bs.filter(b => b.textContent === "Explanation").length), 0);
  assert.ok(ids.length === 2);
  assert.deepEqual(problems, []);
  await context.close();
});
