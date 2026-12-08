import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";

import { COUPON_CODE_PATTERN, generateCouponCode, normalizeCouponCode, parseCouponRedeem, renderCouponGift, renderNoPayments, renderPlan, renderRedeem, renderTerms } from "../../packages/product/dist/index.js";
import { OAuthError, JwksCache, githubAuthorizeUrl, pkceChallenge, telegramAuthorizeUrl, verifyTelegramIdToken } from "../../apps/product/dist/admin-web/oauth.js";
import { esc, html, raw } from "../../apps/product/dist/admin-web/html.js";
import { adminConfig } from "../../apps/product/dist/config.js";

const NOW = Date.UTC(2027, 0, 31, 12, 0, 0);
const CLIENT_ID = "8123456789";
const b64 = v => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

/** Test-only key pairs generated per run; signatures are made the way an OpenID provider makes them. */
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = (k, kid, alg) => ({ ...k.publicKey.export({ format: "jwk" }), kid, alg, use: "sig" });
const keys = [jwk(rsa, "k-rsa", "RS256"), jwk(ec, "k-ec", "ES256")];
const fetchJwks = (list = keys) => {
  const calls = [];
  const fn = async url => { calls.push(url); return { ok: true, status: 200, json: async () => ({ keys: list }) }; };
  return { fn, calls };
};
const claims = (over = {}) => ({ iss: "https://oauth.telegram.org", aud: CLIENT_ID, sub: "x", id: 123456789, name: "Ada", preferred_username: "ada", iat: NOW / 1000 - 5, exp: NOW / 1000 + 300, ...over });
function token(c, { kid = "k-rsa", alg = "RS256", key = rsa.privateKey, header = {} } = {}) {
  const h = b64({ alg, kid, typ: "JWT", ...header });
  const p = b64(c);
  const data = Buffer.from(h + "." + p);
  const sig = alg === "ES256" ? sign("sha256", data, { key, dsaEncoding: "ieee-p1363" }) : sign("sha256", data, key);
  return h + "." + p + "." + sig.toString("base64url");
}
const rejects = async (p, code) => assert.rejects(p, e => e instanceof OAuthError && e.code === code, code);

test("[ADM-OIDC-01] a valid RS256 or ES256 Telegram ID token yields the numeric Telegram id and profile", async () => {
  const { fn } = fetchJwks();
  const jwks = new JwksCache(fn);
  const r = await verifyTelegramIdToken(token(claims()), CLIENT_ID, jwks, NOW);
  assert.deepEqual(r, { telegramUserId: "123456789", name: "Ada", username: "ada" });
  const e = await verifyTelegramIdToken(token(claims({ id: "42", aud: [CLIENT_ID, "x"] }), { kid: "k-ec", alg: "ES256", key: ec.privateKey }), CLIENT_ID, jwks, NOW);
  assert.equal(e.telegramUserId, "42");
});

test("[ADM-OIDC-02] forged, mis-addressed, expired or malformed tokens are refused", async () => {
  const jwks = new JwksCache(fetchJwks().fn);
  await rejects(verifyTelegramIdToken(token(claims(), { key: other.privateKey }), CLIENT_ID, jwks, NOW), "id_token_signature_invalid");
  await rejects(verifyTelegramIdToken(token(claims({ iss: "https://evil.example" })), CLIENT_ID, jwks, NOW), "id_token_issuer_invalid");
  await rejects(verifyTelegramIdToken(token(claims({ aud: "999" })), CLIENT_ID, jwks, NOW), "id_token_audience_invalid");
  await rejects(verifyTelegramIdToken(token(claims({ exp: NOW / 1000 - 120 })), CLIENT_ID, jwks, NOW), "id_token_expired");
  await rejects(verifyTelegramIdToken(token(claims({ iat: NOW / 1000 + 600 })), CLIENT_ID, jwks, NOW), "id_token_not_yet_valid");
  await rejects(verifyTelegramIdToken(token(claims({ id: undefined })), CLIENT_ID, jwks, NOW), "telegram_id_claim_missing");
  await rejects(verifyTelegramIdToken(token(claims({ id: "0x10" })), CLIENT_ID, jwks, NOW), "telegram_id_claim_missing");
  await rejects(verifyTelegramIdToken(token(claims(), { header: { alg: "none" } }), CLIENT_ID, jwks, NOW), "id_token_alg_unsupported");
  await rejects(verifyTelegramIdToken(token(claims(), { header: { alg: "HS256" } }), CLIENT_ID, jwks, NOW), "id_token_alg_unsupported");
  // An RSA key presented with an EC algorithm (key confusion) is refused before verification.
  await rejects(verifyTelegramIdToken(token(claims(), { kid: "k-rsa", alg: "ES256", key: ec.privateKey }), CLIENT_ID, jwks, NOW), "id_token_key_mismatch");
  await rejects(verifyTelegramIdToken("a.b", CLIENT_ID, jwks, NOW), "id_token_malformed");
  await rejects(verifyTelegramIdToken("a.b.c d", CLIENT_ID, jwks, NOW), "id_token_malformed");
  await rejects(verifyTelegramIdToken(token(claims(), { kid: "unknown" }), CLIENT_ID, jwks, NOW), "jwks_key_not_found");
});

test("[ADM-OIDC-03] the JWKS is cached and refreshed once for an unknown key id", async () => {
  const { fn, calls } = fetchJwks();
  const jwks = new JwksCache(fn);
  await verifyTelegramIdToken(token(claims()), CLIENT_ID, jwks, NOW);
  await verifyTelegramIdToken(token(claims()), CLIENT_ID, jwks, NOW + 1000);
  assert.equal(calls.length, 1);
  await rejects(verifyTelegramIdToken(token(claims(), { kid: "rotated" }), CLIENT_ID, jwks, NOW + 2000), "jwks_key_not_found");
  assert.equal(calls.length, 2);
  const down = new JwksCache(async () => ({ ok: false, status: 503, json: async () => ({}) }));
  await rejects(verifyTelegramIdToken(token(claims()), CLIENT_ID, down, NOW), "jwks_unavailable");
});

test("[ADM-OIDC-04] authorize URLs carry state, PKCE S256 and no extra GitHub scope", () => {
  const verifier = "v".repeat(43);
  const t = new URL(telegramAuthorizeUrl({ clientId: CLIENT_ID, clientSecret: "s" }, "https://x.test/admin/auth/telegram/callback", "st", verifier));
  assert.equal(t.origin + t.pathname, "https://oauth.telegram.org/auth");
  assert.equal(t.searchParams.get("scope"), "openid profile");
  assert.equal(t.searchParams.get("code_challenge"), pkceChallenge(verifier));
  assert.equal(t.searchParams.get("code_challenge_method"), "S256");
  assert.equal(t.searchParams.get("state"), "st");
  assert.equal(t.searchParams.get("client_secret"), null);
  const g = new URL(githubAuthorizeUrl({ clientId: "Iv1", clientSecret: "s" }, "https://x.test/admin/auth/github/callback", "st", verifier));
  assert.equal(g.searchParams.get("scope"), null);
  assert.equal(g.searchParams.get("allow_signup"), "false");
  assert.equal(g.searchParams.get("client_secret"), null);
  // RFC 7636 appendix B test vector.
  assert.equal(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("[ADM-HTML-01] templates escape every interpolated value unless it is explicitly marked safe", () => {
  const evil = `<script>alert(1)</script>"' onmouseover=x \``;
  const out = html`<p title="${evil}">${evil}${[evil, raw("<b>ok</b>")]}</p>`.html;
  assert.ok(!out.includes("<script>"));
  assert.ok(!/"[^"]*onmouseover/u.test(out.replace(/&#\d+;/gu, "")) || !out.includes('" onmouseover'));
  assert.ok(out.includes("<b>ok</b>"));
  assert.equal(esc("a&b<c>\"'`="), "a&#38;b&#60;c&#62;&#34;&#39;&#96;&#61;");
  assert.equal(html`${null}${undefined}${false}`.html, "");
});

test("[ADM-CPN-01] coupon codes are normalised, validated and generated from an unambiguous alphabet", () => {
  assert.equal(normalizeCouponCode("  spx_ab12 cd34 "), "SPX-AB12-CD34");
  for (let i = 0; i < 200; i++) {
    const c = generateCouponCode();
    assert.match(c, /^SPX-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/u);
    assert.ok(COUPON_CODE_PATTERN.test(c));
  }
  assert.ok(!COUPON_CODE_PATTERN.test("-ABC"));
  assert.ok(!COUPON_CODE_PATTERN.test("AB"));
  assert.deepEqual(parseCouponRedeem({ code: "spx-ab12-cd34" }), { code: "spx-ab12-cd34" });
  for (const bad of [{}, { code: "" }, { code: "abc" }, { code: "a".repeat(41) }, { code: "<x>!" }, { code: "SPX-1", extra: 1 }, null, "SPX"]) {
    assert.throws(() => parseCouponRedeem(bad), undefined, JSON.stringify(bad));
  }
});

test("[ADM-BOT-01] while payments are locked the bot shows no prices, trials or payment terms", () => {
  const plan = renderPlan({ tier: "free", until: null, trialState: "eligible", purchasable: [{ label: "Monthly", priceStars: 3000 }], paymentsEnabled: false, recurringNote: "x", couponsEnabled: true }, "https://m.test/");
  assert.ok(!/Stars|Trial|trial|price|buy|Buy|subscri/u.test(plan.text), plan.text);
  assert.match(plan.text, /\/redeem/u);
  const noCoupons = renderPlan({ tier: "free", until: null, trialState: "eligible", purchasable: [], paymentsEnabled: false, recurringNote: null, couponsEnabled: false }, null);
  assert.ok(!/redeem/u.test(noCoupons.text));
  const terms = renderTerms(null, false);
  assert.ok(!/Stars|refund|payment/iu.test(terms.text), terms.text);
  assert.match(renderTerms(null, true).text, /Stars/u);
  assert.ok(!/Stars/u.test(renderNoPayments().text));
});

test("[ADM-BOT-02] /redeem replies explain each outcome without leaking whether other users redeemed", () => {
  assert.match(renderRedeem({ ok: true, proDays: 30, endsAt: "2027-03-02T12:00:00.000Z" }, null).text, /30 days, until 2027-03-02 12:00 UTC/u);
  for (const reason of ["usage", "invalid_code", "unknown_code", "coupon_disabled", "coupon_not_started", "coupon_expired", "coupon_exhausted", "already_redeemed", "coupons_disabled", "too_many_attempts", "user_not_active"]) {
    const t = renderRedeem({ ok: false, reason }, null).text;
    assert.ok(t.length > 10 && t.length < 400, reason);
    assert.ok(!/usr_|cpn_/u.test(t), reason);
  }
});

test("[ADM-CFG-01] the admin website needs an https origin and complete provider credentials", () => {
  const base = { SPATIUM_TELEGRAM_LOGIN_CLIENT_SECRET: "tg-secret-value" };
  const c = adminConfig(base, "production", "https://spatium.example/", "8123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(c.origin, "https://spatium.example");
  assert.equal(c.telegram.clientId, "8123456789");
  assert.equal(c.github, null);
  assert.equal(c.secureCookies, true);
  assert.equal(adminConfig({}, "production", "https://spatium.example/", "8123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").telegram, null);
  assert.throws(() => adminConfig({ ...base, SPATIUM_ADMIN_ORIGIN: "http://spatium.example" }, "production", null, "8123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"));
  assert.throws(() => adminConfig({ ...base, SPATIUM_GITHUB_CLIENT_ID: "Iv1.abc" }, "production", "https://spatium.example/", "8123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"));
  const g = adminConfig({ ...base, SPATIUM_GITHUB_CLIENT_ID: "Ov23liFixture0000000", SPATIUM_GITHUB_CLIENT_SECRET: "0123456789abcdef0123456789abcdef01234567" }, "production", "https://spatium.example/", "8123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(g.github.clientId, "Ov23liFixture0000000");
});

test("[ADM-CPN-02] a code sent by an admin names the promotion, the code, the Pro days and how to redeem; a paused code reads as paused", () => {
  const g = renderCouponGift({ code: "PARTNER-X", promotion: "Partner X", proDays: 30, validUntilMs: Date.parse("2027-01-31T23:59:59Z") }, "https://app.example/");
  assert.match(g.text, /Partner X/u);
  assert.match(g.text, /Code: PARTNER-X/u);
  assert.match(g.text, /SPATIUM Pro for 30 days/u);
  assert.match(g.text, /Redeem by 2027-01-31 23:59 UTC/u);
  assert.match(g.text, /\/redeem PARTNER-X or in the Mini App/u);
  assert.equal(g.buttons[0][0].webAppUrl, "https://app.example/#/account");
  const plain = renderCouponGift({ code: "ONE-DAY", promotion: "Test", proDays: 1, validUntilMs: null }, null);
  assert.match(plain.text, /for 1 day from/u);
  assert.doesNotMatch(plain.text, /Redeem by|Mini App/u);
  assert.deepEqual(plain.buttons, []);
  assert.match(renderRedeem({ ok: false, reason: "coupon_disabled" }, null).text, /paused/u);
  assert.doesNotMatch(g.text, /Stars|price|pay/iu);
});
