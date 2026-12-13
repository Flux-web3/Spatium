// Stage 12 admin website (/admin) and coupons on PostgreSQL. A fake identity provider (generated test keys,
// recorded calls) stands in for Telegram and GitHub; nothing contacts either. Fixture users only.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Database, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import { FakePaymentProvider, FixedWindowLimiter, PostgresProductData, PostgresProductStore, ProductService, loadProductContract, signInitDataForTest } from "../../packages/product/dist/index.js";
import { createProductServer, runOperator } from "../../apps/product/dist/index.js";
import { createAdminWeb } from "../../apps/product/dist/admin-web/handler.js";
import { approvedEntitlement } from "./rights-fixtures.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS = path.join(ROOT, "db/migrations");
const TOKEN = "123456789:AAFixtureTokenForTestsOnly_notReal0123";
const BOT_ID = "123456789";
const contract = loadProductContract();
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 16 });
test.after(async () => { await db.close(); });

let clock = Math.floor(Date.now() / 1000) * 1000;
const now = () => clock;
const MIN = 60_000;
const CONFIG = Object.freeze({ environment: "production", botToken: TOKEN, botUsername: "spatium_fixture_bot", miniAppUrl: "https://miniapp.example.invalid/", freeActiveDelaySeconds: 3600,
  publicationRights: true, commercialRelease: false, termsUrl: null, supportContact: "@support_fixture", paySupportContact: null });
const FLAGS = ["product.enabled", "registration.open", "telegram.delivery.enabled"];

// ---------------------------------------------------------------------------
// Fake identity providers (test keys generated per run)
// ---------------------------------------------------------------------------
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWK = { ...keys.publicKey.export({ format: "jwk" }), kid: "fixture-key", alg: "RS256", use: "sig" };
const b64 = v => Buffer.from(JSON.stringify(v)).toString("base64url");
function idToken(telegramId) {
  const h = b64({ alg: "RS256", kid: "fixture-key", typ: "JWT" });
  const p = b64({ iss: "https://oauth.telegram.org", aud: BOT_ID, sub: "s" + telegramId, id: Number(telegramId), name: "Fixture " + telegramId, iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 600 });
  return h + "." + p + "." + sign("sha256", Buffer.from(h + "." + p), keys.privateKey).toString("base64url");
}
/** code → identity. Codes are issued by the tests the way a provider would issue them after consent. */
const issued = new Map();
const providerCalls = [];
const fakeFetch = async (u, init = {}) => {
  providerCalls.push(u);
  const json = body => ({ ok: true, status: 200, json: async () => body });
  if (u === "https://oauth.telegram.org/.well-known/jwks.json") return json({ keys: [JWK] });
  const form = new URLSearchParams(init.body ?? "");
  if (u === "https://oauth.telegram.org/token") {
    assert.equal(init.headers.authorization, "Basic " + Buffer.from(BOT_ID + ":tg-client-secret").toString("base64"));
    const who = issued.get(form.get("code"));
    if (who === undefined || who.kind !== "telegram" || form.get("code_verifier") === null) return { ok: false, status: 400, json: async () => ({ error: "invalid_grant" }) };
    issued.delete(form.get("code"));
    return json({ access_token: "x", token_type: "Bearer", id_token: idToken(who.id) });
  }
  if (u === "https://github.com/login/oauth/access_token") {
    const who = issued.get(form.get("code"));
    if (who === undefined || who.kind !== "github") return json({ error: "bad_verification_code" });
    issued.delete(form.get("code"));
    return json({ access_token: "gho_fixture_" + who.id, token_type: "bearer" });
  }
  if (u === "https://api.github.com/user") {
    const id = init.headers.authorization.replace("Bearer gho_fixture_", "");
    return json({ id: Number(id), login: "fixture-gh-" + id });
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
async function fresh() {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
  clock = Math.floor(Date.now() / 1000) * 1000;
  const store = new PostgresProductStore(db);
  for (const f of FLAGS) await store.setFlag(f, true, "integration fixture", "test", clock);
  const service = new ProductService(contract, store, new PostgresProductData(db), new FakePaymentProvider("test"), CONFIG, { async answerCallbackQuery() {} }, now);
  return { service, store };
}

async function withSite(service, fn) {
  let admin = null;
  const server = createProductServer({ service, limiter: new FixedWindowLimiter(contract.rateLimits), webhookSecret: null, bundle: new Map(), trustProxy: false, log: () => {}, now,
    adminWeb: (req, res, u, id) => admin(req, res, u, id) });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const origin = "http://127.0.0.1:" + server.address().port;
  admin = createAdminWeb({ service, config: { origin, telegram: { clientId: BOT_ID, clientSecret: "tg-client-secret" }, github: { clientId: "Iv1.fixture", clientSecret: "gh-client-secret" }, secureCookies: false },
    fetch: fakeFetch, clientIp: () => "203.0.113.7", log: () => {}, now, runtime: { webhookIntake: "edge" } });
  try { return await fn(origin); } finally { await new Promise(r => server.close(r)); }
}

/** A browser with a cookie jar that never follows redirects on its own. */
function browser(origin) {
  const jar = new Map();
  const cookieHeader = () => [...jar].map(([k, v]) => k + "=" + v).join("; ");
  const absorb = res => {
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (/Max-Age=0/u.test(c) || v === "") jar.delete(k); else jar.set(k, v);
    }
  };
  const b = {
    jar,
    async get(p) {
      const res = await fetch(p.startsWith("http") ? p : origin + p, { redirect: "manual", headers: { cookie: cookieHeader() } });
      absorb(res);
      return { status: res.status, location: res.headers.get("location"), headers: res.headers, text: await res.text() };
    },
    async post(p, fields, { originHeader = origin } = {}) {
      const res = await fetch(origin + p, { method: "POST", redirect: "manual", body: new URLSearchParams(fields).toString(),
        headers: { cookie: cookieHeader(), "content-type": "application/x-www-form-urlencoded", ...(originHeader === null ? {} : { origin: originHeader }) } });
      absorb(res);
      return { status: res.status, location: res.headers.get("location"), text: await res.text() };
    },
    async csrf(p = "/admin/account") {
      const page = await b.get(p);
      const m = /name="_csrf" value="([^"]+)"/u.exec(page.text);
      assert.ok(m !== null, "no CSRF field on " + p + " (" + page.status + " " + page.location + ")");
      return m[1];
    }
  };
  return b;
}

let codeSeq = 0;
/** Runs a provider sign-in the way a browser does: start → (provider consent) → callback. */
async function signInVia(b, provider, identityId, { start = "/admin/auth/" + provider + "/start", other = null } = {}) {
  const s = start.startsWith("/admin/account") ? await b.post(start, { _csrf: await b.csrf() }) : await b.get(start);
  assert.equal(s.status, 303, "start: " + s.location);
  const target = new URL(s.location);
  assert.equal(target.searchParams.get("code_challenge_method"), "S256");
  const code = "fixture-code-" + ++codeSeq;
  issued.set(code, { kind: provider, id: String(identityId) });
  const cb = "/admin/auth/" + provider + "/callback?" + new URLSearchParams({ state: target.searchParams.get("state"), code }).toString();
  return { state: target.searchParams.get("state"), code, result: await (other ?? b).get(cb), callback: cb };
}

const initData = id => signInitDataForTest({ auth_date: String(Math.floor(clock / 1000)), query_id: "AAfixture" + id, user: JSON.stringify({ id, first_name: "Fixture" + id, username: "fixture_" + id }) }, TOKEN);
async function user(service, id, { consent = true } = {}) {
  const s = await service.createSession(initData(id));
  if (consent) await service.acceptConsent(s.user);
  return { token: s.token, user: await service.store.loadUser(s.user.userId) };
}
async function owner(service, id = 7001) {
  const u = await user(service, id);
  const r = await service.store.bootstrapOwner(String(id), "ops.fixture", "fixture owner", clock);
  assert.equal(r.ok, true);
  return u;
}
const count = async (sql, params = []) => Number((await db.query(sql, params)).rows[0].n);

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------
test("[AW01] Telegram sign-in: staff get a session cookie whose hash only is stored; non-staff, forwarded links and replays are refused", async () => {
  const { service } = await fresh();
  const o = await owner(service);
  await user(service, 7002);
  await withSite(service, async origin => {
    const anon = browser(origin);
    const home = await anon.get("/admin");
    assert.equal(home.status, 303);
    assert.equal(home.location, "/admin/login");
    const login = await anon.get("/admin/login");
    assert.equal(login.status, 200);
    assert.match(login.headers.get("content-security-policy"), /default-src 'none'/u);
    assert.equal(login.headers.get("x-frame-options"), "DENY");
    assert.equal(login.headers.get("cache-control"), "no-store");
    assert.ok(!/<script/iu.test(login.text));

    const b = browser(origin);
    const { result, callback } = await signInVia(b, "telegram", 7001);
    assert.equal(result.status, 303);
    assert.equal(result.location, "/admin");
    const token = b.jar.get("spatium_admin");
    assert.match(token, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(b.jar.has("spatium_login"), false, "the browser binding is cleared after use");
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.admin_sessions WHERE token_hash = $1", [token]), 0, "raw tokens are never stored");
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.admin_sessions WHERE user_id = $1", [o.user.userId]), 1);
    const page = await b.get("/admin");
    assert.equal(page.status, 200);
    assert.match(page.text, /Overview/u);
    // Replaying the same callback (state already consumed) is refused.
    const replay = await b.get(callback);
    assert.equal(replay.location, "/admin/login?m=signin_expired");

    // A sign-in started in one browser and finished in another (forwarded link) is refused.
    const starter = browser(origin), victim = browser(origin);
    const forwarded = await signInVia(starter, "telegram", 7001, { other: victim });
    assert.equal(forwarded.result.location, "/admin/login?m=signin_failed");
    assert.equal(victim.jar.has("spatium_admin"), false);
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.audit_log WHERE action = 'admin.sign_in_refused' AND detail->>'reason' = 'browser_binding_mismatch'"), 1);

    // A registered user without a staff role, and an unknown Telegram account, get no session.
    for (const id of [7002, 7999]) {
      const x = browser(origin);
      const r = await signInVia(x, "telegram", id);
      assert.equal(r.result.location, "/admin/login?m=not_staff", String(id));
      assert.equal(x.jar.has("spatium_admin"), false);
    }
    // Sign-in attempts are limited per address (10 a minute); the next minute starts afresh.
    clock += MIN;
    const limited = browser(origin);
    for (let i = 0; i < 10; i++) assert.match((await limited.get("/admin/auth/telegram/start")).location, /^https:\/\/oauth\.telegram\.org\/auth\?/u);
    assert.equal((await limited.get("/admin/auth/telegram/start")).location, "/admin/login?m=rate_limited");
    clock += MIN;
    // Provider error (user pressed cancel) and malformed callbacks.
    const c = browser(origin);
    assert.equal((await c.get("/admin/auth/telegram/callback?error=access_denied")).location, "/admin/login?m=signin_cancelled");
    assert.equal((await c.get("/admin/auth/telegram/callback?state=x&code=y")).location, "/admin/login?m=signin_failed");
  });
});

test("[AW02] sessions: logout, idle and absolute expiry; access is re-checked on every request", async () => {
  const { service, store } = await fresh();
  await owner(service);
  const staff = await user(service, 7003);
  await store.setRole(staff.user.userId, "admin", true, "fixture", clock);
  await withSite(service, async origin => {
    const b = browser(origin);
    await signInVia(b, "telegram", 7001);
    const out = await b.post("/admin/logout", { _csrf: await b.csrf() });
    assert.equal(out.location, "/admin/login?m=signed_out");
    assert.equal((await b.get("/admin")).status, 303);

    const idle = browser(origin);
    await signInVia(idle, "telegram", 7001);
    clock += 31 * MIN;
    assert.equal((await idle.get("/admin")).location, "/admin/login?m=session_ended");

    const long = browser(origin);
    await signInVia(long, "telegram", 7001);
    for (let i = 0; i < 16; i++) { clock += 29 * MIN; assert.equal((await long.get("/admin")).status, 200, "kept alive " + i); }
    clock += 29 * MIN; // past 8 hours since sign-in
    assert.equal((await long.get("/admin")).status, 303);

    // Removing the role ends that person's admin sessions at once.
    const a = browser(origin);
    await signInVia(a, "telegram", 7003);
    assert.equal((await a.get("/admin/users")).status, 200);
    const ob = browser(origin);
    await signInVia(ob, "telegram", 7001);
    const r = await ob.post("/admin/users/" + staff.user.userId + "/roles", { _csrf: await ob.csrf(), role: "admin", on: "off", reason: "fixture removal" });
    assert.match(r.location, /m=role_off$/u);
    assert.equal((await a.get("/admin/users")).status, 303);
  });
});

// ---------------------------------------------------------------------------
// Changes: CSRF, origin, roles, recent sign-in, locks
// ---------------------------------------------------------------------------
test("[AW03] every change needs the CSRF token and a same-origin request; roles and a recent sign-in are enforced", async () => {
  const { service, store } = await fresh();
  await owner(service);
  const support = await user(service, 7004);
  await store.setRole(support.user.userId, "support", true, "fixture", clock);
  const target = await user(service, 7005);
  await withSite(service, async origin => {
    const b = browser(origin);
    await signInVia(b, "telegram", 7001);
    const csrf = await b.csrf();
    const flagPost = (fields, opts) => b.post("/admin/flags/coupons.redemption.enabled", { enabled: "on", reason: "fixture switch", ...fields }, opts);
    assert.equal((await flagPost({ _csrf: csrf }, { originHeader: "https://evil.example" })).status, 403);
    assert.equal((await flagPost({ _csrf: csrf }, { originHeader: null })).status, 403);
    assert.equal((await flagPost({})).location, "/admin/flags?m=session_ended");
    assert.equal((await flagPost({ _csrf: "x".repeat(43) })).location, "/admin/flags?m=session_ended");
    assert.equal((await service.flags()).has("coupons.redemption.enabled"), false);
    assert.equal((await flagPost({ _csrf: csrf })).location, "/admin/flags?m=flag_on");
    assert.equal((await service.flags()).has("coupons.redemption.enabled"), true);
    const audited = (await db.query("SELECT actor_kind, detail FROM vie_app.audit_log WHERE action = 'flag.set' AND entity_id = 'coupons.redemption.enabled'")).rows;
    assert.equal(audited.at(-1).actor_kind, "admin");

    // Payments stay locked without the commercial release, whatever the owner presses.
    assert.equal((await b.post("/admin/flags/payments.enabled", { _csrf: csrf, enabled: "on", reason: "try it" })).location, "/admin/flags?m=flag_locked");
    assert.equal((await service.flags()).has("payments.enabled"), false);
    // Publication flags are unlocked by the deployment and can be switched.
    assert.equal((await b.post("/admin/flags/signals.publication.enabled", { _csrf: csrf, enabled: "on", reason: "owner decision" })).location, "/admin/flags?m=flag_on");

    // Support: read-only.
    const s = browser(origin);
    await signInVia(s, "telegram", 7004);
    assert.equal((await s.get("/admin/users/" + target.user.userId)).status, 200);
    const sc = await s.csrf();
    assert.match((await s.post("/admin/users/" + target.user.userId + "/grant", { _csrf: sc, ends: "", reason: "nope" })).location, /m=forbidden$/u);
    assert.match((await s.post("/admin/flags/registration.open", { _csrf: sc, enabled: "off", reason: "nope" })).location, /m=forbidden$/u);
    assert.match((await s.post("/admin/coupons", { _csrf: sc, code: "", promotion: "Nope", days: "7", max: "", from: "", until: "", note: "" })).location, /m=forbidden$/u);
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.entitlement_grants"), 0);

    // A sign-in older than 30 minutes can read but not change.
    clock += 20 * MIN; await b.get("/admin");
    clock += 11 * MIN;
    assert.equal((await b.get("/admin/users")).status, 200);
    const late = await b.post("/admin/users/" + target.user.userId + "/grant", { _csrf: csrf, ends: "", reason: "late grant" });
    assert.equal(late.location, "/admin/login?m=reauth");
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.entitlement_grants"), 0);
  });
});

test("[AW04] users: grant and revoke Pro, suspend (ends Mini App sessions), reinstate, erase; all audited", async () => {
  const { service } = await fresh();
  await owner(service);
  const target = await user(service, 7006);
  await withSite(service, async origin => {
    const b = browser(origin);
    await signInVia(b, "telegram", 7001);
    const csrf = await b.csrf();
    const base = "/admin/users/" + target.user.userId;
    assert.match((await b.post(base + "/grant", { _csrf: csrf, ends: "", reason: "fixture grant" })).location, /m=granted$/u);
    const g = (await db.query("SELECT grant_id FROM vie_app.entitlement_grants WHERE user_id = $1", [target.user.userId])).rows[0].grant_id;
    assert.match((await b.post("/admin/grants/" + g + "/revoke", { _csrf: csrf, user: target.user.userId, reason: "fixture revoke" })).location, /m=revoked$/u);
    assert.match((await b.post(base + "/suspend", { _csrf: csrf, reason: "fixture suspension" })).location, /m=suspended$/u);
    await assert.rejects(service.authenticate(target.token), e => e.code === "unauthorized");
    assert.match((await b.post(base + "/reinstate", { _csrf: csrf, reason: "fixture reinstatement" })).location, /m=reinstated$/u);
    assert.match((await b.post(base + "/erase", { _csrf: csrf, confirm: "erase", reason: "fixture erase" })).location, /m=invalid$/u);
    assert.match((await b.post(base + "/erase", { _csrf: csrf, confirm: "ERASE", reason: "fixture erase" })).location, /m=erased$/u);
    assert.equal((await service.store.loadUser(target.user.userId)).status, "suspended");
    const actions = (await db.query("SELECT action FROM vie_app.audit_log WHERE entity_id IN ($1, $2) ORDER BY audit_id", [target.user.userId, g])).rows.map(r => r.action);
    for (const a of ["grant.created", "grant.revoked", "user.suspended", "user.reinstated"]) assert.ok(actions.includes(a), a + " in " + actions.join(","));
    // Escaped output: a display name is never markup.
    await db.query("UPDATE vie_app.users SET display_name = $1 WHERE user_id = (SELECT user_id FROM vie_app.telegram_identities WHERE telegram_user_id = 7001)", ['<img src=x onerror=alert(1)>']);
    const page = await b.get("/admin");
    assert.ok(!page.text.includes("<img src=x"));
    assert.ok(page.text.includes("&#60;img src&#61;x"));
  });
});

// ---------------------------------------------------------------------------
// Coupons
// ---------------------------------------------------------------------------
test("[AW05] coupons: admins create and pause codes; users redeem once each; the maximum holds under concurrency; guessing is bounded", async () => {
  const { service, store } = await fresh();
  await owner(service);
  const users = [];
  for (let i = 0; i < 8; i++) users.push(await user(service, 7100 + i));
  await withSite(service, async origin => {
    const b = browser(origin);
    await signInVia(b, "telegram", 7001);
    const csrf = await b.csrf();
    const created = await b.post("/admin/coupons", { _csrf: csrf, code: "launch week", promotion: "Launch week", days: "14", max: "3", from: "", until: "", note: "fixture" });
    assert.match(created.location, /^\/admin\/coupons\/cpn_[0-9a-f]{24}\?m=coupon_created$/u);
    assert.equal((await b.post("/admin/coupons", { _csrf: csrf, code: "LAUNCH-WEEK", promotion: "Dup", days: "7", max: "", from: "", until: "", note: "" })).location, "/admin/coupons?m=code_exists");
    assert.equal((await b.post("/admin/coupons", { _csrf: csrf, code: "", promotion: "Too long", days: "400", max: "", from: "", until: "", note: "" })).location, "/admin/coupons?m=invalid");
    assert.equal((await b.post("/admin/coupons", { _csrf: csrf, code: "", promotion: "", days: "7", max: "", from: "", until: "", note: "" })).location, "/admin/coupons?m=invalid");
    const generated = await b.post("/admin/coupons", { _csrf: csrf, code: "", promotion: "One day pass", days: "1", max: "", from: "", until: "", note: "" });
    const generatedCode = (await db.query("SELECT code FROM vie_app.coupons WHERE coupon_id = $1", [generated.location.split("/").at(-1).split("?")[0]])).rows[0].code;
    assert.match(generatedCode, /^SPX-[A-Z2-9]{4}-[A-Z2-9]{4}$/u);

    // Redemption is off until the owner switches it on.
    const off = await fetch(origin + "/api/app/v1/access/coupons", { method: "POST", headers: { authorization: "Bearer " + users[0].token, "content-type": "application/json" }, body: JSON.stringify({ code: "LAUNCH-WEEK" }) });
    assert.equal(off.status, 403);
    assert.equal((await off.json()).error, "feature_disabled");
    await store.setFlag("coupons.redemption.enabled", true, "fixture", "test", clock);

    // Eight users race for three redemptions.
    const results = await Promise.all(users.map(u => service.redeemCoupon(u.user, "launch-week", false)));
    assert.equal(results.filter(r => r.ok).length, 3);
    assert.ok(results.filter(r => !r.ok).every(r => r.reason === "coupon_exhausted"));
    assert.equal(await count("SELECT redeemed_count::text AS n FROM vie_app.coupons WHERE code = 'LAUNCH-WEEK'"), 3);
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.entitlement_grants WHERE kind = 'promotional_grant'"), 3);
    const winner = users[results.findIndex(r => r.ok)];
    const access = await service.access(await service.store.loadUser(winner.user.userId));
    assert.equal(access.tier, "pro");

    // Once per user per code; via the API the reply carries the reason.
    const again = await fetch(origin + "/api/app/v1/access/coupons", { method: "POST", headers: { authorization: "Bearer " + winner.token, "content-type": "application/json" }, body: JSON.stringify({ code: generatedCode }) });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).proDays, 1);
    const twice = await fetch(origin + "/api/app/v1/access/coupons", { method: "POST", headers: { authorization: "Bearer " + winner.token, "content-type": "application/json" }, body: JSON.stringify({ code: generatedCode }) });
    assert.equal(twice.status, 422);
    assert.equal((await twice.json()).detail, "already_redeemed");

    // Guessing: after ten refused attempts in an hour even a valid code is refused, until the hour passes.
    const guesser = users.find((u, i) => !results[i].ok);
    for (let i = 0; i < 10; i++) assert.equal((await service.redeemCoupon(guesser.user, "WRONG-" + i, false)).reason, "unknown_code");
    assert.equal((await service.redeemCoupon(guesser.user, generatedCode, false)).reason, "too_many_attempts");
    clock += 61 * MIN;
    assert.equal((await service.redeemCoupon(guesser.user, generatedCode, false)).ok, true);

    // Pausing stops new redemptions and keeps access already granted; resuming allows them again.
    const id = (await db.query("SELECT coupon_id FROM vie_app.coupons WHERE code = $1", [generatedCode])).rows[0].coupon_id;
    const fb = browser(origin);
    await signInVia(fb, "telegram", 7001);
    const fcsrf = await fb.csrf();
    assert.match((await fb.post("/admin/coupons/" + id + "/pause", { _csrf: fcsrf, reason: "fixture pause" })).location, /m=coupon_paused$/u);
    assert.match((await fb.post("/admin/coupons/" + id + "/pause", { _csrf: fcsrf, reason: "fixture pause" })).location, /m=conflict$/u);
    assert.equal((await service.redeemCoupon(users[7].user, generatedCode, false)).reason, "coupon_disabled");
    assert.match((await fb.get("/admin/coupons/" + id)).text, /paused/u);
    assert.match((await fb.post("/admin/coupons/" + id + "/resume", { _csrf: fcsrf, reason: "fixture resume" })).location, /m=coupon_resumed$/u);
    assert.equal((await service.redeemCoupon(users[7].user, generatedCode, false)).ok, true);
    assert.equal((await service.access(await service.store.loadUser(guesser.user.userId))).tier, "pro");
    const page = await fb.get("/admin/coupons/" + id);
    assert.match(page.text, /Redemptions/u);
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.audit_log WHERE action = 'coupon.redeemed'"), 6);
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.audit_log WHERE action IN ('coupon.paused', 'coupon.resumed') AND entity_id = $1", [id]), 2);
    // Codes are never deleted and never renamed.
    await assert.rejects(db.query("DELETE FROM vie_app.coupons WHERE coupon_id = $1", [id]));
    await assert.rejects(db.query("UPDATE vie_app.coupons SET code = 'RENAMED' WHERE coupon_id = $1", [id]));
  });
});

test("[AW05b] coupons: editable terms (limit, window, days, promotion) apply to future redemptions; codes are sent to users through the bot", async () => {
  const { service, store } = await fresh();
  await owner(service);
  const users = [];
  for (let i = 0; i < 4; i++) users.push(await user(service, 7300 + i));
  // users[0..2] have started the bot; users[2] then blocked it; users[3] never started it.
  for (const i of [0, 1, 2]) await db.query("UPDATE vie_app.telegram_identities SET chat_id = telegram_user_id, username = $2 WHERE telegram_user_id = $1", [7300 + i, "fixture_u" + i]);
  await db.query("UPDATE vie_app.telegram_identities SET bot_blocked = true WHERE telegram_user_id = 7302");
  await store.setFlag("coupons.redemption.enabled", true, "fixture", "test", clock);
  await withSite(service, async origin => {
    const b = browser(origin);
    await signInVia(b, "telegram", 7001);
    const csrf = await b.csrf();
    const day = ms => new Date(ms).toISOString().slice(0, 10);
    const created = await b.post("/admin/coupons", { _csrf: csrf, code: "PARTNER-X", promotion: "Partner X", days: "7", max: "1", from: "", until: day(clock + 5 * 86_400_000), note: "" });
    assert.match(created.location, /m=coupon_created$/u);
    const id = created.location.split("/").at(-1).split("?")[0];
    const terms = (over = {}) => ({ _csrf: csrf, promotion: "Partner X", days: "7", max: "1", from: day(clock), until: day(clock + 5 * 86_400_000), note: "", reason: "fixture edit", ...over });

    // Re-saving the same terms changes nothing and audits nothing.
    assert.match((await b.post("/admin/coupons/" + id, terms())).location, /m=coupon_unchanged$/u);
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.audit_log WHERE action = 'coupon.updated'"), 0);

    // One redemption fills the limit; raising the limit lets the next person in.
    assert.equal((await service.redeemCoupon(users[0].user, "PARTNER-X", false)).ok, true);
    assert.equal((await service.redeemCoupon(users[1].user, "PARTNER-X", false)).reason, "coupon_exhausted");
    assert.match((await b.post("/admin/coupons/" + id, terms({ max: "0" }))).location, /m=invalid$/u);
    assert.match((await b.post("/admin/coupons/" + id, terms({ max: "3", days: "30", promotion: "Partner X (extended)" }))).location, /m=coupon_updated$/u);
    const r1 = await service.redeemCoupon(users[1].user, "PARTNER-X", false);
    assert.equal(r1.ok, true);
    assert.equal(r1.proDays, 30, "new terms apply to new redemptions");
    const first = (await db.query("SELECT ends_at FROM vie_app.entitlement_grants g JOIN vie_app.coupon_redemptions r ON r.grant_id = g.grant_id WHERE r.user_id = $1", [users[0].user.userId])).rows[0].ends_at.getTime();
    assert.equal(first, clock + 7 * 86_400_000, "access already granted keeps its end date");
    const upd = (await db.query("SELECT detail FROM vie_app.audit_log WHERE action = 'coupon.updated' AND entity_id = $1", [id])).rows;
    assert.equal(upd.length, 1);
    assert.deepEqual(Object.keys(upd[0].detail.changes).sort(), ["maxRedemptions", "proDays", "promotion"]);

    // The limit cannot drop below the redemptions already made; the window must be ordered and in the future.
    assert.match((await b.post("/admin/coupons/" + id, terms({ max: "1", days: "30", promotion: "Partner X (extended)" }))).location, /m=below_redeemed$/u);
    assert.match((await b.post("/admin/coupons/" + id, terms({ max: "3", days: "30", promotion: "Partner X (extended)", from: day(clock + 3 * 86_400_000), until: day(clock + 2 * 86_400_000) }))).location, /m=invalid_window$/u);
    assert.match((await b.post("/admin/coupons/" + id, terms({ max: "3", days: "30", promotion: "Partner X (extended)", until: day(clock - 2 * 86_400_000) }))).location, /m=invalid$/u);

    // Limits and end dates can also be removed.
    assert.match((await b.post("/admin/coupons/" + id, terms({ max: "", days: "30", promotion: "Partner X (extended)", until: "" }))).location, /m=coupon_updated$/u);
    assert.equal((await service.admin.coupon(id)).maxRedemptions, null);
    assert.equal((await service.admin.coupon(id)).validUntilMs, null);

    // Sending: by @username, once per user; the bot message names the promotion and the code.
    await db.query("DELETE FROM vie_app.bot_messages");
    const send = async user => (await b.post("/admin/coupons/" + id + "/send", { _csrf: csrf, user })).location;
    assert.match(await send("@nobody_here"), /m=send_user_unknown$/u);
    assert.match(await send("fixture%u0"), /m=invalid$/u);
    assert.match(await send(users[0].user.userId), /m=send_already_redeemed$/u);
    assert.match(await send("@fixture_u2"), /m=send_user_unreachable$/u, "blocked the bot");
    assert.match(await send(users[3].user.userId), /m=send_user_unreachable$/u, "never started the bot");
    // "_" is a LIKE wildcard: "fixture_u1" must not also match another user, and "fixtureXu1" must not match it.
    assert.match(await send("fixtureXu1"), /m=send_user_unknown$/u);
    const u3 = await user(service, 7310);
    await db.query("UPDATE vie_app.telegram_identities SET chat_id = telegram_user_id, username = 'fresh_one' WHERE telegram_user_id = 7310");
    assert.match(await send("@Fresh_One"), /m=coupon_sent$/u);
    assert.match(await send(u3.user.userId), /m=send_already_sent$/u);
    const msgs = (await db.query("SELECT chat_id::text, event, body FROM vie_app.bot_messages")).rows;
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].chat_id, "7310");
    assert.equal(msgs[0].event, "bot.reply");
    assert.match(msgs[0].body.reply.text, /Partner X \(extended\)/u);
    assert.match(msgs[0].body.reply.text, /PARTNER-X/u);
    assert.match(msgs[0].body.reply.text, /30 days/u);
    assert.equal(await count("SELECT count(*)::text AS n FROM vie_app.audit_log WHERE action = 'coupon.sent' AND entity_id = $1", [id]), 1);

    // A paused code is not sent; support staff cannot send or edit.
    assert.match((await b.post("/admin/coupons/" + id + "/pause", { _csrf: csrf, reason: "fixture pause" })).location, /m=coupon_paused$/u);
    assert.match(await send("@fixture_u1"), /m=send_not_redeemable$/u);
    await store.setFlag("coupons.redemption.enabled", false, "fixture", "test", clock);
    assert.match(await send("@fixture_u1"), /m=send_coupons_off$/u);
    const page = await b.get("/admin/coupons/" + id);
    assert.match(page.text, /Partner X \(extended\)/u);
    assert.match(page.text, /Send to a user/u);
    assert.match(page.text, /Resume coupon/u);
  });
});

test("[AW06] while payments are locked the API and bot expose no commerce; /redeem works in the bot", async () => {
  const { service, store } = await fresh();
  const u = await user(service, 7201);
  await store.setFlag("coupons.redemption.enabled", true, "fixture", "test", clock);
  await store.setFlag("market.publication.enabled", true, "fixture", "test", clock);
  const access = await service.access(u.user);
  assert.equal(access.paymentsEnabled, false);
  assert.equal(access.couponsEnabled, true);
  await service.admin.createCoupon({ code: "BOT-CODE", promotion: "Bot fixture", proDays: 10, maxRedemptions: null, validFromMs: clock, validUntilMs: null, note: null, actorUserId: u.user.userId, requestId: null, nowMs: clock });
  let n = 900;
  const say = async text => {
    await db.query("DELETE FROM vie_app.bot_messages");
    await service.handleUpdate({ update_id: ++n, message: { message_id: n, from: { id: 7201, first_name: "Fixture7201", is_bot: false }, chat: { id: 7201, type: "private" }, text } });
    return (await db.query("SELECT body FROM vie_app.bot_messages ORDER BY created_at")).rows.map(r => JSON.stringify(r.body)).join("\n");
  };
  const help = await say("/help");
  assert.ok(!/paysupport/u.test(help), help);
  assert.match(help, /redeem/u);
  assert.match(await say("/paysupport"), /does not sell anything/u);
  const plan = await say("/plan");
  assert.ok(!/Stars|Trial|trial/u.test(plan), plan);
  assert.ok(!/Stars|refund/u.test(await say("/terms")));
  assert.match(await say("/redeem"), /redeem/iu);
  assert.match(await say("/redeem bot code"), /10 days/u);
  assert.equal((await service.access(await service.store.loadUser(u.user.userId))).tier, "pro");
});

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------
test("[AW07] GitHub sign-in works only for a linked staff account; link-github (workflow) and Account → Link both link it once", async () => {
  const { service } = await fresh();
  const o = await owner(service);
  await withSite(service, async origin => {
    const stranger = browser(origin);
    assert.equal((await signInVia(stranger, "github", 424242)).result.location, "/admin/login?m=github_not_linked");

    // Workflow bootstrap: links the dispatching GitHub account to the owner.
    const outs = [];
    const run = argv => runOperator(argv, { env: { SPATIUM_OPERATOR: "gh-fixture" }, config: { product: CONFIG, databaseUrl: url, sslMode: "disable", host: "127.0.0.1", port: 0, webhookSecret: null, staticDir: null, loops: {}, trustProxy: false }, service, api: null, out: t => outs.push(t), err: t => outs.push(t), now });
    assert.equal(await run(["link-github", "--telegram-id", "7001", "--github-id", "424242", "--github-login", "fixture-gh-424242", "--reason", "fixture link"]), 0);
    assert.equal(await run(["link-github", "--telegram-id", "7999", "--github-id", "1", "--github-login", "x", "--reason", "fixture link"]), 3);
    const b = browser(origin);
    assert.equal((await signInVia(b, "github", 424242)).result.location, "/admin");
    assert.equal((await db.query("SELECT provider FROM vie_app.admin_sessions WHERE user_id = $1 AND revoked_at IS NULL", [o.user.userId])).rows[0].provider, "github");

    // The same GitHub account cannot be linked to a second user.
    const other = await user(service, 7301);
    await service.store.setRole(other.user.userId, "admin", true, "fixture", clock);
    assert.equal(await run(["link-github", "--telegram-id", "7301", "--github-id", "424242", "--github-login", "fixture-gh-424242", "--reason", "fixture link"]), 3);

    // Account → Link GitHub (signed in with Telegram) links a new account for that admin.
    const a = browser(origin);
    await signInVia(a, "telegram", 7301);
    const linked = await signInVia(a, "github", 515151, { start: "/admin/account/github/link" });
    assert.equal(linked.result.location, "/admin/account?m=github_linked");
    assert.equal((await service.admin.identities(other.user.userId))[0].subject, "515151");
    const gb = browser(origin);
    assert.equal((await signInVia(gb, "github", 515151)).result.location, "/admin");
  });
});

test("[AW08] retention prunes old admin sessions and expired sign-in requests", async () => {
  const { service } = await fresh();
  await owner(service);
  await withSite(service, async origin => {
    const b = browser(origin);
    await signInVia(b, "telegram", 7001);
    await browser(origin).get("/admin/auth/telegram/start"); // abandoned sign-in
  });
  await db.query("UPDATE vie_app.admin_sessions SET created_at = now() - interval '9 days', last_seen_at = now() - interval '8 days'");
  await db.query("UPDATE vie_app.admin_login_requests SET created_at = now() - interval '2 days', expires_at = now() - interval '2 days' + interval '5 minutes'");
  const r = (await db.query("SELECT vie_app.retention_prune() AS r")).rows[0].r;
  assert.equal(r.prunedAdminSessions, 1);
  assert.ok(r.prunedLoginRequests >= 2);
});

test("[AW09] market scanner: staff read its status; only the owner changes venues and settings (audited, validated by the database); forward start is refused without rights, then fixed once at the next 00:00 UTC", async () => {
  const { service, store } = await fresh();
  await owner(service);
  const support = await user(service, 7004);
  await store.setRole(support.user.userId, "support", true, "fixture", clock);
  await withSite(service, async origin => {
    const b = browser(origin);
    await signInVia(b, "telegram", 7001);
    const p = await b.get("/admin/scanner");
    assert.equal(p.status, 200);
    assert.match(p.text, /owner operational-risk acceptance is active/iu);
    assert.match(p.text, /not provider approval/u);
    assert.match(p.text, /every user · owner-risk accepted/u);
    assert.match(p.text, /Five-minute candles are source data only/u);
    assert.match(p.text, /Current interval \(minutes; 30–1435, divisible by 5\)/u);
    assert.doesNotMatch(p.text, /id="surge_5m_6h-enabled"/u, "5m source-only profile has no enable control");
    const csrf = await b.csrf("/admin/scanner");

    // Revoke the four scoped collection decisions: forward start must fail closed even while display remains active.
    await db.query(
      `INSERT INTO vie.owner_risk_acceptance_events (entitlement_id, territory_code, action, actor, reason)
       SELECT entitlement_id, 'NG', 'revoked', 'test_owner', 'CI verifies that collection can be independently revoked.'
         FROM vie.provider_entitlements
        WHERE territory_code = 'NG' AND purpose = 'private_forward_research'
          AND venue IN ('binance', 'bybit') AND product_type IN ('spot', 'linear_perpetual')`
    );
    assert.equal((await db.query("SELECT count(*)::int AS n FROM vie_app.v_scan_venues WHERE collection_rights")).rows[0].n, 0);
    assert.equal((await b.post("/admin/scanner/forward/start", { _csrf: csrf, confirm: "START", reason: "start tracking" })).location, "/admin/scanner?m=forward_no_rights");
    assert.equal((await b.post("/admin/scanner/forward/start", { _csrf: csrf, confirm: "start", reason: "start tracking" })).location, "/admin/scanner?m=invalid");
    assert.equal((await db.query("SELECT forward_start_at FROM vie.scan_settings")).rows[0].forward_start_at, null);

    // Venue switch and settings: owner only, audited; the database's CHECK constraints refuse bad values.
    assert.equal((await b.post("/admin/scanner/venues/bybit/spot", { _csrf: csrf, enabled: "off", reason: "pause bybit spot" })).location, "/admin/scanner?m=scanner_venue_off");
    assert.equal((await db.query("SELECT enabled FROM vie.scan_venues WHERE venue = 'bybit' AND product_type = 'spot'")).rows[0].enabled, false);
    assert.equal((await b.post("/admin/scanner/venues/okx/spot", { _csrf: csrf, enabled: "off", reason: "no such venue" })).status, 303);
    const form = { _csrf: csrf, enabled: "on", min_quote_volume_24h: "5000000", universe_size: "30", max_age_minutes: "15", reason: "tune the market universe" };
    assert.equal((await b.post("/admin/scanner/settings", form)).location, "/admin/scanner?m=scanner_unchanged");
    assert.equal((await b.post("/admin/scanner/settings", { ...form, min_quote_volume_24h: "6000000" })).location, "/admin/scanner?m=scanner_settings");
    const st = (await db.query("SELECT min_quote_volume_24h::text, universe_size, max_age_minutes FROM vie.scan_settings")).rows[0];
    assert.deepEqual([st.min_quote_volume_24h, st.universe_size, st.max_age_minutes], ["6000000", 30, 15]);
    assert.equal((await b.post("/admin/scanner/settings", { ...form, universe_size: "99" })).location, "/admin/scanner?m=invalid");
    assert.equal((await b.post("/admin/scanner/settings", { ...form, min_quote_volume_24h: "3;DROP" })).location, "/admin/scanner?m=invalid");
    assert.equal((await b.post("/admin/scanner/settings", { ...form, high_multiple: "6" })).location, "/admin/scanner?m=invalid", "scanner settings reject edits to the fixed high threshold");
    assert.equal((await b.post("/admin/scanner/settings", { ...form, critical_multiple: "16" })).location, "/admin/scanner?m=invalid", "scanner settings reject edits to the fixed critical threshold");
    assert.equal((await db.query("SELECT min_quote_volume_24h::text FROM vie.scan_settings")).rows[0].min_quote_volume_24h, "6000000");

    const ruleForm = { _csrf: csrf, enabled: "on", lookback_days: "7", alert_multiple: "3", cooldown_minutes: "120",
      min_baseline_turnover: "5000", reason: "Adjust the 30-minute comparison horizon." };
    assert.equal((await b.post("/admin/scanner/rules/surge_30m_3d", ruleForm)).location, "/admin/scanner?m=scanner_unchanged");
    assert.equal((await b.post("/admin/scanner/rules/surge_30m_3d", { ...ruleForm, lookback_days: "14" })).location, "/admin/scanner?m=surge_rule_updated");
    const rule = (await db.query("SELECT baseline_lookback_days, min_baseline_samples FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d'")).rows[0];
    assert.deepEqual([rule.baseline_lookback_days, rule.min_baseline_samples], [14, 14]);
    assert.equal((await b.post("/admin/scanner/rules/surge_30m_3d", { ...ruleForm, lookback_days: "6" })).location, "/admin/scanner?m=invalid", "30m baseline cannot be shorter than seven days");
    assert.equal((await b.post("/admin/scanner/rules/surge_30m_3d", { ...ruleForm, lookback_days: "15" })).location, "/admin/scanner?m=invalid", "30m baseline cannot exceed fourteen days");
    assert.equal((await b.post("/admin/scanner/rules/surge_30m_3d", { ...ruleForm, alert_multiple: "6" })).location, "/admin/scanner?m=invalid", "surge trigger cannot exceed fixed 5x high boundary");
    const currentRuleForm = { ...ruleForm, lookback_days: "14" };
    assert.equal((await b.post("/admin/scanner/rules/surge_30m_3d", { ...currentRuleForm, high_multiple: "15" })).location, "/admin/scanner?m=invalid", "high threshold is fixed at 5x and cannot be edited");
    assert.equal((await b.post("/admin/scanner/rules/surge_30m_3d", { ...currentRuleForm, critical_multiple: "16" })).location, "/admin/scanner?m=invalid", "critical threshold is fixed at 15x and cannot be edited");
    const createRuleForm = { _csrf: csrf, rule_id: "surge_test_30m", label: "Test 30-minute rule", window_minutes: "30",
      baseline_days: "7", alert_multiple: "3", cooldown_minutes: "120", min_baseline_turnover: "5000", reason: "test fixed severity boundaries" };
    assert.equal((await b.post("/admin/scanner/rules/create", { ...createRuleForm, high_multiple: "6" })).location, "/admin/scanner?m=invalid");
    assert.equal((await b.post("/admin/scanner/rules/create", { ...createRuleForm, critical_multiple: "16" })).location, "/admin/scanner?m=invalid");

    // Each built-in scanner interval enforces its own historical-average range at the admin boundary.
    for (const [ruleId, below, above] of [
      ["surge_1h_1_3d", "6", "15"],
      ["surge_4h_2w", "13", "31"],
      ["surge_1d_4w", "29", "181"]
    ]) {
      assert.equal((await b.post("/admin/scanner/rules/" + ruleId, { ...ruleForm, lookback_days: below })).location,
        "/admin/scanner?m=invalid", ruleId + " rejects a lookback below its supported range");
      assert.equal((await b.post("/admin/scanner/rules/" + ruleId, { ...ruleForm, lookback_days: above })).location,
        "/admin/scanner?m=invalid", ruleId + " rejects a lookback above its supported range");
    }

    // The old 5m rule remains a source-candle profile only: the UI hides its form and the route refuses re-enabling it.
    assert.equal((await b.post("/admin/scanner/rules/surge_5m_6h", {
      _csrf: csrf, enabled: "on", lookback_minutes: "360", alert_multiple: "3",
      cooldown_minutes: "30", min_baseline_turnover: "25000", reason: "5m is source data only"
    })).location, "/admin/scanner?m=invalid");
    assert.equal((await db.query("SELECT enabled FROM vie.scan_surge_rules WHERE rule_id='surge_5m_6h'")).rows[0].enabled, false);

    // The owner-facing custom interval form and server boundary both start at 30m.
    const custom = { _csrf: csrf, rule_id: "surge_15m_admin_ci", label: "15m must be rejected", window_minutes: "15",
      baseline_days: "14", alert_multiple: "3", cooldown_minutes: "120",
      min_baseline_turnover: "5000", reason: "CI verifies the 30m custom minimum and fixed severity tiers." };
    assert.equal((await b.post("/admin/scanner/rules/create", custom)).location, "/admin/scanner?m=invalid");
    assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.scan_surge_rules WHERE rule_id='surge_15m_admin_ci'")).rows[0].n, 0);
    assert.equal((await b.post("/admin/scanner/rules/create", { ...custom, rule_id: "surge_2h_admin_ci", label: "2h custom profile", window_minutes: "120" })).location, "/admin/scanner?m=surge_rule_created");
    assert.deepEqual((await db.query("SELECT window_minutes,baseline_lookback_days,high_multiple FROM vie.scan_surge_rules WHERE rule_id='surge_2h_admin_ci'")).rows[0],
      { window_minutes: 120, baseline_lookback_days: 14, high_multiple: "5" });

    const audited = (await db.query("SELECT action FROM vie_app.audit_log WHERE action LIKE 'scanner.%' ORDER BY audit_id")).rows.map(r => r.action);
    assert.deepEqual(audited, ["scanner.venue.set", "scanner.settings.update", "scanner.surge_rule.update", "scanner.surge_rule.create"]);

    // Support reads but cannot change anything.
    const s = browser(origin);
    await signInVia(s, "telegram", 7004);
    assert.equal((await s.get("/admin/scanner")).status, 200);
    const sc = await s.csrf("/admin/scanner");
    assert.match((await s.post("/admin/scanner/venues/bybit/spot", { _csrf: sc, enabled: "on", reason: "nope" })).location, /m=forbidden$/u);
    assert.match((await s.post("/admin/scanner/forward/start", { _csrf: sc, confirm: "START", reason: "nope" })).location, /m=forbidden$/u);
    assert.match((await s.post("/admin/scanner/rules/surge_30m_3d", { _csrf: sc, enabled: "off", lookback_days: "3", alert_multiple: "3", high_multiple: "5", cooldown_minutes: "120", min_baseline_turnover: "5000", reason: "nope" })).location, /m=forbidden$/u);

    // Reaccept only the owner's existing scoped collection decision (provider records remain pending).
    await db.query(
      `INSERT INTO vie.owner_risk_acceptance_events (entitlement_id, territory_code, action, actor, reason)
       SELECT entitlement_id, 'NG', 'accepted', 'test_owner', 'CI re-enables the exact owner-authorized collection scope.'
         FROM vie.provider_entitlements
        WHERE territory_code = 'NG' AND purpose = 'private_forward_research'
          AND venue IN ('binance', 'bybit') AND product_type IN ('spot', 'linear_perpetual')`
    );
    assert.equal((await db.query("SELECT count(*)::int AS n FROM vie_app.v_scan_venues WHERE collection_rights")).rows[0].n, 4);
    // Migration 026 added 8 NG order-book rows next to the 8 kline rows; all 16 stay provider-pending.
    const ngRights = "FROM vie.provider_entitlements WHERE territory_code = 'NG' AND purpose IN ('private_forward_research','third_party_display')";
    assert.equal((await db.query(`SELECT count(*)::int AS n ${ngRights} AND dataset = 'klines' AND rights_status <> 'approved'`)).rows[0].n, 8);
    assert.equal((await db.query(`SELECT count(*)::int AS n ${ngRights} AND dataset = 'orderbook' AND rights_status <> 'approved'`)).rows[0].n, 8);
    assert.equal((await db.query(`SELECT count(*)::int AS n ${ngRights} AND rights_status = 'approved'`)).rows[0].n, 0, "owner risk is never recorded as provider approval");
    assert.equal((await b.post("/admin/scanner/forward/start", { _csrf: csrf, confirm: "START", reason: "owner starts tracking" })).location, "/admin/scanner?m=forward_started");
    const fs = (await db.query("SELECT forward_start_at FROM vie.scan_settings")).rows[0].forward_start_at.getTime();
    assert.equal(fs, (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000);
    assert.equal((await b.post("/admin/scanner/forward/start", { _csrf: csrf, confirm: "START", reason: "again" })).location, "/admin/scanner?m=forward_already_set");
    assert.equal((await db.query("SELECT forward_start_at FROM vie.scan_settings")).rows[0].forward_start_at.getTime(), fs);
    const after = await b.get("/admin/scanner");
    assert.match(after.text, /every user · owner-risk accepted/u);
    assert.doesNotMatch(after.text, /Start forward-shadow tracking<\/button>/u);
  });
});
