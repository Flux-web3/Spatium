import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { assertProtocolWindow, assessS05Eligibility, buildCoverageReport, protocolHash, protocolWindows, s05ProtocolV1, validateProtocol } from "../../packages/research/dist/index.js";
import { T0, candlesFromCloses, series, trendCloses } from "../helpers/candles.mjs";

const DAY = 86_400_000;
const base = (candles, o = {}) => ({ seriesId: "s", series: series(), sourceKind: "exchange_rest", dataClass: "exchange", provider: "binance", rightsStatus: "approved_private_historical_research",
  candles, fetchTotals: null, conflictOpenTimesMs: [], endpoints: ["https://api.binance.com/api/v3/klines"], asOfMs: 1, ...o });

test("[23][12] coverage reports are byte-identical for identical input and carry provenance", () => {
  const candles = candlesFromCloses(trendCloses(40));
  const a = buildCoverageReport(base(candles));
  const b = buildCoverageReport(base([...candles]));
  assert.equal(a.reportHash, b.reportHash);
  assert.equal(JSON.stringify(a.report), JSON.stringify(b.report));
  assert.equal(a.report.integrity.status, "pass");
  assert.equal(a.report.provider, "binance");
  assert.deepEqual(a.report.endpoints, ["https://api.binance.com/api/v3/klines"]);
  assert.equal(a.report.rightsStatus, "approved_private_historical_research");
  assert.equal(a.report.canonicalInstrument, null, "never inferred from the ticker");
  assert.match(a.report.dataSnapshotHash, /^[0-9a-f]{64}$/);
});

test("[16][17] missing candles are counted as missing (never zero), zero-volume is measured, conflicts fail integrity", () => {
  const candles = candlesFromCloses(trendCloses(30), { volume: i => (i === 3 ? "0" : "100") });
  const holed = [...candles.slice(0, 10), ...candles.slice(13)];
  const r = buildCoverageReport(base(holed, { conflictOpenTimesMs: [candles[5].openTimeMs] })).report;
  assert.equal(r.missingCandles, 3);
  assert.equal(r.receivedCandles, candles.length - 3);
  assert.equal(r.expectedCandles, candles.length);
  assert.equal(r.measuredZeroVolumeCandles, 1);
  assert.deepEqual(r.missingIntervals.map(i => i.candles), [3]);
  assert.equal(r.integrity.status, "fail");
  assert.ok(r.integrity.failures.includes("missing_candles:3"));
  assert.ok(r.integrity.failures.includes("unresolved_conflicts:1"));
  assert.equal(r.invalidRowsFromProvider, null, "no fetch evidence → unknown, not zero");
  assert.equal(buildCoverageReport(base([])).report.integrity.failures[0], "no_candles");
});

test("[19][20] series are never blended: Spot/perpetual and Binance Spot/Futures candles cannot share a report", () => {
  const spot = candlesFromCloses(trendCloses(5));
  const perp = candlesFromCloses(trendCloses(5), { seriesKey: series({ productType: "linear_perpetual" }) });
  assert.throws(() => buildCoverageReport(base([...spot.slice(0, 2), ...perp.slice(2)])), /never blended/);
  const bybit = candlesFromCloses(trendCloses(5), { seriesKey: series({ venue: "bybit" }) });
  assert.throws(() => buildCoverageReport(base([...spot, ...bybit])), /never blended/);
});

test("frozen S05 protocol: committed JSON equals the code definition; windows ordered; OOS cannot enter selection", () => {
  const p = s05ProtocolV1();
  const committed = JSON.parse(readFileSync(new URL("../../config/s05-real-data-protocol.v1.json", import.meta.url), "utf8"));
  assert.equal(protocolHash(validateProtocol(committed)), protocolHash(p), "config/s05-real-data-protocol.v1.json is the frozen protocol");
  assert.equal(p.windows.warmupCandles, 360);
  assert.equal(p.rvol.includes("not used"), true);
  const w = protocolWindows(p);
  assert.ok(w.train.endMs <= w.validation.startMs && w.validation.endMs <= w.oos.startMs);
  assert.throws(() => assertProtocolWindow(p, { startMs: Date.UTC(2021, 0, 1), endMs: Date.UTC(2024, 5, 1) }, "selection"), /Out-of-sample data cannot enter selection/);
  assert.throws(() => assertProtocolWindow(p, { startMs: Date.UTC(2023, 0, 1), endMs: Date.UTC(2024, 0, 2) }, "validation"), /Out-of-sample/);
  assert.throws(() => assertProtocolWindow(p, { startMs: w.oos.startMs, endMs: w.oos.endMs - DAY }, "final_oos"), /exactly the protocol OOS window/);
  assertProtocolWindow(p, { startMs: Date.UTC(2019, 0, 1), endMs: w.validation.endMs }, "selection");
  assert.throws(() => validateProtocol({ ...p, windows: { ...p.windows, warmupCandles: 100 } }), /Warm-up/);
  assert.throws(() => validateProtocol({ ...p, status: "draft" }), /frozen/);
});

test("[22] insufficient history or failed integrity blocks S05; synthetic data is never eligible", () => {
  const p = s05ProtocolV1();
  const ok = { integrityStatus: "pass", integrityFailures: [], dataClass: "exchange", firstCandleMs: Date.UTC(2019, 0, 1), lastCandleMs: Date.UTC(2026, 10, 29), timeframe: "1d" };
  assert.equal(assessS05Eligibility(p, ok).eligible, true);
  const late = assessS05Eligibility(p, { ...ok, firstCandleMs: Date.UTC(2021, 8, 1) });
  assert.equal(late.eligible, false, "SOL-like late inception: warm-up eats the training window");
  assert.ok(late.reasons.some(r => r.startsWith("insufficient_training_history")));
  assert.ok(assessS05Eligibility(p, { ...ok, integrityStatus: "fail", integrityFailures: ["missing_candles:2"] }).reasons[0].startsWith("coverage_integrity_failed"));
  assert.ok(assessS05Eligibility(p, { ...ok, dataClass: "synthetic" }).reasons.includes("data_class_not_allowed:synthetic"));
  assert.ok(assessS05Eligibility(p, { ...ok, timeframe: "4h" }).reasons.includes("timeframe_not_in_protocol:4h"), "4h is research-only");
  assert.equal(assessS05Eligibility(p, { ...ok, firstCandleMs: null, lastCandleMs: null }).reasons.at(-1), "no_history");
});
