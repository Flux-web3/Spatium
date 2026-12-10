import assert from "node:assert/strict";
import test from "node:test";
import { liveMarketPrices } from "../../packages/product/dist/index.js";

test("[MKT-LIVE-01] Binance and Bybit spot and linear tickers normalize into exchange-scoped live prices", async () => {
  const originalFetch = globalThis.fetch;
  const now = Date.now();
  const fixtures = new Map([
    ["api.binance.com/api/v3/ticker/24hr", [{ symbol: "BTCUSDT", lastPrice: "67123.45", priceChangePercent: "2.50", quoteVolume: "1234567" }]],
    ["fapi.binance.com/fapi/v1/ticker/24hr", [{ symbol: "ETHUSDT", lastPrice: "3456.78", priceChangePercent: "-1.25", quoteVolume: "7654321" }]],
    ["fapi.binance.com/fapi/v1/premiumIndex", [{ symbol: "BTCUSDT", markPrice: "67120.00" }]],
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
    assert.equal(result.sources, 5);
    assert.equal(result.prices.get("binance:spot:BTCUSDT")?.lastPrice, "67123.45");
    assert.equal(result.prices.get("binance:linear_perpetual:ETHUSDT")?.change24hPct, "-1.2500");
    assert.equal(result.prices.get("binance:linear_perpetual:BTCUSDT")?.lastPrice, "67120.00");
    assert.equal(result.prices.get("binance:linear_perpetual:BTCUSDT")?.priceType, "mark");
    assert.equal(result.prices.get("bybit:spot:BTCUSDT")?.change24hPct, "1.2500");
    assert.equal(result.prices.get("bybit:linear_perpetual:ETHUSDT")?.change24hPct, "-0.5000");
    assert.equal(result.prices.size, 5);
    assert.equal(result.asOf, new Date(now).toISOString());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[MKT-LIVE-02] Binance location restrictions are surfaced instead of being treated as empty ticker data", async () => {
  const originalFetch = globalThis.fetch;
  const restricted = { code: 0, msg: "Service unavailable from a restricted location according to Eligibility terms." };
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.includes("fapi.binance.com")) return new Response(JSON.stringify(restricted), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("api.binance.com")) return new Response(JSON.stringify([{ symbol: "BTCUSDT", lastPrice: "67000", priceChangePercent: "1.0", quoteVolume: "1000" }]), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ retCode: 0, result: { list: [{ symbol: "BTCUSDT", lastPrice: "67001", price24hPcnt: "0.01", turnover24h: "1000" }] } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await liveMarketPrices(Date.now() + 10_000);
    assert.equal(result.binancePerpetualState, "restricted_location");
    assert.equal([...result.prices.keys()].some(key => key.startsWith("binance:linear_perpetual:")), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
