import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_STREAM_ENDPOINTS,
  PublicJsonHttpClient,
  PublicRestError,
  PublicTradeHistoryClient,
  PublicInstrumentMetadataClient,
  TradePayloadError,
  buildStreamUrl,
  buildSubscribeMessages,
  classifyInboundMessage,
  parseBinanceKlines,
  parseBinanceRestAggregateTrades,
  parseBybitKlines,
  parseBybitRecentTrades,
  validateWssUrl
} from "../../packages/exchange-adapters/dist/index.js";
import { identity } from "../helpers/fakes.mjs";

test("Binance REST aggTrades rows parse like WebSocket rows, with REST adapter version and nq", () => {
  const id = identity({ productType: "linear_perpetual", settlementAsset: "USDT" });
  const trades = parseBinanceRestAggregateTrades([
    { a: 7, p: "100", q: "0.012", nq: "0.009", f: 1, l: 2, T: 1000, m: true, M: true },
    { a: 9, p: "101", q: "1", f: 3, l: 3, T: 1001, m: false }
  ], { identity: id, receivedAtMs: 2000, requestedSymbol: "BTCUSDT" });
  assert.equal(trades[0].adapterVersion, "binance-aggtrade-rest-v1");
  assert.equal(trades[0].exchangeEventTimeMs, null);
  assert.equal(trades[0].rpiClassification.status, "aggregate_quantity_breakdown");
  assert.equal(trades[0].aggressor.side, "seller");
  assert.equal(trades[1].rpiClassification.status, "not_reported");
  assert.throws(() => parseBinanceRestAggregateTrades([
    { a: 9, p: "1", q: "1", f: 1, l: 1, T: 1, m: true },
    { a: 9, p: "1", q: "1", f: 1, l: 1, T: 1, m: true }
  ], { identity: identity(), receivedAtMs: 1, requestedSymbol: "BTCUSDT" }), TradePayloadError);
  assert.throws(() => parseBinanceRestAggregateTrades([], { identity: identity(), receivedAtMs: 1, requestedSymbol: "ETHUSDT" }), TradePayloadError);
  assert.throws(() => parseBinanceRestAggregateTrades([{ a: 1, p: "1", q: "1", nq: "0.5", f: 1, l: 1, T: 1, m: true }],
    { identity: identity(), receivedAtMs: 1, requestedSymbol: "BTCUSDT" }), /USDⓈ-M/u, "Spot rows must not carry nq");
});

test("Bybit recent-trade rows keep optional RPI/block flags unknown when absent", () => {
  const id = identity({ venue: "bybit", productType: "linear_perpetual", settlementAsset: "USDT" });
  const trades = parseBybitRecentTrades({
    retCode: 0, retMsg: "OK",
    result: { category: "linear", list: [
      { execId: "a1", symbol: "BTCUSDT", price: "100", size: "0.5", side: "Sell", time: "1700000000000", isBlockTrade: true, isRPITrade: true, seq: "42" },
      { execId: "a2", symbol: "BTCUSDT", price: "100", size: "0.5", side: "Buy", time: "1700000000001" }
    ] }
  }, "linear", { identity: id, receivedAtMs: 1 });
  assert.deepEqual(trades[0].rpiClassification, { status: "per_trade_flag", isRpi: true });
  assert.equal(trades[0].isBlockTrade, true);
  assert.equal(trades[0].sourceSequence, "42");
  assert.equal(trades[0].adapterVersion, "bybit-v5-recenttrade-rest-v1");
  assert.deepEqual(trades[1].rpiClassification, { status: "not_reported", reason: "field_unavailable" });
  assert.equal(trades[1].isBlockTrade, null);
  assert.throws(() => parseBybitRecentTrades({ retCode: 10001, result: {} }, "linear", { identity: id, receivedAtMs: 1 }), TradePayloadError);
  assert.throws(() => parseBybitRecentTrades({ retCode: 0, result: { category: "spot", list: [] } }, "linear", { identity: id, receivedAtMs: 1 }), TradePayloadError);
});

test("kline parsers keep exact decimals for reconciliation evidence", () => {
  const binance = parseBinanceKlines([[1700000000000, "1", "2", "0.5", "1.5", "12.345", 1700000059999, "18.5175", 42, "6", "9", "0"]]);
  assert.deepEqual(binance[0], { openTimeMs: 1700000000000, baseVolume: "12.345", quoteTurnover: "18.5175", tradeCount: 42 });
  const bybit = parseBybitKlines({ retCode: 0, result: { category: "linear", symbol: "BTCUSDT", list: [["1700000000000", "1", "2", "0.5", "1.5", "3.2", "4.8"]] } }, "linear", "BTCUSDT");
  assert.deepEqual(bybit[0], { openTimeMs: 1700000000000, baseVolume: "3.2", quoteTurnover: "4.8", tradeCount: null });
});

test("trade-history client requests documented public paths with bounded limits", async () => {
  const urls = [];
  const http = new PublicJsonHttpClient({
    fetchImpl: async url => {
      urls.push(String(url));
      if (String(url).includes("bybit")) return new Response(JSON.stringify({ retCode: 0, result: { category: "spot", list: [] } }));
      return new Response("[]");
    }
  });
  const client = new PublicTradeHistoryClient({ httpClient: http, bybitBaseUrl: "https://api.bybit.com" });
  await client.getBinanceAggregateTradesFromId(identity(), 123n, 1000);
  await client.getBinanceAggregateTradesFromId(identity({ productType: "linear_perpetual", settlementAsset: "USDT" }), 5n, 10);
  await client.getBybitRecentTrades(identity({ venue: "bybit" }), 60);
  assert.equal(urls[0], "https://api.binance.com/api/v3/aggTrades?symbol=BTCUSDT&fromId=123&limit=1000");
  assert.equal(urls[1], "https://fapi.binance.com/fapi/v1/aggTrades?symbol=BTCUSDT&fromId=5&limit=10");
  assert.equal(urls[2], "https://api.bybit.com/v5/market/recent-trade?category=spot&symbol=BTCUSDT&limit=60");
  await assert.rejects(() => client.getBybitRecentTrades(identity({ venue: "bybit" }), 61), RangeError);
  await assert.rejects(() => client.getBinanceAggregateTradesFromId(identity(), 1n, 1001), RangeError);
});

test("metadata client batches Binance Spot symbols and fetches the USD-M catalogue once", async () => {
  const urls = [];
  const http = new PublicJsonHttpClient({ fetchImpl: async url => { urls.push(String(url)); return new Response("{}"); } });
  const client = new PublicInstrumentMetadataClient({ httpClient: http });
  await client.getBinanceSpotSymbols(["ETHUSDT", "BTCUSDT"]);
  await client.getBinanceUsdMCatalogue();
  assert.equal(decodeURIComponent(urls[0]), 'https://api.binance.com/api/v3/exchangeInfo?symbols=["BTCUSDT","ETHUSDT"]');
  assert.equal(urls[1], "https://fapi.binance.com/fapi/v1/exchangeInfo");
  await assert.rejects(() => client.getBinanceSpotSymbols(["btc usdt"]), TypeError);
});

test("HTTP client caps response size, types body-read failures and bans Bybit 403", async () => {
  const big = new PublicJsonHttpClient({ maxResponseBytes: 16, fetchImpl: async () => new Response("x".repeat(64)) });
  await assert.rejects(() => big.getJson("https://example.exchange", "/a"), e => e instanceof PublicRestError && e.kind === "response_too_large");
  const declared = new PublicJsonHttpClient({ maxResponseBytes: 16, fetchImpl: async () => new Response("{}", { headers: { "content-length": "99999" } }) });
  await assert.rejects(() => declared.getJson("https://example.exchange", "/a"), e => e.kind === "response_too_large");

  let calls = 0;
  const broken = new PublicJsonHttpClient({
    maxAttempts: 2, sleep: async () => undefined,
    fetchImpl: async () => {
      calls += 1;
      const body = new ReadableStream({ start(controller) { controller.error(new Error("socket hang up")); } });
      return new Response(body, { status: 200 });
    }
  });
  await assert.rejects(() => broken.getJson("https://example.exchange", "/a"), e => e instanceof PublicRestError && e.kind === "network" && /body could not be read/u.test(e.message));
  assert.equal(calls, 2, "body-read failures are retried within the bounded budget");

  let now = 0;
  let bybitCalls = 0;
  const bybit = new PublicJsonHttpClient({
    now: () => now, banCooldownMs: 60_000,
    fetchImpl: async () => { bybitCalls += 1; return new Response("Access Denied", { status: 403 }); }
  });
  await assert.rejects(() => bybit.getJson("https://api.bybit.com", "/v5/market/time"), e => e.kind === "access_blocked");
  await assert.rejects(() => bybit.getJson("https://api.bybit.com", "/v5/market/time"), e => e.kind === "circuit_open");
  assert.equal(bybit.banRemainingMs("https://api.bybit.com"), 60_000);
  now = 60_001;
  await assert.rejects(() => bybit.getJson("https://api.bybit.com", "/v5/market/time"), e => e.kind === "access_blocked");
  assert.equal(bybitCalls, 2, "only one request per cooldown");
});

test("full-jitter backoff never exceeds the exponential ceiling", async () => {
  const delays = [];
  let calls = 0;
  const http = new PublicJsonHttpClient({
    maxAttempts: 4, baseRetryDelayMs: 100, random: () => 0.999999,
    sleep: async ms => { delays.push(ms); },
    fetchImpl: async () => { calls += 1; return new Response("busy", { status: 503 }); }
  });
  await assert.rejects(() => http.getJson("https://example.exchange", "/a"), e => e.kind === "http_status" && e.status === 503);
  assert.equal(calls, 4);
  assert.deepEqual(delays, [100, 200, 400]);
});

test("stream protocol: URLs, subscribe chunking and inbound classification", () => {
  assert.equal(buildStreamUrl("binance_spot", ["BTCUSDT"], DEFAULT_STREAM_ENDPOINTS), "wss://stream.binance.com:9443/stream?streams=btcusdt@aggTrade");
  assert.equal(buildStreamUrl("bybit_linear", ["BTCUSDT"], DEFAULT_STREAM_ENDPOINTS), "wss://stream.bybit.com/v5/public/linear");
  assert.throws(() => buildStreamUrl("binance_spot", ["BTCUSDT", "BTCUSDT"], DEFAULT_STREAM_ENDPOINTS), RangeError);
  assert.throws(() => validateWssUrl("ws://stream.binance.com"), TypeError);
  assert.throws(() => validateWssUrl("wss://user:pw@stream.binance.com"), TypeError);
  assert.deepEqual(buildSubscribeMessages("binance_usdm", ["BTCUSDT"], "p"), []);
  const bybit = buildSubscribeMessages("bybit_spot", ["SOLUSDT", "BTCUSDT"], "p");
  assert.deepEqual(JSON.parse(bybit[0].text), { req_id: "p-sub-0", op: "subscribe", args: ["publicTrade.BTCUSDT", "publicTrade.SOLUSDT"] });

  assert.equal(classifyInboundMessage("binance_spot", JSON.stringify({ stream: "btcusdt@aggTrade", data: { e: "aggTrade" } })).symbol, "BTCUSDT");
  assert.equal(classifyInboundMessage("binance_spot", JSON.stringify({ result: null, id: 1 })).kind, "control_response");
  assert.equal(classifyInboundMessage("binance_spot", JSON.stringify({ stream: "btcusdt@depth", data: {} })).kind, "unrecognised");
  assert.equal(classifyInboundMessage("bybit_spot", JSON.stringify({ op: "pong", args: ["1"] })).kind, "pong");
  assert.equal(classifyInboundMessage("bybit_linear", JSON.stringify({ success: true, ret_msg: "pong", op: "ping" })).kind, "pong");
  assert.deepEqual(classifyInboundMessage("bybit_linear", JSON.stringify({ op: "subscribe", success: false, ret_msg: "bad", req_id: "r" })),
    { kind: "subscribe_ack", requestId: "r", success: false, detail: "bad" });
  assert.equal(classifyInboundMessage("bybit_linear", "not json").kind, "unrecognised");
});


test("exchange kline adapters reject derived-only 10m and 45m while supporting native 30m", async () => {
  const {
    PublicCandleClient,
    parseBinanceCandlePage,
    parseBybitCandlePage,
    isNativeExchangeCandleTimeframe
  } = await import("../../packages/exchange-adapters/dist/index.js");

  assert.equal(isNativeExchangeCandleTimeframe("30m"), true);
  assert.equal(isNativeExchangeCandleTimeframe("10m"), false);
  assert.equal(isNativeExchangeCandleTimeframe("45m"), false);

  for (const timeframe of ["10m", "45m"]) {
    const client = new PublicCandleClient();
    assert.throws(
      () => client.endpointFor({ venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe }),
      /derive it from complete 5m candles/u
    );
    assert.throws(
      () => parseBinanceCandlePage([], {
        venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe
      }, Date.now(), "fixture"),
      /derive it from complete 5m candles/u
    );
    assert.throws(
      () => parseBybitCandlePage({
        retCode: 0,
        result: { category: "spot", symbol: "BTCUSDT", list: [] }
      }, {
        venue: "bybit", productType: "spot", symbol: "BTCUSDT", timeframe
      }, Date.now(), "fixture"),
      /derive it from complete 5m candles/u
    );
  }

  const requests = [];
  const http = new PublicJsonHttpClient({
    fetchImpl: async url => {
      requests.push(String(url));
      return new Response(JSON.stringify({
        retCode: 0,
        result: { category: "spot", symbol: "BTCUSDT", list: [] }
      }));
    }
  });
  const client = new PublicCandleClient({ httpClient: http });
  await assert.rejects(
    () => client.fetchPage({
      venue: "bybit", productType: "spot", symbol: "BTCUSDT", timeframe: "10m"
    }, Date.UTC(2025, 0, 1)),
    /derive it from complete 5m candles/u
  );
  assert.equal(requests.length, 0, "derived-only intervals must be rejected before any provider request");
});

test("Bybit maps its native 30-minute interval to the documented provider code", async () => {
  const { PublicCandleClient } = await import("../../packages/exchange-adapters/dist/index.js");
  const urls = [];
  const http = new PublicJsonHttpClient({
    fetchImpl: async url => {
      urls.push(String(url));
      return new Response(JSON.stringify({
        retCode: 0,
        result: { category: "spot", symbol: "BTCUSDT", list: [] }
      }));
    }
  });
  const client = new PublicCandleClient({ httpClient: http, now: () => Date.UTC(2025, 0, 1) + 60 * 60 * 1000 });
  await client.fetchPage({
    venue: "bybit", productType: "spot", symbol: "BTCUSDT", timeframe: "30m"
  }, Date.UTC(2025, 0, 1), 1);
  assert.match(urls[0], /interval=30/u);
});
