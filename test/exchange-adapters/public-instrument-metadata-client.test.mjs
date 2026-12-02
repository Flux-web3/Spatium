import assert from "node:assert/strict";
import test from "node:test";

import {
  PublicInstrumentMetadataClient,
  PublicJsonHttpClient,
  PublicRestError
} from "../../packages/exchange-adapters/dist/index.js";

function responseJson(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function spotBinancePayload(symbol = "BTCUSDT") {
  return {
    symbols: [{
      symbol,
      status: "TRADING",
      baseAsset: symbol.slice(0, -4),
      quoteAsset: "USDT",
      filters: [
        { filterType: "PRICE_FILTER", tickSize: "0.01" },
        { filterType: "LOT_SIZE", minQty: "0.001", maxQty: "100", stepSize: "0.001" }
      ]
    }]
  };
}

function usdmBinancePayload(symbol = "BTCUSDT") {
  return {
    symbols: [{
      symbol,
      status: "TRADING",
      contractType: "PERPETUAL",
      baseAsset: symbol.slice(0, -4),
      quoteAsset: "USDT",
      marginAsset: "USDT",
      filters: [
        { filterType: "PRICE_FILTER", tickSize: "0.1" },
        { filterType: "LOT_SIZE", minQty: "0.001", maxQty: "100", stepSize: "0.001" }
      ]
    }]
  };
}

function bybitPayload(category, symbol = "BTCUSDT") {
  const lotSizeFilter = category === "spot"
    ? {
        basePrecision: "0.000001",
        quotePrecision: "0.0000001",
        minOrderAmt: "5",
        maxLimitOrderQty: "83",
        maxMarketOrderQty: "41.5"
      }
    : {
        minOrderQty: "0.001",
        maxOrderQty: "100",
        maxMktOrderQty: "50",
        qtyStep: "0.001",
        minNotionalValue: "5"
      };

  return {
    retCode: 0,
    retMsg: "OK",
    result: {
      category,
      list: [{
        symbol,
        status: "Trading",
        baseCoin: symbol.slice(0, -4),
        quoteCoin: "USDT",
        ...(category === "linear"
          ? { contractType: "LinearPerpetual", settleCoin: "USDT" }
          : {}),
        priceFilter: { tickSize: "0.1" },
        lotSizeFilter
      }]
    }
  };
}

test("Binance Spot client calls the exact public symbol endpoint and returns a candidate", async () => {
  const urls = [];
  const http = new PublicJsonHttpClient({
    fetchImpl: async input => {
      urls.push(new URL(String(input)));
      return responseJson(spotBinancePayload());
    }
  });
  const client = new PublicInstrumentMetadataClient({ httpClient: http });

  const candidate = await client.getBinanceSpotCandidate("BTCUSDT");

  assert.equal(urls.length, 1);
  assert.equal(urls[0]?.origin, "https://api.binance.com");
  assert.equal(urls[0]?.pathname, "/api/v3/exchangeInfo");
  assert.equal(urls[0]?.searchParams.get("symbol"), "BTCUSDT");
  assert.equal(candidate.venue, "binance");
  assert.equal(candidate.productType, "spot");
  assert.equal(candidate.isTrading, true);
  assert.equal(candidate.quantityUnitAssessment, "documented_base_asset");
});

test("Binance USD-M metadata fetches the full exchangeInfo catalogue without unsupported symbol query", async () => {
  const urls = [];
  const http = new PublicJsonHttpClient({
    fetchImpl: async input => {
      urls.push(new URL(String(input)));
      return responseJson(usdmBinancePayload());
    }
  });
  const client = new PublicInstrumentMetadataClient({ httpClient: http });

  const candidate = await client.getBinanceUsdMPerpetualCandidate("BTCUSDT");

  assert.equal(urls.length, 1);
  assert.equal(urls[0]?.origin, "https://fapi.binance.com");
  assert.equal(urls[0]?.pathname, "/fapi/v1/exchangeInfo");
  assert.equal(urls[0]?.search, "");
  assert.equal(candidate.productType, "linear_perpetual");
  assert.equal(candidate.quantityUnitAssessment, "cross_check_required");
});

test("Bybit Spot and linear client methods send distinct documented categories", async () => {
  const urls = [];
  const http = new PublicJsonHttpClient({
    fetchImpl: async input => {
      const url = new URL(String(input));
      urls.push(url);
      return responseJson(bybitPayload(url.searchParams.get("category") ?? "spot"));
    }
  });
  const client = new PublicInstrumentMetadataClient({ httpClient: http });

  const spot = await client.getBybitSpotCandidate("BTCUSDT");
  const linear = await client.getBybitLinearPerpetualCandidate("BTCUSDT");

  assert.equal(urls.length, 2);
  assert.equal(urls[0]?.origin, "https://api.bybit.com");
  assert.equal(urls[0]?.pathname, "/v5/market/instruments-info");
  assert.equal(urls[0]?.searchParams.get("category"), "spot");
  assert.equal(urls[1]?.searchParams.get("category"), "linear");
  assert.equal(urls[0]?.searchParams.get("symbol"), "BTCUSDT");
  assert.equal(spot.productType, "spot");
  assert.equal(linear.productType, "linear_perpetual");
  assert.equal(spot.quantityUnitAssessment, "cross_check_required");
  assert.equal(linear.quantityUnitAssessment, "cross_check_required");
});

test("HTTP 503 is retried with bounded backoff and then succeeds", async () => {
  let calls = 0;
  const delays = [];
  const http = new PublicJsonHttpClient({
    maxAttempts: 3,
    baseRetryDelayMs: 100,
    random: () => 0.999999,
    sleep: async ms => { delays.push(ms); },
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? new Response("temporarily unavailable", { status: 503 })
        : responseJson({ ok: true });
    }
  });

  const payload = await http.getJson("https://example.exchange", "/public/info");

  assert.deepEqual(payload, { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [100]);
});

test("HTTP 429 respects Retry-After within the configured safety cap", async () => {
  let calls = 0;
  const delays = [];
  const http = new PublicJsonHttpClient({
    maxAttempts: 3,
    maxRetryAfterMs: 2_000,
    sleep: async ms => { delays.push(ms); },
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? new Response("rate limited", { status: 429, headers: { "retry-after": "1" } })
        : responseJson({ ok: true });
    }
  });

  await http.getJson("https://example.exchange", "/public/info");

  assert.equal(calls, 2);
  assert.deepEqual(delays, [1_000]);
});

test("HTTP 418 is not retried, opens a ban cooldown and blocks further requests", async () => {
  let calls = 0;
  const http = new PublicJsonHttpClient({
    maxAttempts: 4,
    fetchImpl: async () => {
      calls += 1;
      return new Response("IP banned", { status: 418 });
    }
  });

  await assert.rejects(
    () => http.getJson("https://example.exchange", "/public/info"),
    error => error instanceof PublicRestError && error.kind === "access_blocked" && error.status === 418
  );
  assert.equal(calls, 1);
  await assert.rejects(
    () => http.getJson("https://example.exchange", "/public/info"),
    error => error instanceof PublicRestError && error.kind === "circuit_open"
  );
  assert.equal(calls, 1, "no request may be sent during the ban cooldown");
});

test("client rejects insecure, credential-bearing and cross-origin request URLs", async () => {
  let calls = 0;
  const http = new PublicJsonHttpClient({
    fetchImpl: async () => {
      calls += 1;
      return responseJson({ ok: true });
    }
  });

  await assert.rejects(
    () => http.getJson("http://example.exchange", "/public/info"),
    error => error instanceof PublicRestError && error.kind === "invalid_base_url"
  );
  await assert.rejects(
    () => http.getJson("https://user:pass@example.exchange", "/public/info"),
    error => error instanceof PublicRestError && error.kind === "invalid_base_url"
  );
  await assert.rejects(
    () => http.getJson("https://example.exchange", "https://other.example/public/info"),
    error => error instanceof PublicRestError && error.kind === "invalid_base_url"
  );
  assert.equal(calls, 0);
});

test("invalid JSON responses fail explicitly rather than yielding an empty metadata candidate", async () => {
  const http = new PublicJsonHttpClient({
    fetchImpl: async () => new Response("{not-json", { status: 200 })
  });

  await assert.rejects(
    () => http.getJson("https://example.exchange", "/public/info"),
    error => error instanceof PublicRestError && error.kind === "invalid_json"
  );
});
