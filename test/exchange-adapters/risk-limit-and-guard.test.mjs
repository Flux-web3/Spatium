import assert from "node:assert/strict";
import test from "node:test";

import { PublicJsonHttpClient, RiskLimitPayloadError, assertPublicMarketDataRequest, parseBybitRiskLimits } from "../../packages/exchange-adapters/dist/index.js";

// SYNTHETIC fixture shaped like the documented Bybit V5 risk-limit response; not exchange data.
const tier = (id, value, mmr, imr, lev, lowest = 0, mmd = "0") => ({ id, symbol: "BTCUSDT", riskLimitValue: value, maintenanceMargin: mmr, initialMargin: imr,
  isLowestRisk: lowest, maxLeverage: lev, mmDeduction: mmd });
const payload = (list, extra = {}) => ({ retCode: 0, retMsg: "OK", result: { category: "linear", list, nextPageCursor: "" }, retExtInfo: {}, time: 1767225600000, ...extra });

test("[9] Bybit risk-limit payloads are validated exactly before use", () => {
  const parsed = parseBybitRiskLimits(payload([tier(2, "4000000", "0.01", "0.02", "50.00"), tier(1, "2000000", "0.005", "0.01", "100.00", 1, "")]));
  const tiers = parsed.bySymbol.get("BTCUSDT");
  assert.deepEqual(tiers.map(t => t.riskId), [1, 2], "sorted by risk-limit value");
  assert.equal(tiers[0].maintenanceMarginDeduction, null, "empty deduction is unknown, never zero");
  assert.equal(parsed.semanticsVerified, false);
  const bad = [
    [payload([{ ...tier(1, "1", "0.005", "0.01", "100", 1), extra: 1 }]), /unexpected field/],
    [payload([tier(1, "1e6", "0.005", "0.01", "100", 1)]), /decimal/],
    [payload([tier(1, "1000", "0.02", "0.01", "100", 1)]), /below maintenanceMargin/],
    [payload([tier(1, "1000", "0.005", "0.01", "100", 1), tier(1, "2000", "0.01", "0.02", "50")]), /duplicated/],
    [payload([tier(1, "1000", "0.005", "0.01", "100", 0)]), /isLowestRisk/],
    [payload([tier(1, "1000", "0.01", "0.02", "100", 1), tier(2, "2000", "0.005", "0.03", "50")]), /decreases/],
    [payload([tier(1, "1000", "0.005", "0.01", "50", 1), tier(2, "2000", "0.01", "0.02", "100")]), /increases/],
    [{ ...payload([tier(1, "1000", "0.005", "0.01", "100", 1)]), retCode: 10001 }, /retCode/],
    [{ retCode: 0, result: { category: "inverse", list: [tier(1, "1000", "0.005", "0.01", "100", 1)] } }, /linear/],
    [payload([{ ...tier(1, "1000", "0.005", "0.01", "100", 1), maxLeverage: undefined }]), /missing|decimal/]
  ];
  for (const [input, pattern] of bad) assert.throws(() => parseBybitRiskLimits(input), err => err instanceof RiskLimitPayloadError && pattern.test(err.message));
});

test("[8][24] signed USER_DATA, account and credential requests are refused before any network call", async () => {
  for (const p of ["/fapi/v1/leverageBracket", "/fapi/v2/account", "/api/v3/account", "/api/v3/order", "/sapi/v1/capital/config/getall", "/v5/account/wallet-balance",
    "/v5/position/list", "/v5/order/create", "/v5/market/risk-limit"]) {
    assert.throws(() => assertPublicMarketDataRequest(new URL("https://example.com" + p)), /Refused/, p);
  }
  assert.throws(() => assertPublicMarketDataRequest(new URL("https://api.binance.com/api/v3/klines?signature=abc")), /signature/);
  assert.throws(() => assertPublicMarketDataRequest(new URL("https://api.binance.com/api/v3/klines?apiKey=x")), /apiKey/);
  assertPublicMarketDataRequest(new URL("https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1d"));
  assertPublicMarketDataRequest(new URL("https://api.bybit.com/v5/market/kline?category=linear&symbol=BTCUSDT"));
  let calls = 0;
  const client = new PublicJsonHttpClient({ fetchImpl: async () => { calls += 1; return new Response("{}"); } });
  await assert.rejects(() => client.getJson("https://fapi.binance.com", "/fapi/v1/leverageBracket", { symbol: "BTCUSDT" }), /Refused/);
  assert.equal(calls, 0, "the signed endpoint is never called");
});
