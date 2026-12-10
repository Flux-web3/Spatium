import assert from "node:assert/strict";
import test from "node:test";
import { liveMarketPrices } from "../../packages/product/dist/index.js";

test("[MKT-LIVE-01] Binance Spot and both Bybit markets normalize into exchange-scoped live prices", async () => {
  const originalFetch = globalThis.fetch;
  const now = Date.now();
  const fixtures = new Map([
    ["api.binance.com/api/v3/ticker/24hr", [{ symbol: "BTCUSDT", lastPrice: "67123.45", priceChangePercent: "2.50", quoteVolume: "1234567" }]],
    ["category=spot", { retCode: 0, result: { list: [{ symbol: "BTCUSDT", lastPrice: "67125.00", price24hPcnt: "0.0125", turnover24h: "2345678" }] } }],
    ["category=linear", { retCode: 0, result: { list: [{ symbol: "ETHUSDT", lastPrice: "3458.00", price24hPcnt: "-0.005", turnover24h: "8765432" }] } }]
  ]);
  globalThis.fetch = async input => {
    const url = String(input);
    const entry = [...fixtures].find(([key]) => url.includes(key));
    return new Response(JSON.stringify(entry?.[1] ?? []), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await liveMarketPrices(now);
    assert.equal(result.sources, 3);
    assert.equal(result.prices.get("binance:spot:BTCUSDT")?.lastPrice, "67123.45");
    assert.equal(result.prices.get("bybit:spot:BTCUSDT")?.change24hPct, "1.2500");
    assert.equal(result.prices.get("bybit:linear_perpetual:ETHUSDT")?.change24hPct, "-0.5000");
    assert.equal(result.prices.size, 3);
    assert.equal(result.binancePerpetualState, "restricted_location");
    assert.equal(result.asOf, new Date(now).toISOString());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[MKT-LIVE-02] Binance Futures endpoints are not called while the current access region is restricted", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = async input => {
    const url = String(input);
    requested.push(url);
    if (url.includes("api.binance.com")) return new Response(JSON.stringify([{ symbol: "BTCUSDT", lastPrice: "67000", priceChangePercent: "1.0", quoteVolume: "1000" }]), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ retCode: 0, result: { list: [{ symbol: "BTCUSDT", lastPrice: "67001", price24hPcnt: "0.01", turnover24h: "1000" }] } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await liveMarketPrices(Date.now() + 10_000);
    assert.equal(result.binancePerpetualState, "restricted_location");
    assert.equal(requested.some(url => url.includes("fapi.binance.com")), false);
    assert.equal([...result.prices.keys()].some(key => key.startsWith("binance:linear_perpetual:")), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
