import assert from "node:assert/strict";
import test from "node:test";

import {
  BinanceAggregateIdContinuity,
  ConnectionLivenessContinuity,
  IntervalSet
} from "../../packages/ingestion/dist/index.js";

const W0 = 1_767_225_600_000;

test("interval set merges, measures, removes and prunes exactly", () => {
  const set = new IntervalSet();
  set.add(10, 20);
  set.add(30, 40);
  set.add(20, 30);
  assert.deepEqual(set.toArray(), [[10, 40]]);
  assert.equal(set.covers(10, 40), true);
  assert.equal(set.covers(9, 40), false);
  set.remove(15, 25);
  assert.deepEqual(set.toArray(), [[10, 15], [25, 40]]);
  assert.equal(set.coveredDuration(0, 100), 20);
  assert.equal(set.overlaps(15, 25), false);
  set.pruneBefore(30);
  assert.deepEqual(set.toArray(), [[30, 40]]);
});

test("Binance chain: contiguous IDs prove coverage up to the latest trade time", () => {
  const chain = new BinanceAggregateIdContinuity();
  assert.equal(chain.observeLive(100n, W0 + 10), "started");
  assert.equal(chain.observeLive(101n, W0 + 20_000), "contiguous");
  assert.equal(chain.observeLive(102n, W0 + 60_005), "contiguous");
  // Coverage starts after the first (unanchored) trade's millisecond.
  assert.equal(chain.coverage.covers(W0 + 11, W0 + 60_005), true);
  assert.equal(chain.coverage.covers(W0, W0 + 60_000), false);
  assert.equal(chain.observeLive(101n, W0 + 20_000), "duplicate");
});

test("Binance chain: an ID jump opens a gap that REST reconciliation closes", () => {
  const chain = new BinanceAggregateIdContinuity();
  chain.anchor(99n, W0);
  chain.observeLive(100n, W0 + 1_000);
  assert.equal(chain.observeLive(105n, W0 + 30_000), "gap_opened");
  assert.equal(chain.observeLive(106n, W0 + 61_000), "contiguous");
  assert.equal(chain.coverage.covers(W0, W0 + 60_000), false);
  assert.deepEqual(chain.firstGap(), { afterId: 100n, beforeId: 105n, startTimeMs: W0 + 1_000, endTimeMs: W0 + 30_000 });

  // REST public sequence may skip IDs (e.g. excluded ADL trades): 101, 103 then the live 105.
  const step = chain.applyRecoveryPage([
    { id: 101n, timeMs: W0 + 2_000 },
    { id: 103n, timeMs: W0 + 10_000 },
    { id: 105n, timeMs: W0 + 30_000 }
  ], 1000);
  assert.deepEqual(step, { status: "merged" });
  assert.equal(chain.firstGap(), null);
  assert.equal(chain.coverage.covers(W0, W0 + 60_000), true);
});

test("Binance chain: REST skipping a live ID is inconsistent and the gap is abandoned", () => {
  const chain = new BinanceAggregateIdContinuity();
  chain.anchor(99n, W0);
  chain.observeLive(100n, W0 + 1);
  chain.observeLive(105n, W0 + 30_000);
  const step = chain.applyRecoveryPage([{ id: 101n, timeMs: W0 + 2 }, { id: 106n, timeMs: W0 + 31_000 }], 1000);
  assert.equal(step.status, "inconsistent");
  chain.abandonFirstGap();
  assert.equal(chain.firstGap(), null);
  assert.equal(chain.coverage.covers(W0, W0 + 60_000), false, "unrecovered span stays uncovered");
  assert.equal(chain.detectedGaps.overlaps(W0, W0 + 60_000), true);
});

test("Binance chain: paging continues until the live segment is reached", () => {
  const chain = new BinanceAggregateIdContinuity();
  chain.anchor(0n, W0);
  chain.observeLive(5n, W0 + 50);
  assert.deepEqual(chain.applyRecoveryPage([{ id: 1n, timeMs: W0 + 1 }, { id: 2n, timeMs: W0 + 2 }], 2), { status: "continue", nextFromId: 3n });
  assert.deepEqual(chain.applyRecoveryPage([{ id: 3n, timeMs: W0 + 3 }, { id: 4n, timeMs: W0 + 4 }], 2), { status: "continue", nextFromId: 5n });
  assert.deepEqual(chain.applyRecoveryPage([{ id: 5n, timeMs: W0 + 50 }], 2), { status: "merged" });
});

test("Binance chain: tail catch-up after restart reports caught_up when REST is exhausted", () => {
  const chain = new BinanceAggregateIdContinuity();
  chain.anchor(10n, W0);
  assert.deepEqual(chain.applyRecoveryPage([{ id: 11n, timeMs: W0 - 5 }, { id: 12n, timeMs: W0 + 70_000 }], 1000), { status: "caught_up" });
  assert.equal(chain.coverage.covers(W0, W0 + 60_000), true);
});

test("Bybit liveness: coverage follows heartbeat-proven connection time with safety margin", () => {
  const live = new ConnectionLivenessContinuity({ clockSkewToleranceMs: 1_000, deliveryGraceMs: 2_000 });
  live.onSubscribed(W0 - 10_000);
  live.onAlive(W0 + 63_000);
  // start = subscribed + skew; end = alive - skew - grace
  assert.equal(live.coverage.covers(W0, W0 + 60_000), true);
  live.onDisconnected(W0 + 63_000);
  live.onSubscribed(W0 + 90_000);
  assert.deepEqual(live.gapAwaitingRecovery, { startMs: W0 + 60_000, endMs: W0 + 91_000 });
  live.onAlive(W0 + 200_000);
  assert.equal(live.coverage.covers(W0 + 60_000, W0 + 120_000), false);
});

test("Bybit liveness: recent-trade snapshot recovers only what it provably covers", () => {
  const full = new ConnectionLivenessContinuity({ clockSkewToleranceMs: 1_000, deliveryGraceMs: 2_000 });
  full.resumeAfter(W0);
  full.onSubscribed(W0 + 20_000);
  const recovered = full.applyRecentTradesSnapshot(W0 - 5);
  assert.deepEqual(recovered, { recovered: { startMs: W0, endMs: W0 + 21_000 }, unrecovered: null });

  const partial = new ConnectionLivenessContinuity({ clockSkewToleranceMs: 1_000, deliveryGraceMs: 2_000 });
  partial.resumeAfter(W0);
  partial.onSubscribed(W0 + 20_000);
  const split = partial.applyRecentTradesSnapshot(W0 + 9_999);
  assert.deepEqual(split.recovered, { startMs: W0 + 10_000, endMs: W0 + 21_000 });
  assert.deepEqual(split.unrecovered, { startMs: W0, endMs: W0 + 10_000 });
  assert.equal(partial.coverage.covers(W0, W0 + 21_000), false);
});

test("Bybit liveness: taint withdraws coverage around an unparseable frame", () => {
  const live = new ConnectionLivenessContinuity({ clockSkewToleranceMs: 1_000, deliveryGraceMs: 2_000 });
  live.onSubscribed(W0 - 10_000);
  live.onAlive(W0 + 63_000);
  live.taint(W0 + 40_000, 5_000);
  assert.equal(live.coverage.covers(W0, W0 + 60_000), false);
  assert.equal(live.detectedGaps.overlaps(W0, W0 + 60_000), true);
});
