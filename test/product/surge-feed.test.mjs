import assert from "node:assert/strict";
import test from "node:test";

import { CONTEXT_LABELS, groupSurgeFeed, normaliseSymbol, renderSurgeFeed } from "../../packages/product/dist/index.js";

// Synthetic rows (FIXTURE, NOT EVIDENCE).
const row = (eventId, venue, symbol, windowMinutes, start, end, multiple, investigationStatus = null, productType = "spot") => ({
  eventId, venue, productType, symbol, windowMinutes, windowStart: start, windowEnd: end, multiple, severity: multiple >= 5 ? "high" : "alert",
  priceChangePct: null, detectedAt: end, investigationStatus });

test("[SF01] the same pair on several venues and intervals becomes one group; ids are not repeated", () => {
  const rows = [
    row("a", "binance", "SOLUSDT", 5, "2027-01-30T11:50:00Z", "2027-01-30T11:55:00Z", 6.2, "NO_MATCHING_EVENT_CONTEXT"),
    row("b", "bybit", "SOL-USDT", 5, "2027-01-30T11:50:00Z", "2027-01-30T11:55:00Z", 4.1),
    row("c", "binance", "SOLUSDT", 15, "2027-01-30T11:41:00Z", "2027-01-30T11:56:00Z", 3.4),
    row("a", "binance", "SOLUSDT", 5, "2027-01-30T11:50:00Z", "2027-01-30T11:55:00Z", 6.2),
  ];
  const g = groupSurgeFeed(rows, { contextVisible: true });
  assert.equal(g.length, 1);
  assert.equal(g[0].symbol, "SOLUSDT");
  assert.equal(g[0].venueCount, 2);
  assert.deepEqual(g[0].timeframes.map(t => t.windowMinutes), [5, 15]);
  assert.deepEqual(g[0].timeframes[0].venues.map(v => v.venue), ["binance", "bybit"], "sorted by multiple");
  assert.equal(g[0].primaryEventId, "a");
  assert.equal(g[0].severity, "high");
  assert.equal(g[0].fundamentalContext, "no_driver_established");
  assert.equal(normaliseSymbol("sol/usdt"), "SOLUSDT");
});

test("[SF02] separate moves, spot vs perp and other pairs stay separate; newest first; limit is bounded", () => {
  const rows = [
    row("a", "binance", "SOLUSDT", 5, "2027-01-30T10:00:00Z", "2027-01-30T10:05:00Z", 3),
    row("b", "binance", "SOLUSDT", 5, "2027-01-30T10:05:00Z", "2027-01-30T10:10:00Z", 3),
    row("c", "binance", "SOLUSDT", 5, "2027-01-30T10:00:00Z", "2027-01-30T10:05:00Z", 3, null, "linear_perpetual"),
    row("d", "bybit", "ETHUSDT", 5, "2027-01-30T11:00:00Z", "2027-01-30T11:05:00Z", 3),
  ];
  const g = groupSurgeFeed(rows, { contextVisible: true });
  assert.equal(g.length, 4, "touching windows are not overlapping; product types are separate");
  assert.equal(g[0].symbol, "ETHUSDT");
  assert.equal(groupSurgeFeed(rows, { contextVisible: true, limit: 0 }).length, 1);
  assert.equal(groupSurgeFeed([row("x", "binance", "BTCUSDT", 5, "bad", "bad", 3)], { contextVisible: true }).length, 0, "malformed rows are dropped");
});

test("[SF03] context status: hidden without the feature; possible context never reads as a cause; unchecked stays unchecked", () => {
  const base = s => [row("a", "binance", "SOLUSDT", 5, "2027-01-30T11:50:00Z", "2027-01-30T11:55:00Z", 6, s)];
  assert.equal(groupSurgeFeed(base("POTENTIAL_CATALYST_CANDIDATE"), { contextVisible: false })[0].fundamentalContext, "hidden");
  assert.equal(groupSurgeFeed(base("POTENTIAL_CATALYST_CANDIDATE"), { contextVisible: true })[0].fundamentalContext, "context_available");
  assert.equal(groupSurgeFeed(base(null), { contextVisible: true })[0].fundamentalContext, "not_checked");
  assert.match(CONTEXT_LABELS.context_available, /not a cause/u);
  assert.equal(CONTEXT_LABELS.hidden, "");
});

test("[SF04] /surges Telegram reply: one block per group, unexplained surges say so, link to the dashboard, not advice", () => {
  const groups = groupSurgeFeed([
    row("a", "binance", "SOLUSDT", 5, "2027-01-30T11:50:00Z", "2027-01-30T11:55:00Z", 6.2, "NO_MATCHING_EVENT_CONTEXT"),
    row("b", "bybit", "SOLUSDT", 5, "2027-01-30T11:50:00Z", "2027-01-30T11:55:00Z", 4.1, "NO_MATCHING_EVENT_CONTEXT"),
  ], { contextVisible: true });
  const r = renderSurgeFeed({ provisioned: true, groups }, "https://t.me/example_bot/app");
  assert.equal((r.text.match(/SOLUSDT/gu) ?? []).length, 1, "same pair on two venues is one block");
  assert.match(r.text, /5m: Binance 6\.2×, Bybit 4\.1×/u);
  assert.match(r.text, /No fundamental driver established/u);
  assert.match(r.text, /not signals/u);
  assert.match(r.text, /Not financial advice/u);
  assert.equal(r.buttons.length, 1);
  assert.match(renderSurgeFeed({ provisioned: true, groups: [] }, null).text, /No public volume surges in the last 48 hours/u);
  assert.match(renderSurgeFeed({ provisioned: false }, null).text, /not available yet/u);
});
