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
  for (const file of source.filter(f => !f.endsWith("public-endpoint-guard.ts"))) {
    const text = readFileSync(file, "utf8");
    for (const pattern of forbidden) assert.doesNotMatch(text, pattern, path.relative(ROOT, file) + " matches " + pattern);
  }
  // The only runtime mention of leverageBracket is the refusal guard.
  const mentions = source.filter(f => readFileSync(f, "utf8").includes("leverageBracket")).map(f => path.relative(ROOT, f)).sort();
  assert.deepEqual(mentions, ["packages/exchange-adapters/src/public-endpoint-guard.ts"]);
});

test("[25] no MAVI or non-crypto market scope in code, schema or config", () => {
  const scope = [/\bMAVI\b/u, /\b(forex|FX market|metals|commodit(y|ies)|equit(y|ies) market|CFD|XAUUSD|EURUSD)\b/iu];
  for (const file of [...source, ...files(path.join(ROOT, "config"))]) {
    const text = readFileSync(file, "utf8").replaceAll("VIE-MAVI", "").replaceAll("vie-mavi", "");
    for (const pattern of scope) assert.doesNotMatch(text, pattern, path.relative(ROOT, file) + " matches " + pattern);
  }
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
