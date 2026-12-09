import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { dataClassOf } from "../../apps/worker/dist/performance-service.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
function files(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (["node_modules", "dist", ".git"].includes(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) files(full, out); else if (/\.(ts|mjs|sql|sh|json|md)$/u.test(name)) out.push(full);
  }
  return out;
}
const source = [...files(path.join(ROOT, "packages")), ...files(path.join(ROOT, "apps")), ...files(path.join(ROOT, "db")), ...files(path.join(ROOT, "scripts"))]
  .filter(f => !f.endsWith(".md"));

test("[24] no API key, signature, secret or private account endpoint is used by runtime code", () => {
  const forbidden = [/X-MBX-APIKEY/iu, /X-BAPI-API-KEY/iu, /X-BAPI-SIGN/iu, /createHmac/u, /HMAC_SHA256/iu, /apiSecret/iu, /api_secret/iu, /listenKey/u];
  // The guard itself lists forbidden paths in its deny-list; everything else must not mention them.
  // Telegram Mini App initData verification is the one sanctioned HMAC use: it verifies Telegram's signature
  // over user data with a key derived from the bot token (https://core.telegram.org/bots/webapps). It never
  // signs exchange requests. It may use createHmac and nothing else on the list, and no other file may.
  const INIT_DATA = "packages/product/src/init-data.ts";
  // The second sanctioned use derives a PostgreSQL SCRAM-SHA-256 password verifier client-side (RFC 5802), so a
  // database login password never appears in SQL. It signs no request and touches no exchange.
  const SCRAM = "packages/persistence/src/login-role.ts";
  for (const file of source.filter(f => !f.endsWith("public-endpoint-guard.ts"))) {
    const rel = path.relative(ROOT, file);
    const text = readFileSync(file, "utf8");
    for (const pattern of forbidden) {
      if ((rel === INIT_DATA || rel === SCRAM) && pattern.source === "createHmac") continue;
      assert.doesNotMatch(text, pattern, rel + " matches " + pattern);
    }
  }
  const hmacUsers = source.filter(f => /createHmac/u.test(readFileSync(f, "utf8"))).map(f => path.relative(ROOT, f)).sort();
  assert.deepEqual(hmacUsers, [SCRAM, INIT_DATA]);
  const scram = readFileSync(path.join(ROOT, SCRAM), "utf8");
  assert.doesNotMatch(scram, /\bfetch\(/u, "the SCRAM verifier makes no network calls");
  assert.match(scram, /"Client Key"/u);
  const initData = readFileSync(path.join(ROOT, INIT_DATA), "utf8");
  assert.match(initData, /createHmac\("sha256", "WebAppData"\)/u, "the secret key is HMAC-SHA256(\"WebAppData\", bot_token)");
  assert.match(initData, /timingSafeEqual/u, "the hash comparison is constant-time");
  assert.doesNotMatch(initData, /\bfetch\(/u, "initData verification makes no network calls");
  // The only runtime mention of leverageBracket is the refusal guard.
  const mentions = source.filter(f => readFileSync(f, "utf8").includes("leverageBracket")).map(f => path.relative(ROOT, f)).sort();
  assert.deepEqual(mentions, ["packages/exchange-adapters/src/public-endpoint-guard.ts"]);
});

test("[25] no MAVI or non-crypto market scope in code, schema or config", () => {
  const scope = [/\bMAVI\b/u, /\b(forex|FX market|metals|commodit(y|ies)|equit(y|ies) market|CFD|XAUUSD|EURUSD)\b/iu];
  const exclusionMigrations = source.filter(f => f.endsWith("/019_crypto_only_market_universe.up.sql") || f.endsWith("/019_crypto_only_market_universe.down.sql"));
  const scopedSource = source.filter(f => !exclusionMigrations.includes(f));
  for (const file of [...scopedSource, ...files(path.join(ROOT, "config"))]) {
    const text = readFileSync(file, "utf8").replaceAll("VIE-MAVI", "").replaceAll("vie-mavi", "");
    for (const pattern of scope) assert.doesNotMatch(text, pattern, path.relative(ROOT, file) + " matches " + pattern);
  }
  assert.equal(exclusionMigrations.length, 2, "the only non-crypto references are in the explicit exclusion migration");
  const exclusionUp = readFileSync(path.join(ROOT, "db/migrations/019_crypto_only_market_universe.up.sql"), "utf8");
  assert.match(exclusionUp, /scan_excluded_bases/u);
  assert.ok(exclusionUp.includes("NOT vie.scan_excluded_base"));
  const venues = readFileSync(path.join(ROOT, "packages/domain/src/market-data.ts"), "utf8");
  assert.match(venues, /export type Venue = "binance" \| "bybit";/);
  assert.match(venues, /export type ProductType = "spot" \| "linear_perpetual";/);
});

test("[21] synthetic and imported data can never be classed as exchange data", () => {
  assert.equal(dataClassOf("fixture", true), "synthetic");
  assert.equal(dataClassOf("exchange_rest", false), "synthetic", "test candles in an exchange series stay synthetic");
  assert.equal(dataClassOf("local_import", true), "local_import");
  assert.equal(dataClassOf("exchange_rest", true), "exchange");
});
