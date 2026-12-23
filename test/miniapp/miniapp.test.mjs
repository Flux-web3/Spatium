import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { ApiClient } from "../../apps/miniapp/build/api.js";
import { failureMessage, runScreen, stateView } from "../../apps/miniapp/build/app.js";
import { SCREEN_ROUTES, parseRoute, routeForStartParam, routePath } from "../../apps/miniapp/build/router.js";
import { SCREENS } from "../../apps/miniapp/build/screens.js";
import { fatal, shell } from "../../apps/miniapp/build/shell.js";
import { bridgeFrom, startParamOf } from "../../apps/miniapp/build/telegram.js";
import { escapeHtml, findAll, h, renderToString, safeUrl, textOf } from "../../apps/miniapp/build/vdom.js";
import { ACCESS, DEFAULT_PREFERENCES, ME, PLANS, fakeFetch, makeCtx, routes } from "./fixtures.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const contract = JSON.parse(readFileSync(path.join(ROOT, "config/spatium-product-contract.v1.json"), "utf8"));
const SAMPLE_PARAMS = { signal_detail: { publicId: "sg_" + "3".padStart(24, "0") }, surge_detail: { surgeEventId: "00000000-0000-4000-8000-0000000000a1" }, asset_detail: { symbol: "SOLUSDT" } };
const routeFor = id => {
  const p = SCREEN_ROUTES[id].replace(":publicId", SAMPLE_PARAMS.signal_detail.publicId).replace(":surgeEventId", SAMPLE_PARAMS.surge_detail.surgeEventId).replace(":symbol", SAMPLE_PARAMS.asset_detail.symbol);
  return parseRoute("#" + p);
};

test("[M01] the 15 contract screens are implemented with the contract's routes and states (the admin panel is a separate website since Stage 12)", () => {
  assert.equal(contract.screens.length, 15);
  assert.equal(SCREENS.admin, undefined);
  for (const s of contract.screens) {
    assert.ok(SCREENS[s.id] !== undefined, "screen " + s.id);
    assert.equal(SCREEN_ROUTES[s.id], s.route, s.id + " route");
    assert.deepEqual(s.states, ["loading", "ready", "empty", "error", "offline"]);
    const r = routeFor(s.id);
    assert.equal(r.screen, s.id, s.route + " parses to " + s.id);
  }
  assert.deepEqual(Object.keys(SCREENS).sort(), contract.screens.map(s => s.id).sort());
});

test("[M02] routing: Telegram launch parameters after '?' are ignored; invalid ids and unknown paths fall back safely; startapp map", () => {
  assert.equal(routePath("#/signals?tgWebAppData=user%3D1&tgWebAppVersion=8.0"), "/signals");
  assert.equal(routePath("#tgWebAppData=abc"), "/");
  assert.equal(routePath(""), "/");
  assert.equal(parseRoute("#/signals/sg_" + "a".repeat(24)).screen, "signal_detail");
  assert.equal(parseRoute("#/signals/../../admin").screen, "home");
  assert.equal(parseRoute("#/signals/sg_XYZ").screen, "home");
  assert.equal(parseRoute("#/reports/month/2027-01").params.label, "2027-01");
  assert.equal(parseRoute("#/reports/bogus").screen, "home");
  assert.equal(parseRoute("#/admin").screen, "home", "the Mini App has no admin screen");
  assert.equal(parseRoute("#/admin/users/usr_" + "0".repeat(24)).screen, "home");
  assert.equal(parseRoute("#/javascript:alert(1)").screen, "home");
  assert.equal(routeForStartParam("signals"), "/signals");
  assert.equal(routeForStartParam("plan"), "/account");
  assert.equal(routeForStartParam("sg_" + "b".repeat(24)), "/signals/sg_" + "b".repeat(24));
  assert.equal(routeForStartParam("report-quarter"), "/reports/quarter");
  assert.equal(routeForStartParam("admin"), null, "admin is never a deep-link target");
  assert.equal(routeForStartParam(null), null);
  assert.equal(startParamOf("query_id=1&start_param=signals&hash=00"), "signals");
  assert.equal(startParamOf("start_param=%3Cscript%3E&hash=00"), null);
  assert.equal(startParamOf(""), null);
});

test("[M03] rendering escapes text and attributes and drops unsafe URLs", () => {
  const evil = "<img src=x onerror=alert(1)>\"'&";
  const out = renderToString(h("div", { title: evil }, evil, h("a", { href: "javascript:alert(1)" }, "x"), h("a", { href: "#/signals" }, "ok"), h("a", { href: "https://t.me/x" }, "tg")));
  assert.ok(!out.includes("<img"));
  assert.ok(out.includes(escapeHtml(evil)));
  assert.ok(!out.includes("javascript:"));
  assert.ok(out.includes("href=\"#/signals\""));
  assert.ok(out.includes("href=\"https://t.me/x\""));
  for (const bad of ["javascript:x", "data:text/html,1", "//evil.example", "http://plain.example", "#evil"]) assert.equal(safeUrl(bad), null, bad);
  assert.ok(!renderToString(h("button", { onclick: () => 1 }, "b")).includes("onclick"), "handlers never become attributes");
});

test("[M04] API client: token in memory only, Bearer auth, failures classified; 401 drops the session except step-up", async () => {
  const f = fakeFetch(routes(), { "GET /access": 401, "GET /reports": 403, "GET /market/overview": 429, "GET /methodology": 503, "GET /watchlists": "offline", "GET /preferences": 500 });
  const api = new ApiClient(f.fetchImpl);
  assert.equal((await api.get("/me")).failure.kind, "unauthorized", "no request is sent before a session exists");
  assert.equal(f.calls.length, 0);
  assert.equal((await api.createSession("raw-init-data")).ok, true);
  assert.deepEqual(f.calls[0].body, { initData: "raw-init-data" });
  assert.equal(f.calls[0].headers.authorization, undefined);
  const me = await api.get("/me");
  assert.equal(me.ok, true);
  assert.equal(f.calls[1].headers.authorization, "Bearer " + "t".repeat(43));
  assert.equal((await api.get("/reports", { kind: "daily", cursor: null, limit: "" })).failure.kind, "forbidden");
  assert.deepEqual(f.calls.at(-1).query, { kind: "daily" }, "empty and null query values are not sent");
  assert.deepEqual((await api.get("/market/overview")).failure, { kind: "rate_limited", retryAfterSeconds: 7 });
  assert.equal((await api.get("/methodology")).failure.kind, "unavailable");
  assert.equal((await api.get("/watchlists")).failure.kind, "offline");
  const e500 = (await api.get("/preferences")).failure;
  assert.equal(e500.kind, "error");
  assert.equal(e500.requestId, "req_fixture");
  assert.equal((await api.get("/access")).failure.kind, "unauthorized");
  assert.equal(api.signedIn, false, "a 401 ends the in-memory session");
  // step_up_required keeps the session
  const g = fakeFetch(routes());
  const api2 = new ApiClient(async (url, init) => (url.endsWith("/watchlists") ? { status: 401, headers: { get: () => null }, text: async () => "{\"error\":\"step_up_required\"}" } : g.fetchImpl(url, init)));
  await api2.createSession("raw");
  assert.equal((await api2.send("POST", "/watchlists", { name: "abc", instruments: [] })).failure.code, "step_up_required");
  assert.equal(api2.signedIn, true);
});

/** AC-UI-04: every screen renders all five states (0 of 11 missing). */
test("[M05] AC-UI-04: each of the 15 screens renders loading, ready, empty, error and offline", async () => {
  const covered = new Map();
  for (const s of contract.screens) {
    const def = SCREENS[s.id];
    const route = routeFor(s.id);
    const me = ME();
    const states = new Set();
    // loading / offline / error are produced by the runtime for every screen
    const { ctx } = await makeCtx({ me });
    for (const st of [{ status: "loading" }, { status: "offline" }, { status: "error", failure: { kind: "error", status: 500, code: "x", requestId: "req_1" } }]) {
      const v = stateView(def, st, ctx, route);
      assert.equal(v.props["data-state"], st.status, s.id);
      assert.equal(v.props["data-screen"], s.id);
      const html = renderToString(v);
      if (st.status === "loading") assert.ok(html.includes("aria-busy=\"true\"") && html.includes("Loading"));
      if (st.status !== "loading") assert.equal(findAll(v, n => n.props.role === "alert").length, 1, s.id + " " + st.status + " is announced");
      if (st.status !== "loading") assert.ok(findAll(v, n => n.tag === "button" && /Try again/u.test(textOf(n))).length === 1, s.id + " " + st.status + " can retry");
      states.add(st.status);
    }
    // offline detected before any request
    const off = await makeCtx({ me });
    assert.equal((await runScreen(def, off.ctx, route, () => false)).status, "offline");
    assert.equal(off.calls.length, 1, "only the session call");
    // ready (populated fixtures) and empty (empty publication) come from real loads
    const ready = await makeCtx({ me });
    const r1 = await runScreen(def, ready.ctx, route, () => true);
    const empty = await makeCtx({ me, table: routes({ empty: true }) });
    const r2 = await runScreen(def, empty.ctx, route, () => true);
    for (const r of [r1, r2]) {
      assert.ok(r.status === "ready" || r.status === "empty", s.id + " -> " + r.status + " " + JSON.stringify(r.failure ?? null));
      const v = stateView(def, r, ready.ctx, route);
      assert.equal(v.props["data-state"], r.status);
      renderToString(v);
      states.add(r.status);
    }
    // Screens whose data cannot be empty by construction (forms, account, detail) still define an empty view.
    if (!states.has("empty")) { const v = stateView(def, { status: "empty", data: r1.data }, ready.ctx, route); assert.equal(v.props["data-state"], "empty"); renderToString(v); states.add("empty"); }
    if (!states.has("ready")) { const v = stateView(def, { status: "ready", data: r1.data }, ready.ctx, route); assert.equal(v.props["data-state"], "ready"); renderToString(v); states.add("ready"); }
    covered.set(s.id, [...states].sort());
  }
  const missing = [...covered.entries()].filter(([, st]) => st.length !== 5);
  assert.deepEqual(missing, [], "screens missing a state");
  assert.equal(covered.size, 15);
});

test("[M06] every data screen shows the SHADOW / SIMULATED label in its ready state; signal detail carries the not-advice line", async () => {
  for (const id of ["home", "market", "signals", "signal_detail", "performance", "reports", "methodology"]) {
    const { ctx } = await makeCtx();
    const route = routeFor(id);
    const st = await runScreen(SCREENS[id], ctx, route, () => true);
    assert.equal(st.status, "ready", id);
    const text = textOf(stateView(SCREENS[id], st, ctx, route));
    assert.match(text, /SHADOW \/ SIMULATED/u, id);
  }
  const { ctx } = await makeCtx();
  const route = routeFor("signal_detail");
  const text = textOf(stateView(SCREENS.signal_detail, await runScreen(SCREENS.signal_detail, ctx, route, () => true), ctx, route));
  assert.match(text, /Not financial advice/u);
  assert.match(text, /Hypothetical outcome/u);
  assert.match(text, /fixture_strategy/u);
});

test("[M07] AC-COM-05 / recurring disabled: the disclosure is shown and confirmed before an invoice is requested; no renewal is implied", async () => {
  const route = routeFor("profile_access");
  // Initial: plans listed; quarterly buyable; monthly and annual not; recurring note visible; no invoice call yet
  const a = await makeCtx();
  const st = await runScreen(SCREENS.profile_access, a.ctx, route, () => true);
  let v = stateView(SCREENS.profile_access, st, a.ctx, route);
  const buy = findAll(v, n => n.props["data-plan"] !== undefined);
  assert.deepEqual(buy.map(n => n.props["data-plan"]), ["quarterly"]);
  assert.match(textOf(v), /Recurring subscriptions are not offered/u);
  assert.match(textOf(v), /Coming later/u, "annual is withheld");
  const monthly = findAll(v, n => n.props.class === "plan off" && /Monthly/iu.test(textOf(n)))[0];
  assert.ok(monthly !== undefined, "the recurring monthly plan is listed as not purchasable");
  assert.match(textOf(monthly), /3,000 Stars 1 month · monthly subscription — not offered at this time/u, "the recurring plan is never described as one-time");
  assert.ok(!/one-time/u.test(textOf(monthly)));
  assert.ok(!/auto-?renew(s|al)? (is )?on|renews automatically every/iu.test(textOf(v)));
  assert.equal(findAll(v, n => n.props.id === "pay-confirm").length, 0, "no pay button before review");
  assert.ok(!a.calls.some(c => c.key === "POST /access/invoices"));
  // Confirm step for quarterly: disclosure text, then Pay → invoice request with exactly { planId }
  const b = await makeCtx({ local: { confirm: "plan:quarterly" } });
  v = stateView(SCREENS.profile_access, await runScreen(SCREENS.profile_access, b.ctx, route, () => true), b.ctx, route);
  const disclosure = textOf(findAll(v, n => n.props.id === "pay-disclosure")[0]);
  assert.match(disclosure, /One-time payment of 7,500 Stars for 3 months/u);
  assert.match(disclosure, /does not renew automatically/u);
  const pay = findAll(v, n => n.props.id === "pay-confirm")[0];
  pay.props.onclick();
  assert.equal(b.events.acts.length, 1);
  await b.events.acts[0].fn();
  assert.deepEqual(b.calls.at(-1), { key: "POST /access/invoices", query: {}, body: { planId: "quarterly" }, headers: b.calls.at(-1).headers });
  // First-month offer (no-trial route): disclosure from the server, request carries offer=first_month on the monthly plan
  const offer = { available: true, planId: "monthly", priceStars: 1500, route: "no_trial_path", disclosure: "Introductory offer: your first month of Pro for 1,500 Stars, charged once.", continuation: "Afterwards you can buy again; nothing renews automatically." };
  const table = { ...routes(), "GET /access": ACCESS({ route: "no_trial_path", trial: { state: "waived", endsAt: null }, offer }), "GET /access/plans": { ...PLANS, offer } };
  const c = await makeCtx({ table, local: { confirm: "offer" } });
  v = stateView(SCREENS.profile_access, await runScreen(SCREENS.profile_access, c.ctx, route, () => true), c.ctx, route);
  assert.match(textOf(findAll(v, n => n.props.id === "pay-disclosure")[0]), /1,500 Stars, charged once/u);
  findAll(v, n => n.props.id === "pay-confirm")[0].props.onclick();
  await c.events.acts[0].fn();
  assert.deepEqual(c.calls.at(-1).body, { planId: "monthly", offer: "first_month" });
  // Payments locked (Stage 12): no plan, price, trial, payment history or payment wording at all, and the plans
  // endpoint is not even requested.
  const d = await makeCtx({ table: { ...routes(), "GET /access": ACCESS({ paymentsEnabled: false, orders: [{ planId: "quarterly", amountStars: 7500, state: "paid" }] }) } });
  v = stateView(SCREENS.profile_access, await runScreen(SCREENS.profile_access, d.ctx, route, () => true), d.ctx, route);
  assert.equal(findAll(v, n => n.props["data-plan"] !== undefined || n.props.id === "trial-start" || n.props.id === "offer-review").length, 0);
  assert.ok(!/Stars|Trial|trial|plan|Payment|purchase|Purchase|subscription|paysupport/u.test(textOf(v)), textOf(v));
  assert.ok(!d.calls.some(c => c.key === "GET /access/plans"));
  // Coupons on: a redeem form posting exactly { code }; the success message names the days.
  const e = await makeCtx({ table: { ...routes(), "GET /access": ACCESS({ paymentsEnabled: false, couponsEnabled: true }), "POST /access/coupons": { proDays: 30, endsAt: "2027-03-01T12:00:00.000Z", access: {} } } });
  v = stateView(SCREENS.profile_access, await runScreen(SCREENS.profile_access, e.ctx, route, () => true), e.ctx, route);
  const redeem = findAll(v, n => n.tag === "form" && n.props["aria-labelledby"] === "redeem-title")[0];
  assert.ok(redeem !== undefined, "redeem form shown");
  const codeInput = { value: "  spx-ab12-cd34 " };
  redeem.props.onsubmit({ preventDefault() {}, target: { elements: { namedItem: n => (n === "coupon-code" ? codeInput : null) } } });
  await e.events.acts[0].fn();
  assert.deepEqual(e.calls.at(-1).body, { code: "spx-ab12-cd34" });
});

test("[M08] trial: start and the mutually exclusive no-trial route are offered only to eligible users, the waiver needs confirmation", async () => {
  const route = routeFor("profile_access");
  const a = await makeCtx();
  let v = stateView(SCREENS.profile_access, await runScreen(SCREENS.profile_access, a.ctx, route, () => true), a.ctx, route);
  assert.equal(findAll(v, n => n.props.id === "trial-start").length, 1);
  findAll(v, n => n.props.id === "trial-waive")[0].props.onclick();
  assert.deepEqual(a.events.setLocal.at(-1)[0], { confirm: "waive" }, "waiver opens a confirmation, it is not sent directly");
  assert.ok(!a.calls.some(c => c.key === "POST /access/trial/waive"));
  const b = await makeCtx({ local: { confirm: "waive" } });
  v = stateView(SCREENS.profile_access, await runScreen(SCREENS.profile_access, b.ctx, route, () => true), b.ctx, route);
  assert.match(textOf(v), /give up the 14-day trial for good/u);
  for (const state of ["active", "expired", "waived", "revoked", "ineligible"]) {
    const c = await makeCtx({ table: { ...routes(), "GET /access": ACCESS({ trial: { state, endsAt: "2027-02-13T00:00:00.000Z" }, route: state === "waived" ? "no_trial_path" : "trial_path" }) } });
    v = stateView(SCREENS.profile_access, await runScreen(SCREENS.profile_access, c.ctx, route, () => true), c.ctx, route);
    assert.equal(findAll(v, n => n.props.id === "trial-start" || n.props.id === "trial-waive").length, 0, state);
  }
});

test("[M09] entitlement presentation: unavailable sections render a neutral error, not a Pro upsell; unpublished content says so", async () => {
  // Free user: breakdown 403 → locked section inside a ready performance screen
  const b = await makeCtx({ fail: { "GET /performance/breakdown": 403 } });
  const p = await runScreen(SCREENS.performance, b.ctx, routeFor("performance"), () => true);
  assert.equal(p.status, "ready");
  assert.match(textOf(stateView(SCREENS.performance, p, b.ctx, routeFor("performance"))), /Breakdown unavailable right now/u);
  // A whole Pro screen refused → locked error with a link to the account screen
  const c = await makeCtx({ fail: { "GET /reports": 403 } });
  const r = await runScreen(SCREENS.reports, c.ctx, routeFor("reports"), () => true);
  const v = stateView(SCREENS.reports, r, c.ctx, routeFor("reports"));
  assert.equal(v.props["data-state"], "error");
  assert.ok(findAll(v, n => n.tag === "a" && n.props.href === "#/account").length === 1);
  assert.ok(!/See plans/u.test(textOf(v)));
  // Publication switched off → "Nothing published yet", not an error about features
  assert.equal(failureMessage({ kind: "forbidden", code: "feature_disabled", detail: "flag_disabled:signals.publication.enabled" }).title, "Nothing published yet");
  assert.equal(failureMessage({ kind: "forbidden", code: "feature_disabled", detail: "flag_disabled:watchlists.enabled" }).title, "Not available yet");
  // A refused coupon code says why, in the bot's words; an unknown reason stays generic.
  const refused = d => failureMessage({ kind: "error", status: 422, code: "coupon_refused", requestId: null, detail: d });
  assert.equal(refused("coupon_disabled").title, "Code not accepted");
  assert.match(refused("coupon_disabled").body, /paused/u);
  assert.match(refused("already_redeemed").body, /already used/u);
  assert.match(refused("something_new").body, /cannot be used/u);
});

test("[M10] watchlist and settings forms send exactly the server's schemas", async () => {
  const a = await makeCtx();
  const wl = stateView(SCREENS.watchlists, await runScreen(SCREENS.watchlists, a.ctx, routeFor("watchlists"), () => true), a.ctx, routeFor("watchlists"));
  const form = findAll(wl, n => n.tag === "form")[0];
  const inputs = { "wl-name": { value: " Alts " }, "i:bybit:spot:ETHUSDT": { checked: true }, "i:binance:spot:SOLUSDT": { checked: false } };
  form.props.onsubmit({ preventDefault() {}, target: { elements: { namedItem: n => inputs[n] ?? null } } });
  await a.events.acts[0].fn();
  assert.deepEqual(a.calls.at(-1).body, { name: "Alts", instruments: [{ venue: "bybit", productType: "spot", symbol: "ETHUSDT" }] });
  const b = await makeCtx();
  const sv = stateView(SCREENS.settings, await runScreen(SCREENS.settings, b.ctx, routeFor("settings"), () => true), b.ctx, routeFor("settings"));
  const el = { "a-signals": { checked: true }, "a-reports": { checked: false }, "a-watch": { checked: true }, "a-volume": { checked: false }, "quiet-on": { checked: true }, "quiet-start": { value: "23" }, "quiet-end": { value: "6" }, "d-tz": { value: "Europe/London" }, "d-compact": { checked: false }, "d-theme": { value: "dark" },
    "v-max-hour": { value: String(DEFAULT_PREFERENCES.alerts.maxVolumeAlertsPerHour) } };
  for (const t of DEFAULT_PREFERENCES.alerts.volumeTargets) {
    el["v-on-" + t.windowMinutes] = { checked: t.enabled };
    el["v-multiple-" + t.windowMinutes] = { value: String(t.minMultiple) };
    el["v-turnover-" + t.windowMinutes] = { value: String(t.minTurnoverUsdt) };
    el["v-samples-" + t.windowMinutes] = { value: String(t.minBaselineSamples) };
    el["v-scope-" + t.windowMinutes] = { value: t.scope };
    el["v-cooldown-" + t.windowMinutes] = { value: String(t.cooldownMinutes) };
  }
  findAll(sv, n => n.tag === "form")[0].props.onsubmit({ preventDefault() {}, target: { elements: { namedItem: n => el[n] } } });
  await b.events.acts[0].fn();
  assert.deepEqual(b.calls.at(-1).body, { alerts: { signalLifecycle: true, reports: false, volumeSurges: false, watchlistOnly: true, quietHoursUtc: { start: 23, end: 6 },
    volumeTargets: DEFAULT_PREFERENCES.alerts.volumeTargets, maxVolumeAlertsPerHour: DEFAULT_PREFERENCES.alerts.maxVolumeAlertsPerHour }, display: { timezone: "Europe/London", compact: false, theme: "dark" } });
});

test("[M11] shell, boot states and Telegram bridge: outside Telegram is refused; bridge never exposes the unverified user object", () => {
  const html = renderToString(shell(parseRoute("#/signals"), h("p", null, "x"), "Saved.", true));
  assert.ok(html.includes("aria-current=\"page\""));
  assert.equal((html.match(/class="tabbar-item/gu) ?? []).length, 5);
  assert.match(renderToString(fatal("outside_telegram", null)), /Open SPATIUM in Telegram/u);
  assert.match(renderToString(fatal("session", { kind: "unauthorized", code: "stale" })), /Session ended/u);
  const none = bridgeFrom(undefined);
  assert.equal(none.inTelegram, false);
  assert.equal(none.initData(), "");
  const unsafeObject = { user: { id: 1 } };
  const b = bridgeFrom({ Telegram: { WebApp: { initData: "query_id=1&hash=00", colorScheme: "dark", ["initData" + "Unsafe"]: unsafeObject } } });
  assert.equal(b.inTelegram, true);
  assert.equal(b.colorScheme, "dark");
  assert.equal(b.initData(), "query_id=1&hash=00");
  assert.ok(!Object.values(b).includes(unsafeObject));
});

test("[M12] static checks: no storage of the session, no innerHTML/eval, CSP-compatible page, JS budget (AC-UI-03)", () => {
  const src = path.join(ROOT, "apps/miniapp/src");
  for (const f of readdirSync(src)) {
    const code = readFileSync(path.join(src, f), "utf8").replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, "");
    for (const re of [/localStorage/u, /sessionStorage/u, /document\.cookie/u, /indexedDB/u, /\.innerHTML/u, /outerHTML/u, /insertAdjacentHTML/u, /\beval\(/u, /new Function/u, /initDataUnsafe/u, /setAttribute\(\s*"style"/u])
      assert.ok(!re.test(code), f + " matches " + re);
  }
  const html = readFileSync(path.join(ROOT, "apps/miniapp/dist/index.html"), "utf8");
  const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/gu)].map(m => m[1]);
  assert.deepEqual(scripts.map(s => s.startsWith("assets/") ? "self" : s), ["https://telegram.org/js/telegram-web-app.js", "self"]);
  assert.ok(!/<script>(?!<\/script>)|<script[^>]*>[^<]+<\/script>|style="/u.test(html), "no inline script or style");
  const manifest = JSON.parse(readFileSync(path.join(ROOT, "apps/miniapp/dist/build-manifest.json"), "utf8"));
  const dir = path.join(ROOT, "apps/miniapp/dist/assets", manifest.buildId);
  const gz = readdirSync(dir).filter(f => f.endsWith(".js")).reduce((n, f) => n + gzipSync(readFileSync(path.join(dir, f)), { level: 9 }).length, 0);
  assert.equal(gz, manifest.jsGzipBytes);
  assert.ok(gz <= 150 * 1024, "initial JS " + gz + " B gzip > 150 KB");
});

test("[M-FI] AC-FI-04: the Fundamentals screen states coverage honestly and never implies causality", async () => {
  const def = SCREENS.fundamentals;
  const route = parseRoute("#/fundamentals");
  assert.equal(route.screen, "fundamentals");
  assert.equal(routeForStartParam("fundamentals"), "/fundamentals");
  // No approved source: the empty state says so instead of showing a quiet feed.
  const empty = await makeCtx({ me: ME(), table: routes({ empty: true }) });
  const r = await runScreen(def, empty.ctx, route, () => true);
  assert.equal(r.status, "empty");
  const text = textOf(stateView(def, r, empty.ctx, route));
  assert.match(text, /No approved sources yet/u);
  assert.match(text, /coverage gap, not a quiet market/u);
  assert.match(text, /not mean it caused a price move/u);
  // Schema not applied: "not available yet", never "no news".
  const table = { ...routes({ empty: true }), "GET /fundamentals/coverage": { provisioned: false, sources: [], displayableSources: 0, label: "x" }, "GET /fundamentals/events": { provisioned: false, items: [], nextCursor: null, label: "x" } };
  const np = await makeCtx({ me: ME(), table });
  const r2 = await runScreen(def, np.ctx, route, () => true);
  assert.match(textOf(stateView(def, r2, np.ctx, route)), /not been set up/u);
  // Populated: source attribution and timestamps are shown; no buy/sell language.
  const ready = await makeCtx({ me: ME() });
  const r3 = await runScreen(def, ready.ctx, route, () => true);
  assert.equal(r3.status, "ready");
  const t3 = textOf(stateView(def, r3, ready.ctx, route));
  assert.match(t3, /Fixture attribution/u);
  assert.match(t3, /First seen/u);
  assert.doesNotMatch(t3, /\b(buy|sell|bullish|bearish|long|short)\b/iu);
});

test("[M-SV] Build 20: the volume dashboard groups venues and intervals, states freshness, and never presents an unexplained surge as explained", async () => {
  const { SURGE_ID } = await import("./fixtures.mjs");
  const def = SCREENS.surges;
  const route = parseRoute("#/surges");
  assert.equal(route.screen, "surges");
  assert.equal(routeForStartParam("surges"), "/surges");
  assert.equal(parseRoute("#/surges/not-a-uuid").screen, "home", "detail ids are validated");
  const ready = await makeCtx({ me: ME() });
  const r = await runScreen(def, ready.ctx, route, () => true);
  assert.equal(r.status, "ready");
  const v = stateView(def, r, ready.ctx, route);
  const text = textOf(v);
  // One SOL group: both venues on 5m in one line, 15m separately — not three separate notifications.
  assert.equal(findAll(v, n => n.tag === "li" && n.props.class === "card").length, 1);
  assert.match(text, /5m.*Binance 6\.2× · Bybit 4\.1×/u);
  assert.match(text, /15m.*Binance 3\.4×/u);
  assert.match(text, /No fundamental driver established/u);
  assert.match(text, /Scanner live/u);
  assert.match(text, /not signals/u);
  assert.doesNotMatch(text, /no news|caused by|buy|sell/iu);
  const btn = findAll(v, n => n.tag === "button" && textOf(n) === "Explanation")[0];
  btn.props.onclick();
  assert.deepEqual(ready.events.navigate, ["/surges/" + SURGE_ID]);
  // Empty: an honest "nothing crossed a threshold", never "no news".
  const empty = await makeCtx({ me: ME(), table: routes({ empty: true }) });
  const e = await runScreen(def, empty.ctx, route, () => true);
  assert.equal(e.status, "empty");
  assert.match(textOf(stateView(def, e, empty.ctx, route)), /No public surges in the last 48 hours/u);
  // Feature off: the server's 403 becomes the permission state, not an empty feed.
  const off = await makeCtx({ me: ME(), fail: { "GET /surges": 403 } });
  const f = await runScreen(def, off.ctx, route, () => true);
  assert.equal(f.status, "error");
  // Detail: the real explanation (from surgeExplanationResponse) is shown with scope and the causality line.
  const dDef = SCREENS.surge_detail;
  const dRoute = parseRoute("#/surges/" + SURGE_ID);
  assert.equal(dRoute.screen, "surge_detail");
  const d = await runScreen(dDef, ready.ctx, dRoute, () => true);
  assert.equal(d.status, "ready");
  const dText = textOf(stateView(dDef, d, ready.ctx, dRoute));
  assert.match(dText, /No driver established/u);
  assert.match(dText, /same instrument surged on other venues/u);
  assert.match(dText, /Causality: not established\. Direction: not inferred\./u);
  const dn = await runScreen(dDef, empty.ctx, dRoute, () => true);
  assert.equal(dn.status, "empty");
  assert.match(textOf(stateView(dDef, dn, empty.ctx, dRoute)), /Not checked yet/u);
});
