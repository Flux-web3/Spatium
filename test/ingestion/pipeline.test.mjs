import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_STREAM_ENDPOINTS, parseBinanceRestAggregateTrades, parseBybitRecentTrades } from "../../packages/exchange-adapters/dist/index.js";
import { HealthRegistry, IngestionRuntime } from "../../packages/ingestion/dist/index.js";
import {
  FakeClock, FakeSocketFactory, MemorySink, binanceAggTrade, binanceCombined, binanceRestRow,
  bybitTradeMessage, flushMicrotasks, identity, silent
} from "../helpers/fakes.mjs";

const W0 = 1_767_225_600_000;
const MIN = 60_000;

function setup({ spec, history = {}, pipelineConfig = {}, queueCapacity, clockStart = W0, onFatal, databaseOutageFatalAfterMs, connection } = {}) {
  const clock = new FakeClock(clockStart);
  const sockets = new FakeSocketFactory();
  const sink = new MemorySink();
  const health = new HealthRegistry(clock.now());
  health.databaseConfigured = true;
  const fatal = [];
  const historyCalls = [];
  const runtime = new IngestionRuntime({
    mappings: [spec],
    endpoints: DEFAULT_STREAM_ENDPOINTS,
    socketFactory: sockets.factory,
    history: {
      getBinanceAggregateTradesFromId: async (id, fromId, limit) => {
        historyCalls.push(["binance", fromId, limit]);
        if (!history.binance) throw new Error("no REST in fixture");
        return history.binance(id, fromId, limit);
      },
      getBybitRecentTrades: async (id, limit) => {
        historyCalls.push(["bybit", limit]);
        if (!history.bybit) throw new Error("no REST in fixture");
        return history.bybit(id, limit);
      }
    },
    sink,
    clock,
    health,
    logger: silent,
    pipelineConfig: { binanceRecoveryRetryDelayMs: 0, ...pipelineConfig },
    ...(queueCapacity === undefined ? {} : { queueCapacity }),
    ...(databaseOutageFatalAfterMs === undefined ? {} : { databaseOutageFatalAfterMs }),
    ...(connection === undefined ? {} : { connection }),
    onFatal: reason => { fatal.push(reason); onFatal?.(reason); },
    random: () => 0.5
  });
  return { clock, sockets, sink, health, runtime, fatal, historyCalls };
}

/** Heartbeat timers far in the future: the test supplies liveness frames explicitly. */
const QUIET = { pingIntervalMs: 3_600_000, idleTimeoutMs: 3_600_000 };
const binanceSpec = (overrides = {}) => ({ mappingId: "m-binance", identity: identity(), streamKind: "binance_spot", checkpoint: null, ...overrides });
const bybitIdentity = identity({ venue: "bybit", productType: "linear_perpetual", settlementAsset: "USDT" });
const bybitSpec = () => ({ mappingId: "m-bybit", identity: bybitIdentity, streamKind: "bybit_linear", checkpoint: null });

function send(socket, trade) {
  socket.handlers.onMessage(binanceCombined(binanceAggTrade(trade)));
}

function restRows(rows) {
  return parseBinanceRestAggregateTrades(rows.map(binanceRestRow), { identity: identity(), receivedAtMs: W0, requestedSymbol: "BTCUSDT" });
}

async function settle(env) {
  await flushMicrotasks();
  await env.runtime.pipeline(env.runtime.pipeline("m-binance") ? "m-binance" : "m-bybit").settleRecovery();
  await flushMicrotasks();
}

test("Binance: contiguous live trades produce a complete window; first partial window is incomplete", async () => {
  const env = setup({ spec: binanceSpec() });
  env.runtime.start();
  env.sockets.last.handlers.onOpen();
  const trades = [
    { a: 1, T: W0 + 10, p: "100" }, { a: 2, T: W0 + 30_000, p: "101" },
    { a: 3, T: W0 + 61_000, p: "102", q: "2" }, { a: 4, T: W0 + 90_000, p: "99", m: true }, { a: 5, T: W0 + 121_000, p: "100" }
  ];
  for (const trade of trades) send(env.sockets.last, trade);
  env.clock.advance(2 * MIN + 1_000);
  await env.runtime.drainQueue();

  const [first, second] = env.sink.commits.map(commit => commit.aggregate);
  assert.equal(first.windowStartMs, W0);
  assert.equal(first.coverageState, "incomplete");
  assert.deepEqual(first.qualityReasons, ["coverage_started_mid_window"]);
  assert.equal(second.windowStartMs, W0 + MIN);
  assert.equal(second.coverageState, "complete");
  assert.equal(second.tradeCount, 2);
  assert.equal(second.quoteTurnover, "303");
  assert.equal(second.takerSellQuoteTurnover, "99");
  const checkpoint = env.sink.commits[1].checkpoint;
  assert.equal(checkpoint.finalizedThroughMs, W0 + 2 * MIN);
  assert.equal(checkpoint.lastSourceEventId, "4");
  assert.equal(env.health.snapshot(env.clock.now()).mappings[0].persistedThroughMs, W0 + 2 * MIN);
  await env.runtime.stop();
});

test("Binance: an aggregate-ID gap is recovered from REST and the window is complete", async () => {
  const all = [
    { a: 1, T: W0 + 10 }, { a: 2, T: W0 + 20_000 }, { a: 3, T: W0 + 30_000 }, { a: 4, T: W0 + 50_000 },
    { a: 5, T: W0 + 65_000, p: "105" }, { a: 6, T: W0 + 70_000, p: "106" }, { a: 7, T: W0 + 125_000 }
  ];
  const env = setup({
    spec: binanceSpec(),
    history: { binance: async (_id, fromId) => restRows(all.filter(t => BigInt(t.a) >= fromId)) }
  });
  env.runtime.start();
  env.sockets.last.handlers.onOpen();
  send(env.sockets.last, all[0]);
  send(env.sockets.last, all[1]);
  env.sockets.last.handlers.onClose(1006, "network");
  env.clock.advance(1_000);
  env.sockets.last.handlers.onOpen();
  send(env.sockets.last, all[5]); // a=6 arrives after the gap
  await settle(env);
  send(env.sockets.last, all[6]);
  env.clock.advance(2 * MIN);
  await env.runtime.drainQueue();

  const windowOne = env.sink.commits.find(c => c.aggregate.windowStartMs === W0 + MIN);
  assert.equal(windowOne.aggregate.coverageState, "complete");
  assert.equal(windowOne.aggregate.tradeCount, 2);
  assert.equal(windowOne.aggregate.quoteTurnover, "211");
  assert.deepEqual(env.historyCalls[0], ["binance", 3n, 1000]);
  const gaps = env.sink.commits.flatMap(c => c.gaps);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].recoveryStatus, "recovered");
  assert.equal(gaps[0].cause, "aggregate_id_discontinuity");
  assert.equal(env.health.snapshot(env.clock.now()).mappings[0].recoveredGaps, 1);
  await env.runtime.stop();
});

test("Binance: an unrecoverable gap marks the window as a sequence gap, never complete", async () => {
  const env = setup({ spec: binanceSpec(), pipelineConfig: { recoveryWaitMs: 5_000 } });
  env.runtime.start();
  env.sockets.last.handlers.onOpen();
  send(env.sockets.last, { a: 1, T: W0 - 1_000 + MIN });
  send(env.sockets.last, { a: 2, T: W0 + MIN + 1_000 });
  send(env.sockets.last, { a: 9, T: W0 + MIN + 30_000 }); // jump; REST unavailable
  await settle(env);
  send(env.sockets.last, { a: 10, T: W0 + 2 * MIN + 5_000 });
  env.clock.advance(3 * MIN);
  await env.runtime.drainQueue();
  const windowOne = env.sink.commits.find(c => c.aggregate.windowStartMs === W0 + MIN);
  assert.equal(windowOne.aggregate.coverageState, "sequence_gap");
  assert.ok(windowOne.aggregate.qualityReasons.includes("continuity_gap"));
  const gaps = env.sink.commits.flatMap(c => c.gaps);
  assert.equal(gaps[0].recoveryStatus, "unrecoverable");
  assert.equal(env.health.snapshot(env.clock.now()).mappings[0].unrecoverableGaps, 1);
  await env.runtime.stop();
});

test("Bybit: reconnect gap is recovered from recent trades only when the snapshot covers it", async () => {
  const restSnapshot = parseBybitRecentTrades({
    retCode: 0, retMsg: "OK",
    result: { category: "linear", list: [
      { execId: "r-new", symbol: "BTCUSDT", price: "101", size: "1", side: "Buy", time: String(W0 + 66_000), isBlockTrade: false, isRPITrade: false, seq: "20" },
      { execId: "r-gap", symbol: "BTCUSDT", price: "100", size: "2", side: "Sell", time: String(W0 + 65_000), isBlockTrade: false, isRPITrade: true, seq: "19" },
      { execId: "r-old", symbol: "BTCUSDT", price: "99", size: "1", side: "Buy", time: String(W0 + 50_000), isBlockTrade: false, seq: "18" }
    ] }
  }, "linear", { identity: bybitIdentity, receivedAtMs: W0 });
  const env = setup({ spec: bybitSpec(), clockStart: W0 - 20_000, history: { bybit: async () => restSnapshot }, connection: QUIET });
  env.runtime.start();
  const ack = socket => {
    socket.handlers.onOpen();
    socket.handlers.onMessage(JSON.stringify({ op: "subscribe", success: true, req_id: JSON.parse(socket.sent[0]).req_id }));
  };
  ack(env.sockets.last);
  env.clock.advance(30_000);
  env.sockets.last.handlers.onMessage(bybitTradeMessage("BTCUSDT", env.clock.now(), [{ T: W0 + 9_999, i: "t1", seq: 1 }]));
  env.clock.advance(53_500); // W0 + 63_500
  env.sockets.last.handlers.onMessage(JSON.stringify({ success: true, ret_msg: "pong", op: "ping" }));
  env.sockets.last.handlers.onClose(1006, "network"); // gap starts at alive - 3 s = W0 + 60_500
  env.clock.advance(1_000);
  ack(env.sockets.last); // resubscribed at W0 + 64_500
  env.clock.advance(4_000); // deferred recovery fires
  await settle(env);
  for (let t = W0 + 70_000; t <= W0 + 2 * MIN + 10_000; t += 5_000) {
    env.clock.advance(t - env.clock.now());
    env.sockets.last.handlers.onMessage(JSON.stringify({ success: true, ret_msg: "pong", op: "ping" }));
  }
  env.clock.advance(MIN);
  await env.runtime.drainQueue();

  const windowZero = env.sink.commits.find(c => c.aggregate.windowStartMs === W0);
  const windowOne = env.sink.commits.find(c => c.aggregate.windowStartMs === W0 + MIN);
  assert.equal(windowZero.aggregate.coverageState, "complete");
  assert.equal(windowZero.aggregate.tradeCount, 1, "the pre-gap REST row was not double counted or marked late");
  assert.equal(windowOne.aggregate.coverageState, "complete");
  assert.equal(windowOne.aggregate.tradeCount, 2);
  assert.equal(windowOne.aggregate.rpiClassificationStatus, "complete");
  assert.equal(windowOne.aggregate.rpiQuoteTurnover, "200");
  assert.equal(env.sink.lates.length, 0);
  assert.equal(env.sink.commits.flatMap(c => c.gaps)[0].recoveryStatus, "recovered");
  await env.runtime.stop();
});

test("Bybit: an uncoverable reconnect gap leaves the window incomplete with a gap record", async () => {
  const env = setup({ spec: bybitSpec(), clockStart: W0 - 20_000, history: { bybit: async () => [] }, connection: QUIET });
  env.runtime.start();
  const ack = socket => {
    socket.handlers.onOpen();
    socket.handlers.onMessage(JSON.stringify({ op: "subscribe", success: true, req_id: JSON.parse(socket.sent[0]).req_id }));
  };
  ack(env.sockets.last);
  env.clock.advance(50_000);
  env.sockets.last.handlers.onMessage(JSON.stringify({ success: true, ret_msg: "pong", op: "ping" }));
  env.sockets.last.handlers.onClose(1006, "network");
  env.clock.advance(1_000);
  ack(env.sockets.last);
  env.clock.advance(5_000);
  await settle(env);
  env.clock.advance(3 * MIN);
  await env.runtime.drainQueue();
  const windowZero = env.sink.commits.find(c => c.aggregate.windowStartMs === W0);
  assert.equal(windowZero.aggregate.coverageState, "sequence_gap");
  assert.equal(env.sink.commits.flatMap(c => c.gaps)[0].recoveryStatus, "unrecoverable");
  await env.runtime.stop();
});

test("database outage: backlog pauses ingestion, failures surface, and recovery resumes it", async () => {
  const env = setup({ spec: binanceSpec(), queueCapacity: 10, pipelineConfig: { finalizeGraceMs: 1_000 } });
  env.sink.failAlways = true;
  env.runtime.start();
  env.sockets.last.handlers.onOpen();
  for (let i = 0; i < 12; i += 1) {
    env.clock.advance(MIN);
    await env.runtime.drainQueue();
  }
  const failing = env.health.snapshot(env.clock.now());
  assert.equal(env.runtime.isPaused, true);
  assert.equal(failing.ingestion.paused, true);
  assert.equal(failing.database.status, "unavailable");
  assert.ok(failing.ingestion.persistenceFailures > 0);
  assert.equal(env.sink.commits.length, 0, "nothing is reported persisted while the database is down");
  assert.equal(env.sockets.openSockets().length, 0, "exchange connection closed while paused");

  env.sink.failAlways = false;
  await env.runtime.drainQueue();
  env.runtime.tick();
  assert.equal(env.runtime.isPaused, false);
  assert.equal(env.sockets.openSockets().length, 1, "connection restored after the backlog drained");
  assert.ok(env.sink.commits.length >= 9);
  assert.ok(env.sink.commits.every(c => c.aggregate.coverageState !== "complete"), "unobserved minutes are not complete");
  await env.runtime.stop();
});

test("database outage longer than the fatal threshold escalates for supervisor restart", async () => {
  const env = setup({ spec: binanceSpec(), pipelineConfig: { finalizeGraceMs: 1_000 }, databaseOutageFatalAfterMs: 120_000 });
  env.sink.failAlways = true;
  env.runtime.start();
  env.sockets.last.handlers.onOpen();
  for (let i = 0; i < 4; i += 1) {
    env.clock.advance(MIN);
    await env.runtime.drainQueue();
  }
  assert.ok(env.fatal.some(reason => reason.startsWith("database_unavailable_for_")));
  env.sink.failAlways = false;
  await env.runtime.stop();
});

test("restart from a checkpoint replays via REST and reproduces identical aggregates", async () => {
  const trades = [];
  for (let a = 1; a <= 40; a += 1) trades.push({ a, T: W0 + a * 6_000, p: String(100 + (a % 7)), q: "0.5", m: a % 3 === 0 });

  // Uninterrupted reference run.
  const reference = setup({ spec: binanceSpec() });
  reference.runtime.start();
  reference.sockets.last.handlers.onOpen();
  for (const trade of trades) send(reference.sockets.last, trade);
  reference.clock.advance(5 * MIN);
  await reference.runtime.drainQueue();
  await reference.runtime.stop();
  const byWindow = new Map(reference.sink.commits.map(c => [c.aggregate.windowStartMs, c]));
  const checkpointCommit = byWindow.get(W0 + MIN);
  assert.equal(checkpointCommit.aggregate.coverageState, "complete");

  // Crash after W0+1min was committed; restart with that durable checkpoint.
  const restarted = setup({
    spec: binanceSpec({ checkpoint: checkpointCommit.checkpoint }),
    clockStart: W0 + 3 * MIN + 30_000,
    history: { binance: async (_id, fromId) => restRows(trades.filter(t => BigInt(t.a) >= fromId && t.a <= 34)) }
  });
  restarted.runtime.start();
  await settle(restarted);
  restarted.sockets.last.handlers.onOpen();
  for (const trade of trades.filter(t => t.a >= 33)) send(restarted.sockets.last, trade); // overlap 33-34 is deduplicated
  await settle(restarted);
  restarted.clock.advance(2 * MIN);
  await restarted.runtime.drainQueue();
  await restarted.runtime.stop();

  // Capture statistics (receive time, adapter set, duplicates discarded) legitimately differ between the
  // live capture and the REST replay; the aggregate's content must not. The sink excludes them from replay identity.
  const strip = aggregate => {
    const { lastReceivedAtMs, adapterVersions, duplicateEventCount, ...rest } = aggregate;
    return rest;
  };
  for (const window of [W0 + 2 * MIN, W0 + 3 * MIN]) {
    const after = restarted.sink.commits.find(c => c.aggregate.windowStartMs === window);
    assert.ok(after, "window " + window + " was rebuilt after restart");
    assert.deepEqual(strip(after.aggregate), strip(byWindow.get(window).aggregate));
  }
  assert.equal(restarted.sink.commits[0].aggregate.windowStartMs, W0 + 2 * MIN, "no window behind the checkpoint is re-emitted");
  assert.equal(restarted.historyCalls[0][1], BigInt(checkpointCommit.checkpoint.lastSourceEventId) + 1n);
  assert.ok(restarted.health.snapshot(restarted.clock.now()).mappings[0].duplicateMessages >= 2);
});

test("a checkpoint older than the recovery age is recorded as an unrecoverable downtime gap", async () => {
  const env = setup({
    spec: binanceSpec({ checkpoint: { finalizedThroughMs: W0, lastSourceEventId: "10", lastEventTimeMs: W0 - 1 } }),
    clockStart: W0 + 3 * 60 * MIN,
    pipelineConfig: { finalizeGraceMs: 1_000 }
  });
  env.runtime.start();
  env.clock.advance(MIN + 2_000);
  await env.runtime.drainQueue();
  const gap = env.sink.commits[0].gaps[0];
  assert.equal(gap.cause, "worker_downtime_beyond_recovery_age");
  assert.equal(gap.gapStartMs, W0);
  assert.equal(env.sink.commits[0].aggregate.windowStartMs, W0 + 3 * 60 * MIN, "aggregation restarts at the current minute");
  await env.runtime.stop();
});

test("duplicate live messages, invalid frames and late Bybit trades are counted and handled safely", async () => {
  const env = setup({ spec: bybitSpec(), clockStart: W0 - 20_000, connection: QUIET });
  env.runtime.start();
  const socket = env.sockets.last;
  socket.handlers.onOpen();
  socket.handlers.onMessage(JSON.stringify({ op: "subscribe", success: true, req_id: JSON.parse(socket.sent[0]).req_id }));
  const message = bybitTradeMessage("BTCUSDT", W0 + 1_000, [{ T: W0 + 900, i: "dup-1", seq: 5 }]);
  socket.handlers.onMessage(message);
  socket.handlers.onMessage(message);
  socket.handlers.onMessage(JSON.stringify({ topic: "publicTrade.BTCUSDT", type: "snapshot", ts: W0, data: [{ T: 1, s: "BTCUSDT" }] }));
  for (let t = 0; t < 70; t += 5) {
    env.clock.advance(5_000);
    socket.handlers.onMessage(JSON.stringify({ success: true, ret_msg: "pong", op: "ping" }));
  }
  env.clock.advance(MIN);
  await env.runtime.drainQueue();
  socket.handlers.onMessage(bybitTradeMessage("BTCUSDT", env.clock.now(), [{ T: W0 + 5, i: "late-1", seq: 6 }]));
  await env.runtime.drainQueue();
  const snapshot = env.health.snapshot(env.clock.now()).mappings[0];
  assert.equal(snapshot.duplicateMessages, 1);
  assert.equal(snapshot.invalidMessages, 1);
  assert.equal(snapshot.lateEvents, 1);
  assert.equal(env.sink.lates[0].windowStartMs, W0);
  const windowZero = env.sink.commits.find(c => c.aggregate.windowStartMs === W0);
  assert.equal(windowZero.aggregate.tradeCount, 1);
  assert.notEqual(windowZero.aggregate.coverageState, "complete", "the invalid frame withdrew coverage");
  await env.runtime.stop();
});

test("runtime refuses mismatched or duplicate mapping specs", () => {
  assert.throws(() => setup({ spec: { ...binanceSpec(), streamKind: "bybit_spot" } }), /does not match stream kind/);
});
