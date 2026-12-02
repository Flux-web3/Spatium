import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_STREAM_ENDPOINTS } from "../../packages/exchange-adapters/dist/index.js";
import { StreamConnection } from "../../packages/ingestion/dist/index.js";
import { FakeClock, FakeSocketFactory, binanceAggTrade, binanceCombined } from "../helpers/fakes.mjs";

function recorder() {
  const events = [];
  return {
    events,
    callbacks: {
      onTrade: (symbol, payload, at, ctx) => events.push(["trade", symbol, ctx.generation]),
      onSubscribed: (at, ctx) => events.push(["subscribed", ctx.generation]),
      onAlive: () => events.push(["alive"]),
      onDisconnected: (at, reason, ctx) => events.push(["disconnected", reason, ctx.generation]),
      onInvalidMessage: (at, detail) => events.push(["invalid", detail]),
      onUnrecoverable: reason => events.push(["unrecoverable", reason])
    }
  };
}

function connection(kind, symbols, clock, sockets, rec, extra = {}) {
  return new StreamConnection({
    kind, symbols, endpoints: DEFAULT_STREAM_ENDPOINTS, factory: sockets.factory, clock,
    random: () => 0.5, callbacks: rec.callbacks, ...extra
  });
}

test("Binance subscriptions are URL-encoded; live on open; trades delivered", () => {
  const clock = new FakeClock();
  const sockets = new FakeSocketFactory();
  const rec = recorder();
  const conn = connection("binance_usdm", ["ETHUSDT", "BTCUSDT"], clock, sockets, rec);
  conn.start();
  assert.equal(sockets.last.url, "wss://fstream.binance.com/market/stream?streams=btcusdt@aggTrade/ethusdt@aggTrade");
  sockets.last.handlers.onOpen();
  assert.equal(conn.state, "live");
  sockets.last.handlers.onMessage(binanceCombined(binanceAggTrade({ a: 1, T: clock.now() })));
  assert.deepEqual(rec.events.filter(e => e[0] !== "alive"), [["subscribed", 1], ["trade", "BTCUSDT", 1]]);
  assert.deepEqual(sockets.last.sent, [], "no client messages are needed for Binance");
});

test("Bybit waits for every subscribe ack before going live and pings every 20 s", () => {
  const clock = new FakeClock();
  const sockets = new FakeSocketFactory();
  const rec = recorder();
  const symbols = Array.from({ length: 12 }, (_, i) => "SYM" + String(i).padStart(2, "0") + "USDT");
  const conn = connection("bybit_spot", symbols, clock, sockets, rec);
  conn.start();
  const socket = sockets.last;
  assert.equal(socket.url, "wss://stream.bybit.com/v5/public/spot");
  socket.handlers.onOpen();
  const requests = socket.sent.map(text => JSON.parse(text));
  assert.equal(requests.length, 2, "12 topics are split into chunks of at most 10 args");
  assert.equal(requests[0].args.length, 10);
  assert.equal(conn.state, "subscribing");
  socket.handlers.onMessage(JSON.stringify({ op: "subscribe", success: true, req_id: requests[0].req_id, ret_msg: "" }));
  assert.equal(conn.state, "subscribing");
  socket.handlers.onMessage(JSON.stringify({ op: "subscribe", success: true, req_id: requests[1].req_id, ret_msg: "" }));
  assert.equal(conn.state, "live");
  clock.advance(20_000);
  assert.deepEqual(JSON.parse(socket.sent.at(-1)), { req_id: "vie-ping", op: "ping" });
  socket.handlers.onMessage(JSON.stringify({ success: true, ret_msg: "pong", conn_id: "x", op: "ping" }));
  clock.advance(10_000);
  assert.equal(conn.state, "live", "answered ping keeps the connection");
});

test("a rejected Bybit subscription is unrecoverable and does not reconnect", () => {
  const clock = new FakeClock();
  const sockets = new FakeSocketFactory();
  const rec = recorder();
  const conn = connection("bybit_linear", ["BTCUSDT"], clock, sockets, rec);
  conn.start();
  sockets.last.handlers.onOpen();
  const reqId = JSON.parse(sockets.last.sent[0]).req_id;
  sockets.last.handlers.onMessage(JSON.stringify({ op: "subscribe", success: false, req_id: reqId, ret_msg: "error:handler not found" }));
  assert.equal(conn.state, "unrecoverable");
  clock.advance(600_000);
  assert.equal(sockets.sockets.length, 1);
  assert.ok(rec.events.some(e => e[0] === "unrecoverable"));
});

test("missed pong triggers reconnect with jittered backoff and subscription restoration", () => {
  const clock = new FakeClock();
  const sockets = new FakeSocketFactory();
  const rec = recorder();
  const conn = connection("bybit_linear", ["BTCUSDT"], clock, sockets, rec);
  conn.start();
  const first = sockets.last;
  first.handlers.onOpen();
  first.handlers.onMessage(JSON.stringify({ op: "subscribe", success: true, req_id: JSON.parse(first.sent[0]).req_id }));
  clock.advance(20_000); // ping sent
  clock.advance(10_000); // no pong
  assert.equal(conn.state, "backoff");
  assert.equal(first.closed, true);
  assert.ok(rec.events.some(e => e[0] === "disconnected" && e[1] === "heartbeat_timeout"));
  clock.advance(1_000); // full-jitter backoff: floor(0.5 * (2 * 1000 + 1))
  assert.equal(sockets.sockets.length, 2);
  const second = sockets.last;
  second.handlers.onOpen();
  assert.deepEqual(JSON.parse(second.sent[0]).args, ["publicTrade.BTCUSDT"], "subscriptions restored on reconnect");
  assert.equal(sockets.openSockets().length, 1, "never more than one live socket");
});

test("events from a superseded socket generation are ignored", () => {
  const clock = new FakeClock();
  const sockets = new FakeSocketFactory();
  const rec = recorder();
  const conn = connection("binance_spot", ["BTCUSDT"], clock, sockets, rec);
  conn.start();
  const first = sockets.last;
  first.handlers.onOpen();
  first.handlers.onClose(1006, "");
  clock.advance(1_000);
  const second = sockets.last;
  assert.notEqual(first, second);
  second.handlers.onOpen();
  const before = rec.events.length;
  first.handlers.onMessage(binanceCombined(binanceAggTrade({ a: 99, T: clock.now() })));
  first.handlers.onClose(1006, "late");
  assert.equal(rec.events.length, before, "stale socket produced no callbacks");
  assert.equal(conn.generation, 2);
  assert.equal(conn.state, "live");
});

test("handshake HTTP 451/403 is unrecoverable; 429 backs off", () => {
  for (const status of [451, 403]) {
    const clock = new FakeClock();
    const sockets = new FakeSocketFactory();
    const rec = recorder();
    const conn = connection("binance_spot", ["BTCUSDT"], clock, sockets, rec);
    conn.start();
    sockets.last.handlers.onUnexpectedResponse(status);
    assert.equal(conn.state, "unrecoverable");
    clock.advance(3_600_000);
    assert.equal(sockets.sockets.length, 1);
  }
  const clock = new FakeClock();
  const sockets = new FakeSocketFactory();
  const conn = connection("binance_spot", ["BTCUSDT"], clock, sockets, recorder());
  conn.start();
  sockets.last.handlers.onUnexpectedResponse(429);
  assert.equal(conn.state, "backoff");
});

test("idle watchdog, server shutdown notice and 24h rotation reconnect", () => {
  const clock = new FakeClock();
  const sockets = new FakeSocketFactory();
  const rec = recorder();
  const conn = connection("binance_spot", ["BTCUSDT"], clock, sockets, rec, { idleTimeoutMs: 30_000 });
  conn.start();
  sockets.last.handlers.onOpen();
  clock.advance(30_001);
  assert.ok(rec.events.some(e => e[0] === "disconnected" && e[1] === "idle_timeout"));
  clock.advance(1_000);
  assert.equal(sockets.sockets.length, 2);
  sockets.last.handlers.onOpen();
  sockets.last.handlers.onMessage(JSON.stringify({ stream: "!serverShutdown", data: { e: "serverShutdown", E: 1, T: 2 } }));
  assert.ok(rec.events.some(e => e[0] === "disconnected" && e[1] === "server_shutdown"));
  clock.advance(1);
  assert.equal(sockets.sockets.length, 3, "server shutdown reconnects immediately");

  const clock2 = new FakeClock();
  const sockets2 = new FakeSocketFactory();
  const rec2 = recorder();
  const conn2 = connection("binance_spot", ["BTCUSDT"], clock2, sockets2, rec2, { idleTimeoutMs: 10 * 3_600_000 * 3 });
  conn2.start();
  sockets2.last.handlers.onOpen();
  for (let i = 0; i < 24 * 60; i += 1) { sockets2.last.handlers.onControlFrame("ping"); clock2.advance(60_000); }
  assert.ok(rec2.events.some(e => e[0] === "disconnected" && e[1] === "proactive_lifetime_rotation"));
});

test("invalid frames are reported without crashing; stop is final", () => {
  const clock = new FakeClock();
  const sockets = new FakeSocketFactory();
  const rec = recorder();
  const conn = connection("binance_spot", ["BTCUSDT"], clock, sockets, rec);
  conn.start();
  sockets.last.handlers.onOpen();
  sockets.last.handlers.onMessage("{broken");
  assert.ok(rec.events.some(e => e[0] === "invalid" && e[1] === "invalid_json"));
  conn.stop();
  assert.equal(conn.state, "stopped");
  assert.equal(clock.pendingTimers(), 0);
  sockets.last.handlers.onMessage(binanceCombined(binanceAggTrade({ a: 1, T: clock.now() })));
  assert.ok(!rec.events.some(e => e[0] === "trade"));
});

test("a socket emitting both error and close produces exactly one disconnect and one reconnect", () => {
  const clock = new FakeClock();
  const sockets = new FakeSocketFactory();
  const rec = recorder();
  const conn = connection("binance_spot", ["BTCUSDT"], clock, sockets, rec);
  conn.start();
  sockets.last.handlers.onError(new Error("getaddrinfo ENOTFOUND"));
  sockets.last.handlers.onClose(1006, "");
  assert.equal(rec.events.filter(e => e[0] === "disconnected").length, 1);
  assert.equal(conn.reconnectCount, 1);
  clock.advance(1_000);
  assert.equal(sockets.sockets.length, 2, "one reconnect, not two");
  clock.advance(1_000);
  assert.equal(sockets.sockets.length, 2);
});
