import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { dataCheckString, parseInitData, signInitDataForTest, verifyInitData } from "../../packages/product/dist/index.js";

/**
 * AC-AUTH-01/02/03: Telegram Mini App initData validation (https://core.telegram.org/bots/webapps,
 * "Validating data received via the Mini App"). The fixture bot token is synthetic and never valid.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TOKEN = "123456789:AAFixtureTokenForTestsOnly_notReal0123";
const OTHER_TOKEN = "123456789:AAFixtureTokenForTestsOnly_notReal0124";
const NOW = 1_800_000_000;
const USER = JSON.stringify({ id: 4242424242, first_name: "Ada", last_name: "L", username: "ada_l", language_code: "en", is_premium: true, allows_write_to_pm: true });
const BASE = { auth_date: String(NOW - 10), chat_instance: "-8000000000000000001", chat_type: "private", query_id: "AAHdF6IQAAAAAN0XohDhrOrc", signature: "c2lnbmF0dXJlLWZpeHR1cmU", start_param: "signals", user: USER };
const opts = (nowSeconds = NOW) => ({ nowSeconds });

/** Independent reference signer written from the documentation, not from the implementation. */
function referenceSign(fields, token) {
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const dcs = Object.keys(fields).sort().map(k => k + "=" + fields[k]).join("\n");
  const hash = createHmac("sha256", secret).update(dcs).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

test("[P-INIT-01] valid initData signed per the documented procedure is accepted; fields are decoded", () => {
  for (const raw of [signInitDataForTest(BASE, TOKEN), referenceSign(BASE, TOKEN)]) {
    const r = verifyInitData(raw, TOKEN, opts());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.user.telegramUserId, "4242424242");
    assert.equal(r.user.username, "ada_l");
    assert.equal(r.user.isPremium, true);
    assert.equal(r.startParam, "signals");
    assert.equal(r.authDate, NOW - 10);
  }
  // data_check_string: sorted keys, LF-joined, hash excluded, `signature` included
  const pairs = parseInitData(signInitDataForTest(BASE, TOKEN));
  const dcs = dataCheckString(pairs);
  assert.equal(dcs.split("\n").length, Object.keys(BASE).length);
  assert.ok(dcs.includes("signature="));
  assert.ok(!dcs.includes("hash="));
});

/** AC-AUTH-01: >= 200 generated tamper cases, 100% rejected. */
function tamperCorpus() {
  const valid = signInitDataForTest(BASE, TOKEN);
  const params = new URLSearchParams(valid);
  const hash = params.get("hash");
  const cases = [];
  const rebuild = (mutate) => { const p = new URLSearchParams(valid); mutate(p); return p.toString(); };
  // 1) every hex position of the hash flipped (64)
  for (let i = 0; i < 64; i++) {
    const c = hash[i] === "0" ? "1" : "0";
    cases.push(["hash char " + i, rebuild(p => p.set("hash", hash.slice(0, i) + c + hash.slice(i + 1)))]);
  }
  // 2) every signed field: changed value, emptied, removed, case-flipped key (4 per field)
  for (const k of Object.keys(BASE)) {
    cases.push(["changed " + k, rebuild(p => p.set(k, p.get(k) + "x"))]);
    cases.push(["emptied " + k, rebuild(p => p.set(k, ""))]);
    cases.push(["removed " + k, rebuild(p => p.delete(k))]);
    cases.push(["renamed " + k, rebuild(p => { const v = p.get(k); p.delete(k); p.set(k.toUpperCase(), v); })]);
  }
  // 3) every user JSON field changed (identity, name, premium)
  const user = JSON.parse(USER);
  for (const k of Object.keys(user)) {
    const u = { ...user, [k]: typeof user[k] === "number" ? user[k] + 1 : typeof user[k] === "boolean" ? !user[k] : user[k] + "z" };
    cases.push(["user." + k, rebuild(p => p.set("user", JSON.stringify(u)))]);
  }
  cases.push(["user whitespace", rebuild(p => p.set("user", JSON.stringify(user, null, 1)))]);
  // 4) added fields (signed set grows) (20)
  for (let i = 0; i < 20; i++) cases.push(["added field " + i, rebuild(p => p.set("extra_" + i, "1"))]);
  // 5) auth_date shifted by +-1..20 s (the signature covers it) (80)
  for (let d = 1; d <= 40; d++) {
    cases.push(["auth_date +" + d, rebuild(p => p.set("auth_date", String(NOW - 10 + d)))]);
    cases.push(["auth_date -" + d, rebuild(p => p.set("auth_date", String(NOW - 10 - d)))]);
  }
  // 6) wrong key material
  cases.push(["signed with another bot token", signInitDataForTest(BASE, OTHER_TOKEN)]);
  cases.push(["secret key not derived via WebAppData", (() => { const h = createHmac("sha256", TOKEN).update(dataCheckString(new Map(Object.entries(BASE)))).digest("hex"); return new URLSearchParams({ ...BASE, hash: h }).toString(); })()]);
  cases.push(["hash over unsorted keys", (() => { const secret = createHmac("sha256", "WebAppData").update(TOKEN).digest(); const h = createHmac("sha256", secret).update(Object.entries(BASE).reverse().map(([k, v]) => k + "=" + v).join("\n")).digest("hex"); return new URLSearchParams({ ...BASE, hash: h }).toString(); })()]);
  cases.push(["hash including itself", (() => { const secret = createHmac("sha256", "WebAppData").update(TOKEN).digest(); const h = createHmac("sha256", secret).update(Object.keys(BASE).sort().map(k => k + "=" + BASE[k]).concat(["hash=" + hash]).join("\n")).digest("hex"); return new URLSearchParams({ ...BASE, hash: h }).toString(); })()]);
  // 7) structural attacks
  cases.push(["missing hash", rebuild(p => p.delete("hash"))]);
  cases.push(["uppercase hash", rebuild(p => p.set("hash", hash.toUpperCase()))]);
  cases.push(["short hash", rebuild(p => p.set("hash", hash.slice(0, 63)))]);
  cases.push(["long hash", rebuild(p => p.set("hash", hash + "0"))]);
  cases.push(["base64 hash", rebuild(p => p.set("hash", Buffer.from(hash, "hex").toString("base64")))]);
  cases.push(["duplicate user (second differs)", valid + "&user=" + encodeURIComponent(JSON.stringify({ ...user, id: 1 }))]);
  cases.push(["duplicate hash", valid + "&hash=" + hash]);
  cases.push(["bare key", valid + "&orphan"]);
  cases.push(["bad percent-encoding", valid.replace("auth_date=", "auth_date=%ZZ")]);
  cases.push(["empty", ""]);
  cases.push(["oversized", valid + "&pad=" + "a".repeat(5000)]);
  cases.push(["initDataUnsafe-style JSON", JSON.stringify({ user, auth_date: NOW, hash })]);
  cases.push(["bot user", referenceSign({ ...BASE, user: JSON.stringify({ ...user, is_bot: true }) }, TOKEN)]);
  cases.push(["user id zero", referenceSign({ ...BASE, user: JSON.stringify({ ...user, id: 0 }) }, TOKEN)]);
  cases.push(["user id string", referenceSign({ ...BASE, user: JSON.stringify({ ...user, id: "4242424242" }) }, TOKEN)]);
  cases.push(["user not JSON", referenceSign({ ...BASE, user: "{id:1" }, TOKEN)]);
  cases.push(["user array", referenceSign({ ...BASE, user: "[1]" }, TOKEN)]);
  cases.push(["no first name", referenceSign({ ...BASE, user: JSON.stringify({ id: 5 }) }, TOKEN)]);
  cases.push(["no user (signed)", referenceSign((({ user: _u, ...rest }) => rest)(BASE), TOKEN)]);
  cases.push(["no auth_date (signed)", referenceSign((({ auth_date: _a, ...rest }) => rest)(BASE), TOKEN)]);
  cases.push(["non-numeric auth_date (signed)", referenceSign({ ...BASE, auth_date: "1.8e9" }, TOKEN)]);
  return cases;
}

test("[P-INIT-02] AC-AUTH-01: 100% of >= 200 generated tamper cases are rejected", () => {
  const cases = tamperCorpus();
  assert.ok(cases.length >= 200, "corpus size " + cases.length);
  const accepted = cases.filter(([, raw]) => verifyInitData(raw, TOKEN, opts()).ok);
  assert.deepEqual(accepted.map(([n]) => n), []);
  assert.equal(new Set(cases.map(([n]) => n)).size, cases.length, "case names are unique");
});

test("[P-INIT-03] AC-AUTH-02: stale and future-dated auth_date are rejected with an injected clock (boundaries exact)", () => {
  const at = authDate => signInitDataForTest({ ...BASE, auth_date: String(authDate) }, TOKEN);
  assert.equal(verifyInitData(at(NOW - 300), TOKEN, opts()).ok, true, "exactly max age is accepted");
  assert.deepEqual(verifyInitData(at(NOW - 301), TOKEN, opts()), { ok: false, reason: "stale" });
  assert.equal(verifyInitData(at(NOW + 30), TOKEN, opts()).ok, true, "within the 30 s skew");
  assert.deepEqual(verifyInitData(at(NOW + 31), TOKEN, opts()), { ok: false, reason: "future_dated" });
  assert.deepEqual(verifyInitData(at(NOW - 86_400), TOKEN, opts()), { ok: false, reason: "stale" });
  assert.deepEqual(verifyInitData(at(NOW - 60), TOKEN, { nowSeconds: NOW, maxAgeSeconds: 30 }), { ok: false, reason: "stale" });
  // replaying captured initData later fails purely on time
  const captured = at(NOW);
  assert.equal(verifyInitData(captured, TOKEN, opts(NOW + 300)).ok, true);
  assert.equal(verifyInitData(captured, TOKEN, opts(NOW + 301)).ok, false);
});

test("[P-INIT-04] no or malformed bot token fails closed", () => {
  const raw = signInitDataForTest(BASE, TOKEN);
  for (const t of [null, "", "not-a-token", "123:short"]) assert.deepEqual(verifyInitData(raw, t, opts()), { ok: false, reason: "no_bot_token" });
});

test("[P-INIT-05] AC-AUTH-03: initDataUnsafe is never read by product code or the Mini App", () => {
  const walk = (dir, out = []) => {
    for (const n of readdirSync(dir)) {
      if (["node_modules", "dist", ".git"].includes(n)) continue;
      const f = path.join(dir, n);
      if (statSync(f).isDirectory()) walk(f, out); else if (/\.(ts|tsx|mjs|js|html)$/u.test(n)) out.push(f);
    }
    return out;
  };
  const roots = ["packages/product", "apps/product", "apps/miniapp"].map(r => path.join(ROOT, r)).filter(r => { try { return statSync(r).isDirectory(); } catch { return false; } });
  const files = roots.flatMap(r => walk(r));
  assert.ok(files.length > 10);
  const offenders = files.filter(f => /initDataUnsafe/u.test(readFileSync(f, "utf8").replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, ""))).map(f => path.relative(ROOT, f));
  assert.deepEqual(offenders, []);
});
