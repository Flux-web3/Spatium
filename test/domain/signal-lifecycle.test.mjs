import assert from "node:assert/strict";
import test from "node:test";

import {
  SignalLifecycleError,
  applySignalEvent,
  issueSignal,
  replaySignalLifecycle
} from "../../packages/domain/dist/index.js";

const DAY = 86_400_000;
const T0 = 1_767_225_600_000;

export function issuance(overrides = {}) {
  return {
    signalId: "sig-1",
    strategyId: "VIE-S05",
    strategyVersion: "s05-v1",
    configHash: "a".repeat(64),
    venue: "binance",
    productType: "spot",
    symbol: "BTCUSDT",
    timeframe: "1d",
    direction: "long",
    issuedAtMs: T0 + DAY,
    sourceCandleOpenTimeMs: T0,
    entryReferencePrice: "100",
    initialStopPrice: "90",
    quantity: "1",
    entryDeadlineMs: T0 + 2 * DAY,
    dataSnapshotRef: "snapshot:abc",
    ...overrides
  };
}

const entry = { type: "entry_filled", eventId: "e1", sequence: 1, occurredAtMs: T0 + DAY, sourceCandleOpenTimeMs: T0 + DAY, referencePrice: "101", fillPrice: "101.1" };
const adjust = (seq, prev, next, candle, extra = {}) => ({
  type: "stop_adjusted", eventId: "adj-" + seq, sequence: seq, occurredAtMs: T0 + (candle + 1) * DAY,
  sourceCandleOpenTimeMs: T0 + candle * DAY, previousStop: prev, newStop: next, reason: "trailing_channel", rule: "s05-stop-v1", referencePrice: "120", ...extra
});

test("issuance is immutable and the initial stop cannot be changed", () => {
  const view = issueSignal(issuance());
  assert.throws(() => { view.issuance.initialStopPrice = "95"; }, TypeError);
  assert.equal(view.issuance.initialStopPrice, "90");
  assert.equal(view.currentStop, "90");
  const adjusted = applySignalEvent(applySignalEvent(view, entry).view, adjust(2, "90", "95", 1)).view;
  assert.equal(adjusted.issuance.initialStopPrice, "90", "adjustments never rewrite the issuance stop");
  assert.equal(adjusted.currentStop, "95");
  assert.throws(() => issueSignal(issuance({ initialStopPrice: "100" })), SignalLifecycleError);
});

test("valid stop adjustment is a typed append-only event; current stop is derived", () => {
  const view = replaySignalLifecycle(issuance(), [entry, adjust(2, "90", "95", 1), adjust(3, "95", "99.5", 2)]);
  assert.equal(view.currentStop, "99.5");
  assert.equal(view.stopAdjustments.length, 2);
  assert.deepEqual(view.stopAdjustments.map(a => a.newStop), ["95", "99.5"]);
});

test("loosening, stale, out-of-order and unsupported stop moves fail closed", () => {
  const active = replaySignalLifecycle(issuance(), [entry, adjust(2, "90", "95", 1)]);
  const code = fn => { try { fn(); return null; } catch (error) { assert.ok(error instanceof SignalLifecycleError); return error.code; } };
  assert.equal(code(() => applySignalEvent(active, adjust(3, "95", "94", 2))), "loosening_stop");
  assert.equal(code(() => applySignalEvent(active, adjust(3, "95", "95", 2))), "loosening_stop");
  assert.equal(code(() => applySignalEvent(active, adjust(3, "90", "96", 2))), "stale_event", "previous stop must match");
  assert.equal(code(() => applySignalEvent(active, adjust(3, "95", "96", 1))), "stale_event", "source candle must be newer");
  assert.equal(code(() => applySignalEvent(active, adjust(5, "95", "96", 2))), "out_of_order");
  assert.equal(code(() => applySignalEvent(active, adjust(3, "95", "121", 2))), "invalid_stop", "stop above price");
  const qualified = issueSignal(issuance());
  assert.equal(code(() => applySignalEvent(qualified, adjust(1, "90", "95", 1))), "invalid_transition");
});

test("rule-based exit ends in 'exited', never as a stop hit", () => {
  const view = replaySignalLifecycle(issuance(), [
    entry,
    { type: "rule_exit", eventId: "x", sequence: 2, occurredAtMs: T0 + 5 * DAY, sourceCandleOpenTimeMs: T0 + 4 * DAY, reason: "ensemble_score_below_exit_threshold", referencePrice: "110", fillPrice: "109.9", quantity: "1" }
  ]);
  assert.equal(view.state, "exited");
  assert.equal(view.terminalReason, "ensemble_score_below_exit_threshold");
  assert.equal(view.exits[0].kind, "rule_exit");
});

test("stop hits distinguish initial and trailing stops and cannot fill better than the stop", () => {
  const initial = replaySignalLifecycle(issuance(), [
    entry,
    { type: "stop_hit", eventId: "s", sequence: 2, occurredAtMs: T0 + 2 * DAY, sourceCandleOpenTimeMs: T0 + 2 * DAY, stopKind: "initial", stopPrice: "90", fillPrice: "89.5", quantity: "1" }
  ]);
  assert.equal(initial.state, "stopped");
  assert.equal(initial.terminalReason, "initial_stop_hit");
  assert.throws(() => replaySignalLifecycle(issuance(), [
    entry, adjust(2, "90", "95", 1),
    { type: "stop_hit", eventId: "s", sequence: 3, occurredAtMs: T0 + 3 * DAY, sourceCandleOpenTimeMs: T0 + 3 * DAY, stopKind: "initial", stopPrice: "95", fillPrice: "95", quantity: "1" }
  ]), /invalid_stop_kind/);
  assert.throws(() => replaySignalLifecycle(issuance(), [
    entry,
    { type: "stop_hit", eventId: "s", sequence: 2, occurredAtMs: T0 + 2 * DAY, sourceCandleOpenTimeMs: T0 + 2 * DAY, stopKind: "initial", stopPrice: "90", fillPrice: "91", quantity: "1" }
  ]), /invalid_fill/);
});

test("partial exits update remaining quantity and can never exceed the issued quantity", () => {
  const partial = (seq, qty, remaining) => ({ type: "partial_exit", eventId: "p" + seq, sequence: seq, occurredAtMs: T0 + (seq + 2) * DAY, sourceCandleOpenTimeMs: T0 + (seq + 1) * DAY, quantity: qty, remainingQuantity: remaining, referencePrice: "110", fillPrice: "109", reason: "score_decline" });
  const view = replaySignalLifecycle(issuance(), [entry, partial(2, "0.25", "0.75"), partial(3, "0.5", "0.25")]);
  assert.equal(view.remainingQuantity, "0.25");
  assert.equal(view.closedQuantity, "0.75");
  assert.equal(view.state, "active");
  assert.throws(() => applySignalEvent(view, partial(4, "0.25", "0")), /quantity_exceeded/, "a partial exit cannot close the remainder");
  assert.throws(() => applySignalEvent(view, partial(4, "0.3", "-0.05")), /quantity_exceeded/);
  assert.throws(() => applySignalEvent(view, partial(4, "0.1", "0.2")), /quantity_mismatch/);
  const finalExit = { type: "rule_exit", eventId: "f", sequence: 4, occurredAtMs: T0 + 9 * DAY, sourceCandleOpenTimeMs: T0 + 8 * DAY, reason: "ensemble_score_below_exit_threshold", referencePrice: "111", fillPrice: "110", quantity: "0.5" };
  assert.throws(() => applySignalEvent(view, finalExit), /quantity_mismatch/, "final exit must close exactly the remainder");
  const closed = applySignalEvent(view, { ...finalExit, quantity: "0.25" }).view;
  assert.equal(closed.closedQuantity, "1");
  assert.equal(closed.remainingQuantity, "0");
  assert.equal(closed.state, "exited");
});

test("duplicate delivery is idempotent; conflicting reuse of an event ID is rejected", () => {
  const view = replaySignalLifecycle(issuance(), [entry]);
  const exit = { type: "rule_exit", eventId: "x", sequence: 2, occurredAtMs: T0 + 5 * DAY, sourceCandleOpenTimeMs: T0 + 4 * DAY, reason: "r", referencePrice: "110", fillPrice: "110", quantity: "1" };
  const once = applySignalEvent(view, exit).view;
  const twice = applySignalEvent(once, exit);
  assert.equal(twice.status, "duplicate");
  assert.equal(twice.view.closedQuantity, "1", "duplicate exit does not double count");
  assert.equal(twice.view.exits.length, 1);
  assert.throws(() => applySignalEvent(once, { ...exit, fillPrice: "111" }), /conflicting_duplicate/);
  assert.throws(() => applySignalEvent(once, { ...exit, eventId: "y", sequence: 3 }), /terminal/);
});

test("lifecycle replay is deterministic", () => {
  const events = [entry, adjust(2, "90", "95", 1), adjust(3, "95", "97", 2),
    { type: "partial_exit", eventId: "p", sequence: 4, occurredAtMs: T0 + 5 * DAY, sourceCandleOpenTimeMs: T0 + 4 * DAY, quantity: "0.4", remainingQuantity: "0.6", referencePrice: "118", fillPrice: "117.9", reason: "score_decline" },
    { type: "stop_hit", eventId: "s", sequence: 5, occurredAtMs: T0 + 6 * DAY, sourceCandleOpenTimeMs: T0 + 6 * DAY, stopKind: "trailing", stopPrice: "97", fillPrice: "96.5", quantity: "0.6" }];
  const a = replaySignalLifecycle(issuance(), events);
  const b = replaySignalLifecycle(issuance(), events);
  const strip = v => JSON.stringify({ ...v, eventFingerprints: [...v.eventFingerprints] });
  assert.equal(strip(a), strip(b));
  assert.equal(a.state, "stopped");
  assert.equal(a.terminalReason, "trailing_stop_hit");
  assert.equal(a.currentStop, "97");
});

test("expiry, invalidation and cancellation are distinct pre-entry terminal states", () => {
  const view = issueSignal(issuance());
  assert.throws(() => applySignalEvent(view, { type: "expired", eventId: "e", sequence: 1, occurredAtMs: T0 + DAY, sourceCandleOpenTimeMs: null, reason: "entry_window_elapsed" }), /premature_expiry/);
  const expired = applySignalEvent(view, { type: "expired", eventId: "e", sequence: 1, occurredAtMs: T0 + 2 * DAY, sourceCandleOpenTimeMs: null, reason: "entry_candle_unavailable" }).view;
  assert.equal(expired.state, "expired");
  const cancelled = applySignalEvent(view, { type: "cancelled", eventId: "c", sequence: 1, occurredAtMs: T0 + DAY, sourceCandleOpenTimeMs: null, reason: "data_invalid" }).view;
  assert.equal(cancelled.state, "cancelled");
  assert.throws(() => applySignalEvent(view, { ...entry, occurredAtMs: T0 + 3 * DAY }), /entry_window_elapsed/);
});


test("new trade signal issuance accepts only the six 5m–1h intervals and waits for candle close", async () => {
  const { issueTradeSignal, TRADE_TIMEFRAMES, TIMEFRAME_MS } = await import("../../packages/domain/dist/index.js");
  const start = Date.UTC(2026, 0, 1);
  const make = timeframe => ({
    signalId: "trade-" + timeframe,
    strategyId: "VIE-TF-TEST",
    strategyVersion: "intraday-v1",
    configHash: "a".repeat(64),
    venue: "binance",
    productType: "spot",
    symbol: "BTCUSDT",
    timeframe,
    direction: "long",
    sourceCandleOpenTimeMs: start,
    issuedAtMs: start + TIMEFRAME_MS[timeframe],
    entryReferencePrice: "100",
    initialStopPrice: "99",
    quantity: "1",
    entryDeadlineMs: start + TIMEFRAME_MS[timeframe] + 60_000,
    dataSnapshotRef: "snapshot:" + timeframe
  });
  for (const timeframe of TRADE_TIMEFRAMES) {
    const signal = issueTradeSignal(make(timeframe));
    assert.equal(signal.issuance.timeframe, timeframe);
    assert.equal(signal.state, "qualified");
  }
  for (const timeframe of ["1m", "4h", "1d"]) {
    assert.throws(() => issueTradeSignal(make(timeframe)), /Trade timeframe must be one of/u);
  }
  assert.throws(() => issueTradeSignal({ ...make("5m"), issuedAtMs: start + 5 * 60_000 - 1 }),
    /only be issued after the selected source candle has fully closed/u);
  assert.throws(() => issueTradeSignal({ ...make("5m"), sourceCandleOpenTimeMs: start + 1 }),
    /aligned to the selected permitted timeframe/u);
});
