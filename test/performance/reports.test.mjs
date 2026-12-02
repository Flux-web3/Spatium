import assert from "node:assert/strict";
import test from "node:test";

import { seriesKeyString } from "../../packages/domain/dist/index.js";
import { defaultS05Config, runS05Replay, summarizeTrades } from "../../packages/research/dist/index.js";
import {
  CANONICAL_BENCHMARK_POLICY_DRAFT,
  PUBLISHED_SIGNAL_FIELDS,
  PUBLISHED_SNAPSHOT_FIELDS,
  SHADOW_LABEL,
  assertAllowlisted,
  buildPeriodReport,
  methodologyDocument,
  outcomeStats,
  parsePeriod,
  periodOf,
  periodsBetween,
  publishSignal,
  publishSnapshot,
  runBenchmarkPortfolio,
  sampleAdequacy
} from "../../packages/performance/dist/index.js";
import { COSTS, DAY, FILL, T0, candlesFromCloses, series, trendCloses } from "../helpers/candles.mjs";
import { testPolicy } from "../helpers/performance.mjs";

// ---------------------------------------------------------------- fixtures
const SYMBOLS = ["BTCUSDT", "ETHUSDT"];
const fixture = SYMBOLS.map((symbol, k) => {
  const s = series({ symbol });
  const candles = candlesFromCloses(trendCloses(380 + k * 3, 60, 60), { seriesKey: s });
  const window = { startMs: T0, endMs: T0 + candles.length * DAY, label: "all" };
  const replay = runS05Replay({ runId: "rep-" + symbol, candles, config: defaultS05Config("1d"), costs: COSTS, fill: FILL, funding: { status: "not_applicable" }, window });
  return { s, key: seriesKeyString(s), candles, replay };
});
const END = Math.max(...fixture.map(f => f.candles.at(-1).closeTimeMs));
const signals = fixture.flatMap(f => f.replay.signals.map(sig => ({
  issuance: sig.view.issuance, events: sig.events, recordClass: "forward_shadow", dataClass: "synthetic", seriesKey: f.key
})));
const candlesBySeries = new Map(fixture.map(f => [f.key, f.candles]));
const base = (period, overrides = {}) => ({
  scope: "forward_shadow", period, asOfMs: END, signals, suppressed: [], candlesBySeries,
  costFor: () => COSTS, fundingFor: () => ({ status: "not_applicable" }), fillModelVersion: "next-open-v1", simulationVersion: "vie-shadow-sim-v2",
  portfolio: null, ...overrides
});
const firstSignalAt = Math.min(...signals.map(s => s.issuance.issuedAtMs));

// 30
test("daily periods use UTC calendar-day boundaries", () => {
  const p = periodOf("daily", Date.UTC(2026, 11, 1, 23, 59, 59, 999));
  assert.deepEqual(p, { kind: "daily", label: "2026-12-01", startMs: Date.UTC(2026, 11, 1), endMs: Date.UTC(2026, 11, 2) });
  assert.equal(periodOf("daily", Date.UTC(2026, 11, 2)).label, "2026-12-02", "midnight belongs to the new day");
  assert.deepEqual(parsePeriod("daily", "2028-02-29"), periodOf("daily", Date.UTC(2028, 1, 29)));
  assert.throws(() => parsePeriod("daily", "2027-02-29"), /round-trip|Invalid/);
});

// 31
test("ISO weeks run Monday–Sunday with ISO week-years", () => {
  const w = periodOf("iso_week", Date.UTC(2026, 0, 1)); // Thursday
  assert.equal(w.label, "2026-W01");
  assert.equal(new Date(w.startMs).toISOString(), "2025-12-29T00:00:00.000Z");
  assert.equal(new Date(w.startMs).getUTCDay(), 1, "Monday");
  assert.equal(w.endMs - w.startMs, 7 * DAY);
  assert.equal(periodOf("iso_week", Date.UTC(2021, 0, 3)).label, "2020-W53", "Sunday 3 Jan 2021 is in 2020-W53");
  assert.equal(periodOf("iso_week", Date.UTC(2027, 0, 1)).label, "2026-W53", "2026 has 53 ISO weeks");
  assert.equal(periodOf("iso_week", Date.UTC(2026, 11, 6, 23)).label, periodOf("iso_week", Date.UTC(2026, 10, 30)).label, "Sunday stays in Monday's week");
  for (const label of ["2020-W53", "2026-W01", "2026-W49", "2026-W53"]) assert.equal(parsePeriod("iso_week", label).label, label);
  assert.throws(() => parsePeriod("iso_week", "2025-W53"), /round-trip/);
});

// 32
test("month, quarter and year boundaries", () => {
  assert.deepEqual(periodOf("month", Date.UTC(2028, 1, 15)), { kind: "month", label: "2028-02", startMs: Date.UTC(2028, 1, 1), endMs: Date.UTC(2028, 2, 1) });
  assert.deepEqual(periodOf("quarter", Date.UTC(2026, 11, 31, 23)), { kind: "quarter", label: "2026-Q4", startMs: Date.UTC(2026, 9, 1), endMs: Date.UTC(2027, 0, 1) });
  assert.equal(periodOf("quarter", Date.UTC(2026, 3, 1)).label, "2026-Q2");
  assert.deepEqual(periodOf("year", Date.UTC(2026, 6, 1)), { kind: "year", label: "2026", startMs: Date.UTC(2026, 0, 1), endMs: Date.UTC(2027, 0, 1) });
  const months = periodsBetween("month", Date.UTC(2026, 10, 15), Date.UTC(2027, 1, 2));
  assert.deepEqual(months.map(m => m.label), ["2026-11", "2026-12", "2027-01", "2027-02"]);
  for (let i = 1; i < months.length; i += 1) assert.equal(months[i].startMs, months[i - 1].endMs, "contiguous, no gaps or overlaps");
});

// 33, 34
test("report snapshots are idempotent; changed inputs produce a different snapshot", () => {
  const period = periodOf("year", firstSignalAt);
  const a = buildPeriodReport(base(period));
  const b = buildPeriodReport(base(period));
  assert.equal(a.inputHash, b.inputHash);
  assert.equal(a.contentHash, b.contentHash);
  assert.deepEqual(a.content, b.content);
  const fewer = buildPeriodReport(base(period, { signals: signals.slice(1) }));
  assert.notEqual(fewer.inputHash, a.inputHash, "a correction (changed inputs) needs a new revision");
  assert.notEqual(fewer.contentHash, a.contentHash);
});

// 35, 36, 37
test("period reports reconcile to the ledgers, keep realized and unrealized apart and never count open trades as completed", () => {
  const months = periodsBetween("month", firstSignalAt, END);
  const reports = months.map(m => buildPeriodReport(base(m, { portfolio: { policy: testPolicy(), mode: "test", marginTables: [], fundingBySeries: new Map() } })));
  const closedEverywhere = reports.reduce((acc, r) => acc + r.content.independent.metrics.completed, 0);
  const full = buildPeriodReport(base({ kind: "year", label: "all", startMs: months[0].startMs, endMs: months.at(-1).endMs }, {
    portfolio: { policy: testPolicy(), mode: "test", marginTables: [], fundingBySeries: new Map() }
  }));
  // Every closed trade lands in exactly one month.
  const allClosed = fixture.flatMap(f => f.replay.trades).filter(t => t.status === "closed").length;
  assert.equal(closedEverywhere, allClosed);
  const sum = values => values.reduce((acc, v) => acc + Number(v), 0);
  assert.equal(sum(reports.map(r => r.content.independent.reconciliation.grossReturnSum)).toFixed(9),
    Number(full.content.independent.reconciliation.grossReturnSum).toFixed(9));
  // Portfolio realized net per month sums to the run's total realized net.
  const run = runBenchmarkPortfolio({
    runKey: "whole", policy: testPolicy(), mode: "test", cutoffMs: END, candlesBySeries, marginTables: [], fundingBySeries: new Map(),
    candidates: full.trades.map((t, i) => ({ signalId: t.signalId, seriesKey: signals.find(s => s.issuance.signalId === t.signalId).seriesKey, recordClass: "forward_shadow", dataClass: "synthetic", trade: t }))
  });
  assert.equal(sum(reports.map(r => r.content.portfolio.realizedNetPnl)).toFixed(6), Number(run.summary.realizedNetPnl).toFixed(6));
  // Each month's closing equity is the next month's opening equity.
  for (let i = 1; i < reports.length; i += 1) {
    assert.equal(reports[i].content.portfolio.equityAtPeriodStart, reports[i - 1].content.portfolio.equityAtCutoff);
  }
  // A month in which a position is open at the end: unrealized is separate, and open trades never enter the completed denominator.
  const withOpen = reports.find(r => r.content.funnel.openAtCutoff > 0);
  assert.ok(withOpen, "fixture has a month ending with an open trade");
  assert.equal(withOpen.content.independent.metrics.completed, withOpen.content.funnel.closedInPeriod);
  assert.equal(withOpen.content.independent.metrics.open, withOpen.content.funnel.openAtCutoff);
  assert.notEqual(withOpen.content.independent.unrealizedGrossPnl, "0");
});

// 38
test("breakeven ends winning and losing streaks", () => {
  const stats = outcomeStats(["0.1", "0.2", "0", "0.3", "-0.1", "-0.2", "0", "-0.1"]);
  assert.equal(stats.longestWinningStreak, 2);
  assert.equal(stats.longestLosingStreak, 2);
  assert.equal(stats.breakeven, 2);
  assert.equal(stats.currentStreak, -1);
  assert.equal(stats.winRate, "0.375", "breakeven stays in the denominator");
  assert.equal(outcomeStats(["0.1", "0"]).currentStreak, 0);
});

// 39, 41
test("profit factor and expectancy need complete net results; missing costs never create net metrics", () => {
  const period = periodOf("year", firstSignalAt);
  // Signals simulated WITHOUT a cost model (the report must use the model the signals were simulated with).
  const grossSignals = fixture.flatMap(f => runS05Replay({ runId: "gross-" + f.key, candles: f.candles, config: defaultS05Config("1d"), costs: null, fill: FILL,
    funding: { status: "not_applicable" }, window: { startMs: T0, endMs: T0 + f.candles.length * DAY, label: "all" } })
    .signals.map(sig => ({ issuance: sig.view.issuance, events: sig.events, recordClass: "forward_shadow", dataClass: "synthetic", seriesKey: f.key })));
  const gross = buildPeriodReport(base(period, { signals: grossSignals, costFor: () => null }));
  const m = gross.content.independent.metrics;
  assert.equal(m.basis, "gross_only");
  assert.equal(m.expectancy, null);
  assert.equal(m.profitFactor, null);
  assert.equal(gross.content.independent.realizedNetPnl, null);
  assert.equal(gross.content.independent.reconciliation.netReturnSum, null);
  assert.ok(gross.content.limitations.includes("net_unavailable_gross_only"));
  const net = buildPeriodReport(base(period));
  assert.equal(net.content.independent.basis, "net");
  assert.notEqual(net.content.independent.metrics.expectancy, null);
});

// 40
test("insufficient samples are labelled", () => {
  assert.equal(sampleAdequacy(0), "no_sample");
  assert.equal(sampleAdequacy(29), "statistically_insufficient");
  assert.equal(sampleAdequacy(30), "small_sample");
  assert.equal(sampleAdequacy(100), "research_sample");
  const report = buildPeriodReport(base(periodOf("year", firstSignalAt)));
  assert.equal(report.content.sampleAdequacy, "statistically_insufficient");
  assert.equal(report.content.independent.metrics.sampleAdequacy, "statistically_insufficient");
});

// 42
test("independent and benchmark-portfolio views stay separate; an unapproved policy is reported as not configured", () => {
  const period = periodOf("year", firstSignalAt);
  const report = buildPeriodReport(base(period, { portfolio: { policy: CANONICAL_BENCHMARK_POLICY_DRAFT, mode: "official", marginTables: [], fundingBySeries: new Map() } }));
  assert.equal(report.content.portfolio.status, "not_configured");
  assert.ok(report.content.limitations.includes("benchmark_portfolio_not_configured"));
  assert.ok(report.content.independent.metrics.completed > 0, "independent view still reported");
  assert.equal(report.content.funnel.portfolioSkipped, null, "no portfolio funnel without a runnable policy");
  const tested = buildPeriodReport(base(period, { portfolio: { policy: testPolicy(), mode: "test", marginTables: [], fundingBySeries: new Map() } }));
  assert.equal(tested.content.portfolio.status, "completed");
  assert.ok(tested.content.limitations.includes("test_only_benchmark_policy"));
  assert.notEqual(tested.content.portfolio.realizedNetPnl, tested.content.independent.realizedNetPnl, "different units and views, never merged");
});

test("partial periods disclose their cutoff", () => {
  const period = periodOf("month", firstSignalAt);
  const asOf = period.startMs + 10 * DAY;
  const report = buildPeriodReport(base(period, { asOfMs: asOf }));
  assert.equal(report.content.partial, true);
  assert.equal(report.content.cutoffMs, asOf);
  assert.ok(report.content.limitations.includes("partial_period"));
});

// ---------------------------------------------------------------- publication
const latest = buildPeriodReport(base({ kind: "year", label: "all", startMs: T0, endMs: END }));

// 43, 44
test("publication includes every eligible bot signal; inclusion never depends on user action", () => {
  const published = latest.trades.map(trade => publishSignal({ trade, recordClass: "forward_shadow", dataClass: "synthetic", direction: "long" }, "test_demo", END));
  assert.equal(published.length, signals.length);
  assert.deepEqual(new Set(published.map(p => p.publicId)).size, signals.length);
  // The projection has no "followed" input at all: every signal is published including never-followed ones.
  assert.equal(publishSignal.length, 3);
  assert.throws(() => publishSignal({ trade: latest.trades[0], recordClass: "backtest", dataClass: "synthetic", direction: "long" }, "test_demo", END), /forward-shadow/);
});

// 45, 46
test("published records contain exactly the allowlisted fields; private fields can never leak", () => {
  const poisoned = { ...latest.trades[0], userId: "u-1", accountBalance: "5000", apiKey: "secret", journal: "note", runId: "internal" };
  const record = publishSignal({ trade: poisoned, recordClass: "forward_shadow", dataClass: "synthetic", direction: "long", userId: "x" }, "test_demo", END);
  assert.deepEqual(Object.keys(record).sort(), [...PUBLISHED_SIGNAL_FIELDS].sort());
  const text = JSON.stringify(record);
  for (const secret of ["u-1", "5000", "secret", "note", "internal", poisoned.signalId]) assert.ok(!text.includes(secret), "no leak of " + secret);
  assert.throws(() => assertAllowlisted({ ...record, balance: "1" }, PUBLISHED_SIGNAL_FIELDS, "x"), /non-allowlisted field: balance/);
  const { publicId, ...missing } = record;
  void publicId;
  assert.throws(() => assertAllowlisted(missing, PUBLISHED_SIGNAL_FIELDS, "x"), /missing allowlisted field: publicId/);
  const snapshot = publishSnapshot({ reportKey: "k", revision: 1, generatedAtMs: END, content: latest.content, contentHash: latest.contentHash }, "test_demo");
  assert.deepEqual(Object.keys(snapshot).sort(), [...PUBLISHED_SNAPSHOT_FIELDS].sort());
});

// 54, 55
test("published results are labelled SHADOW / SIMULATED and synthetic data can never reach production publication", () => {
  const demo = publishSignal({ trade: latest.trades[0], recordClass: "forward_shadow", dataClass: "synthetic", direction: "long" }, "test_demo", END);
  assert.ok(demo.label.startsWith(SHADOW_LABEL));
  assert.match(demo.label, /TEST \/ SYNTHETIC DATA/);
  assert.equal(methodologyDocument().label, SHADOW_LABEL);
  assert.throws(() => publishSignal({ trade: latest.trades[0], recordClass: "forward_shadow", dataClass: "synthetic", direction: "long" }, "production", END), /refuses synthetic/);
  assert.throws(() => publishSignal({ trade: latest.trades[0], recordClass: "forward_shadow", dataClass: "local_import", direction: "long" }, "production", END), /refuses local_import/);
  assert.throws(() => publishSnapshot({ reportKey: "k", revision: 1, generatedAtMs: END, content: latest.content, contentHash: latest.contentHash }, "production"), /refuses synthetic/);
  const exchange = publishSignal({ trade: latest.trades[0], recordClass: "forward_shadow", dataClass: "exchange", direction: "long" }, "production", END);
  assert.equal(exchange.label, SHADOW_LABEL);
  // A test-only benchmark policy can never appear in production, even over exchange data.
  const tested = buildPeriodReport(base(periodOf("year", firstSignalAt), {
    signals: signals.map(s => ({ ...s, dataClass: "exchange" })),
    portfolio: { policy: testPolicy(), mode: "test", marginTables: [], fundingBySeries: new Map() }
  }));
  assert.throws(() => publishSnapshot({ reportKey: "k", revision: 1, generatedAtMs: END, content: tested.content, contentHash: tested.contentHash }, "production"), /test-only/);
});

test("summary metrics of the period equal a direct summary of the same trades", () => {
  const period = periodOf("year", firstSignalAt);
  const report = buildPeriodReport(base(period));
  const direct = summarizeTrades(report.trades.filter(t => t.status === "closed" && t.legs.at(-1).atMs >= period.startMs && t.legs.at(-1).atMs < report.content.cutoffMs + 1)
    .concat(report.trades.filter(t => t.status === "open")), period.startMs, report.content.cutoffMs);
  assert.equal(report.content.independent.metrics.completed, direct.completed);
  assert.equal(report.content.independent.metrics.grossReturnSum, direct.grossReturnSum);
});
