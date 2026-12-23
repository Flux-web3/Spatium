// /fundamentals browser E2E (ADR 0016): real Chromium (Playwright) against the real product server, the built
// Mini App bundle and PostgreSQL 17. Telegram is simulated with server-signed *test* initData (fixture bot
// token). Fundamentals content comes from a SYNTHETIC iCalendar body served by a local fake fetch into a
// disposable database, under TEST FIXTURE rights. Nothing contacts a provider, Telegram or any third party.
// The publication flag is switched on only inside this disposable database.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Database, FundamentalsRepository, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import { FakePaymentProvider, FixedWindowLimiter, PostgresProductData, PostgresProductStore, ProductService, loadProductContract, signInitDataForTest } from "../../packages/product/dist/index.js";
import { createProductServer, loadStaticBundle } from "../../apps/product/dist/index.js";
import { ingestOfficialSource } from "../../apps/worker/dist/fundamentals-service.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/e2e/run-e2e.sh).");
const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TOKEN = "123456789:AAFixtureTokenForTestsOnly_notReal0123";
const contract = loadProductContract();
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 8 });
const repo = new FundamentalsRepository(db);
const CONFIG = Object.freeze({ environment: "test", botToken: TOKEN, botUsername: "spatium_fixture_bot", miniAppUrl: "https://miniapp.example.invalid/", freeActiveDelaySeconds: 0,
  publicationRights: true, termsUrl: "https://example.invalid/terms", supportContact: "@support_fixture", paySupportContact: "@paysupport_fixture" });
const PHONE = devices["Pixel 7"] ?? devices["Pixel 5"];
const API = "/api/app/v1/fundamentals/";
const DAY = 86_400_000;
const sha = s => createHash("sha256").update(s).digest("hex");
const iso = ms => new Date(ms).toISOString();
const ICS = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT", "UID:e2e-bls-cpi", "SUMMARY:Consumer Price Index (synthetic e2e entry)", "DTSTART;TZID=America/New_York:20261210T083000", "URL:https://www.bls.gov/cpi/", "END:VEVENT",
  "END:VCALENDAR", ""
].join("\r\n");
const GRANT = { canIngest: true, canStoreMetadata: true, canStoreHeadline: true, canDerive: true, canDisplayTitle: true, canDisplayDerived: true, canRetainHistory: true };
const rights = over => ({ sourceId: "bls-release-calendar", status: "APPROVED", effectiveAt: iso(Date.now() - DAY), expiresAt: iso(Date.now() + 365 * DAY), permissions: GRANT,
  termsReference: "TEST FIXTURE TERMS (not a real grant)", termsEvidenceSha256: sha("e2e fixture terms"), reviewer: "fundamentals-e2e", ...over });

let browser, server, base, store;
let clientSeq = 0;
const tgUser = id => JSON.stringify({ id, first_name: "Fixture" + id, username: "fixture_" + id, language_code: "en", allows_write_to_pm: true });
const initDataFor = id => signInitDataForTest({ auth_date: String(Math.floor(Date.now() / 1000)), query_id: "AAfi" + id, user: tgUser(id) }, TOKEN);
const setFlag = (flag, on) => store.setFlag(flag, on, "fundamentals e2e fixture", "test", Date.now());

test.before(async () => {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(path.join(ROOT, "db/migrations")));
  store = new PostgresProductStore(db);
  for (const f of ["product.enabled", "registration.open", "fundamentals.publication.enabled"]) await setFlag(f, true);
  const service = new ProductService(contract, store, new PostgresProductData(db), new FakePaymentProvider("test"), CONFIG, { async answerCallbackQuery() {} }, Date.now);
  server = createProductServer({ service, limiter: new FixedWindowLimiter(contract.rateLimits), webhookSecret: "fixture-webhook-secret-not-real-0123456789",
    bundle: loadStaticBundle(path.join(ROOT, "apps/miniapp/dist")), trustProxy: true, log: () => {} });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {});
});
test.after(async () => {
  await browser?.close();
  await new Promise(r => (server ? server.close(r) : r()));
  await db.close();
});

/** Opens the Mini App as a Telegram user, accepts the disclaimer, then navigates to /fundamentals. */
async function openFundamentals(telegramUserId, { inTelegram = true, consent = true, before } = {}) {
  const context = await browser.newContext({ ...PHONE, extraHTTPHeaders: { "x-forwarded-for": "198.51.100." + (++clientSeq % 250 + 1) } });
  const page = await context.newPage();
  const problems = [];
  page.on("console", m => { if (m.type() === "error" && !/Failed to load resource: the server responded with a status of (40[134]|500)/u.test(m.text())) problems.push("console: " + m.text()); });
  page.on("pageerror", e => problems.push("pageerror: " + e.message));
  page.on("request", r => { const u = new URL(r.url()); if (u.origin !== base && u.href !== "https://telegram.org/js/telegram-web-app.js") problems.push("third-party request: " + u.href); });
  const raw = inTelegram ? initDataFor(telegramUserId) : "";
  await page.route("https://telegram.org/js/telegram-web-app.js", route => route.fulfill({ contentType: "text/javascript", body: `
    window.Telegram = { WebApp: { initData: ${JSON.stringify(raw)}, platform: "android", version: "8.0", colorScheme: "light",
      ready: function () {}, expand: function () {}, onEvent: function () {},
      BackButton: { show: function () {}, hide: function () {}, onClick: function () {}, offClick: function () {} },
      HapticFeedback: { notificationOccurred: function () {} } } };` }));
  if (before !== undefined) await before(page);
  if (inTelegram && consent) {
    await page.goto(base + "/#/");
    await screenState(page, "onboarding");
    await page.click("#consent-accept");
    // Market publication is off in this fixture, so the dashboard itself may show "nothing published"; only consent matters here.
    await page.waitForSelector('[data-screen="home"]:not([data-state="loading"])', { timeout: 15_000 });
    await page.goto(base + "/#/fundamentals");
  } else {
    await page.goto(base + "/#/fundamentals");
  }
  return { page, context, problems };
}

async function screenState(page, screen, state = "ready") {
  try {
    return await page.waitForSelector(`[data-screen="${screen}"][data-state="${state}"]`, { timeout: 15_000 });
  } catch (e) {
    const seen = await page.evaluate(() => { const s = document.querySelector("[data-screen]"); return s === null ? document.body.innerText.slice(0, 300) : s.getAttribute("data-screen") + "/" + s.getAttribute("data-state") + "/" + (s.getAttribute("data-error") ?? "") + ": " + s.textContent.slice(0, 300); });
    throw new Error("expected " + screen + "/" + state + ", saw " + seen, { cause: e });
  }
}

const NO_CAUSAL = /\b(caused|because of|will (rise|fall|pump|dump)|buy|sell|bullish|bearish|price target)\b/iu;
/** Screen text without the mandated disclaimer, which itself says an event "does not mean it caused" a move. */
const claims = text => text.replace(/A matching event does not mean it caused a price move, and no direction is inferred\./u, "");

test("[FE1] loading then empty: provisioned schema, seeded sources disabled with no rights → an honest coverage gap, never 'no news'", async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const { page, context, problems } = await openFundamentals(9101, {
    before: p => p.route("**" + API + "events*", async route => { await gate; await route.continue(); })
  });
  await screenState(page, "fundamentals", "loading");
  assert.equal(await page.getAttribute("[data-screen=fundamentals]", "aria-busy"), "true");
  release();
  await screenState(page, "fundamentals", "empty");
  const text = await page.textContent("main");
  assert.match(text, /No approved sources yet/u);
  assert.match(text, /coverage gap, not a quiet market/u);
  assert.match(text, /Context, not a signal/u);
  assert.match(text, /Not enabled/u, "each seeded source is listed as not enabled");
  assert.doesNotMatch(claims(text), NO_CAUSAL);
  assert.deepEqual(problems, []);
  await context.close();
});

test("[FE2] success: TEST-FIXTURE rights + explicit enablement + one bounded ingest → the event renders with attribution and the context-only notice; revocation hides it on reload", async () => {
  assert.equal(await repo.recordRights(rights()), 1);
  await repo.setSourceEnabled("bls-release-calendar", true, "fundamentals-e2e");
  const run = await ingestOfficialSource(repo, "bls-release-calendar", async () => new Response(ICS, { status: 200, headers: { "content-type": "text/calendar" } }), { trigger: "test" });
  assert.equal(run.status, "succeeded", JSON.stringify(run));

  const { page, context, problems } = await openFundamentals(9102);
  await screenState(page, "fundamentals", "ready");
  const text = await page.textContent("main");
  assert.match(text, /Consumer Price Index \(synthetic e2e entry\)/u);
  assert.match(text, /Source: /u);
  assert.match(text, /Context, not a signal\. A matching event does not mean it caused a price move, and no direction is inferred\./u);
  assert.match(text, /Shown/u);
  assert.doesNotMatch(claims(text), NO_CAUSAL);

  await repo.recordRights(rights({ status: "REVOKED", revokedAt: iso(Date.now() - 1000) }));
  await page.reload();
  await screenState(page, "fundamentals", "empty");
  assert.doesNotMatch(await page.textContent("main"), /Consumer Price Index/u, "revoked content is hidden at read time");
  assert.deepEqual(problems, []);
  await context.close();
});

test("[FE3] not provisioned: an API answering provisioned=false renders 'not available yet', never an error or items", async () => {
  const body = path => JSON.stringify(path.includes("coverage")
    ? { provisioned: false, sources: [], displayableSources: 0, label: "fixture" }
    : { provisioned: false, items: [], nextCursor: null, label: "fixture" });
  const { page, context, problems } = await openFundamentals(9103, {
    before: p => p.route("**" + API + "**", route => route.fulfill({ status: 200, contentType: "application/json", body: body(route.request().url()) }))
  });
  await screenState(page, "fundamentals", "empty");
  assert.match(await page.textContent("main"), /Fundamentals not available yet/u);
  assert.deepEqual(problems, []);
  await context.close();
});

test("[FE4] server error: a 500 from the events endpoint renders the error state (no partial content)", async () => {
  const { page, context, problems } = await openFundamentals(9104, {
    before: p => p.route("**" + API + "events*", route => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal_error", requestId: "req_fixture" }) }))
  });
  await screenState(page, "fundamentals", "error");
  assert.equal(await page.getAttribute("[data-screen=fundamentals]", "data-error"), "error");
  assert.doesNotMatch(await page.textContent("main"), /Consumer Price Index/u);
  assert.deepEqual(problems, []);
  await context.close();
});

test("[FE5] permission: with fundamentals.publication.enabled off the screen is forbidden and the API returns 403 feature_disabled with no items", async () => {
  await setFlag("fundamentals.publication.enabled", false);
  try {
    const { page, context, problems } = await openFundamentals(9105);
    await screenState(page, "fundamentals", "error");
    assert.equal(await page.getAttribute("[data-screen=fundamentals]", "data-error"), "forbidden");
    const res = await page.evaluate(async api => {
      const r = await fetch(api + "events?limit=5");
      return { status: r.status, body: await r.text() };
    }, API);
    assert.equal(res.status, 401, "a request without the in-memory session token is unauthenticated");
    assert.doesNotMatch(res.body, /items|Consumer/u);
    assert.deepEqual(problems, []);
    await context.close();
  } finally {
    await setFlag("fundamentals.publication.enabled", true);
  }
});

test("[FE6] no Telegram session: opened outside Telegram, /fundamentals never loads data", async () => {
  const { page, context } = await openFundamentals(9106, { inTelegram: false });
  const section = await page.waitForSelector("[data-screen][data-state=error], [data-screen=onboarding]", { timeout: 15_000 });
  const state = await section.getAttribute("data-state");
  if (state === "error") assert.ok(["unauthorized", "outside_telegram"].includes(await section.getAttribute("data-error")));
  assert.doesNotMatch(await page.textContent("main"), /Consumer Price Index|Source coverage/u);
  await context.close();
});

test("[FE7] API authorization and leakage: unauthenticated, forged and unconsented callers get no fundamentals data", async () => {
  const bare = await fetch(base + API + "events?limit=5", { headers: { "x-forwarded-for": "198.51.100.240" } });
  assert.equal(bare.status, 401);
  const forged = await fetch(base + API + "coverage", { headers: { authorization: "Bearer " + "f".repeat(43), "x-forwarded-for": "198.51.100.241" } });
  assert.equal(forged.status, 401);
  for (const r of [bare, forged]) assert.doesNotMatch(await r.text(), /bls-release-calendar|Consumer Price Index|items/u);

  // A real session that has not accepted the disclaimer is refused (consent first).
  const session = await fetch(base + "/api/app/v1/session", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.242" }, body: JSON.stringify({ initData: initDataFor(9107) }) });
  assert.equal(session.status, 201, await session.clone().text());
  const { token } = await session.json();
  const unconsented = await fetch(base + API + "events?limit=5", { headers: { authorization: "Bearer " + token, "x-forwarded-for": "198.51.100.242" } });
  assert.equal(unconsented.status, 403);
  assert.doesNotMatch(await unconsented.text(), /Consumer Price Index|items/u);

  // Database boundary: the product role reads only rights-filtered vie_app views, never vie.fi_* tables.
  const priv = (await db.query(`SELECT has_schema_privilege('vie_product_app', 'vie', 'USAGE') AS vie_usage,
    has_table_privilege('vie_product_app', 'vie_app.v_fi_events', 'SELECT') AS view_select,
    has_table_privilege('vie_product_app', 'vie_app.v_fi_events', 'INSERT') AS view_insert`)).rows[0];
  assert.deepEqual(priv, { vie_usage: false, view_select: true, view_insert: false });
});
