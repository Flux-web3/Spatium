import assert from "node:assert/strict";
import test from "node:test";

import { parseBinanceCandlePage, parseBybitCandlePage, PublicRestError } from "../../packages/exchange-adapters/dist/index.js";
import { CandleCollector, SharedRatePacer, activityRefusal, backfillRunKey, buildTradeFeedReport, reconcileTradesWithKlines } from "../../packages/ingestion/dist/index.js";
import { FakeClock } from "../helpers/fakes.mjs";

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);
const key = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };
const series = { seriesId: "s1", key, sourceKind: "exchange_rest", collectionEnabled: true };
const row = t => [t, "99", "101", "98", "100", "10", t + H - 1, "1000", 5, "1", "1", "0"];

/** Store with resumable checkpoints and duplicate accounting. */
class CheckpointStore {
  constructor({ refusal = () => null } = {}) { this.candles = new Map(); this.inserts = 0; this.duplicates = 0; this.checkpoints = new Map(); this.refusal = refusal; this.refusalCalls = []; }
  async latestOpenTime() { return this.candles.size === 0 ? null : Math.max(...this.candles.keys()); }
  async insertCandles(_s, candles) {
    let inserted = 0; let dup = 0;
    for (const c of candles) { if (this.candles.has(c.openTimeMs)) dup += 1; else { this.candles.set(c.openTimeMs, c); inserted += 1; } }
    this.inserts += inserted; this.duplicates += dup;
    return { inserted, identicalDuplicates: dup, conflicts: 0, rejected: [] };
  }
  async recordCollectionOutcome() {}
  async collectionRefusal(s, mode, at) { this.refusalCalls.push(mode); return this.refusal(mode, at); }
  async loadCheckpoint(id, runKey) { return this.checkpoints.get(id + "|" + runKey) ?? null; }
  async saveCheckpoint(c) { this.checkpoints.set(c.seriesId + "|" + c.runKey, c); }
}

function source(clock, { failOnCall = null } = {}) {
  const calls = [];
  return {
    calls,
    endpointFor: () => "https://api.binance.com/api/v3/klines",
    async fetchPage(s, startMs, limit) {
      calls.push(startMs);
      if (calls.length === failOnCall) throw new PublicRestError({ kind: "network", url: "x", message: "connection reset" });
      const rows = [];
      for (let i = 0; i < limit && startMs + i * H + H <= clock.now(); i += 1) rows.push(row(startMs + i * H));
      return parseBinanceCandlePage(rows, s, clock.now(), "test");
    }
  };
}

test("[13] backfill resumes from its checkpoint after an interruption, without duplicates or re-fetching", async () => {
  const clock = new FakeClock(T0 + 100 * H);
  const store = new CheckpointStore();
  const range = { fromMs: T0, untilMs: T0 + 59 * H, mode: "historical" };
  const failing = source(clock, { failOnCall: 4 });
  const first = await new CandleCollector({ source: failing, store, clock, pageLimit: 10 }).collect(series, range);
  assert.equal(first.status, "failed");
  assert.equal(store.inserts, 30);
  const cp = store.checkpoints.get("s1|" + backfillRunKey("historical", T0, T0 + 59 * H));
  assert.equal(cp.status, "failed");
  assert.equal(cp.cursorMs, T0 + 30 * H, "checkpoint points at the first unfetched candle");
  const resumed = source(clock);
  const second = await new CandleCollector({ source: resumed, store, clock, pageLimit: 10 }).collect(series, range);
  assert.equal(second.status, "completed");
  assert.equal(resumed.calls[0], T0 + 30 * H, "resume starts at the checkpoint, not at --from");
  assert.equal(store.inserts, 60);
  assert.equal(store.duplicates, 0, "no candle is re-inserted");
  const third = await new CandleCollector({ source: resumed, store, clock, pageLimit: 10 }).collect(series, range);
  assert.equal(third.status, "nothing_to_fetch", "a completed run key is not re-fetched");
});

test("[14] shared rate pacer serialises and spaces requests per origin across collectors and honours the weight budget", async () => {
  let now = 0;
  const sleeps = [];
  const pacer = new SharedRatePacer({ minIntervalMs: 1000, now: () => now, sleep: async ms => { sleeps.push(ms); now += ms; },
    budget: { delayMs: (origin, t) => (origin === "https://api.binance.com" && t < 500 ? 5000 : 0) } });
  await Promise.all([pacer.beforeRequest("https://api.binance.com"), pacer.beforeRequest("https://api.binance.com"), pacer.beforeRequest("https://api.binance.com")]);
  assert.deepEqual(sleeps, [5000, 1000, 1000], "weight budget first, then 1 s spacing for each queued request");
  const clock = new FakeClock(T0 + 30 * H);
  const seen = [];
  const counting = { beforeRequest: async origin => { seen.push(origin); } };
  await new CandleCollector({ source: source(clock), store: new CheckpointStore(), clock, pageLimit: 10, pacer: counting }).collect(series, { fromMs: T0, mode: "historical" });
  assert.equal(seen.length, 3, "every page request passes through the shared pacer");
  assert.ok(seen.every(o => o === "https://api.binance.com"));
});

test("[3][11] collection mode is checked against the rights gate before the first request (historical ≠ forward; revoked/expired refuse)", async () => {
  const clock = new FakeClock(T0 + 30 * H);
  const src = source(clock);
  const store = new CheckpointStore({ refusal: mode => (mode === "forward" ? "purpose_mismatch" : "entitlement_revoked") });
  const fwd = await new CandleCollector({ source: src, store, clock }).collect(series, { mode: "forward" });
  assert.equal(fwd.status, "refused_rights");
  assert.equal(fwd.error, "purpose_mismatch");
  const hist = await new CandleCollector({ source: src, store, clock }).collect(series, { fromMs: T0, mode: "historical" });
  assert.equal(hist.error, "entitlement_revoked");
  assert.equal(src.calls.length, 0, "no request is sent when rights refuse");
  assert.deepEqual(store.refusalCalls, ["forward", "historical"]);
});

test("[15][18] Bybit klines: still-open candle excluded; volume is base coin and turnover is quote, kept separate", () => {
  const bybit = { venue: "bybit", productType: "linear_perpetual", symbol: "BTCUSDT", timeframe: "1h" };
  const page = parseBybitCandlePage({ retCode: 0, result: { category: "linear", symbol: "BTCUSDT", list: [
    [String(T0 + 2 * H), "100", "102", "99", "101", "9", "900"], [String(T0 + H), "100", "102", "99", "101", "3", "301.5"], [String(T0), "99", "101", "98", "100", "2", "200"]
  ] } }, bybit, T0 + 2 * H + 1, "test");
  assert.deepEqual(page.closed.map(c => c.openTimeMs), [T0, T0 + H]);
  assert.equal(page.openCandlesSkipped, 1);
  assert.equal(page.closed[1].baseVolume, "3");
  assert.equal(page.closed[1].quoteVolume, "301.5");
  assert.equal(page.closed[1].tradeCount, null, "not reported → null, never zero");
});

const snap = (o = {}) => ({ provider: "bybit", venue: "bybit", productType: "linear_perpetual", dataset: "trades", accessChannel: "public_websocket_and_rest",
  purpose: "private_forward_research", rightsStatus: "approved", serviceMonitoringPermission: "pending_written_clarification", writtenClarificationEvidence: null,
  reviewDueAtMs: T0 + 1e10, expiresAtMs: null, ...o });

test("[5][6] Bybit: benchmarking, connectivity probes and feed observation refuse without written permission (API Terms 6.6)", () => {
  const req = activity => ({ activity, provider: "bybit", venue: "bybit", productType: "linear_perpetual", atMs: T0 });
  for (const activity of ["service_benchmark", "connectivity_probe", "feed_quality_observation"]) {
    assert.equal(activityRefusal(req(activity), [snap()]), "bybit_api_terms_6_6_written_permission_required", activity);
  }
  assert.equal(activityRefusal(req("service_benchmark"), [snap({ serviceMonitoringPermission: "permitted" })]), "bybit_api_terms_6_6_written_permission_required",
    "a permission flag without the written clarification evidence is not enough");
  const cleared = snap({ serviceMonitoringPermission: "permitted", writtenClarificationEvidence: "corr/bybit-2027-01-10.pdf" });
  assert.equal(activityRefusal(req("feed_quality_observation"), [cleared]), null);
  assert.equal(activityRefusal(req("trade_stream_validation"), [snap({ rightsStatus: "pending_written_clarification" })]), "no_current_approved_trades_private_forward_research_entitlement");
  assert.equal(activityRefusal({ ...req("connectivity_probe"), provider: "binance", venue: "binance" }, []), "service_monitoring_not_permitted_in_register");
});

test("[1][3] activity policy: archive or historical approvals never authorise forward collection; expired approvals refuse", () => {
  const req = activity => ({ activity, provider: "binance", venue: "binance", productType: "spot", atMs: T0 });
  const hist = { ...snap({ provider: "binance", venue: "binance", productType: "spot", dataset: "klines", accessChannel: "public_rest", purpose: "private_historical_research" }) };
  assert.equal(activityRefusal(req("historical_collection"), [hist]), null);
  assert.match(activityRefusal(req("forward_collection"), [hist]), /no_current_approved_klines_private_forward_research/);
  assert.match(activityRefusal(req("historical_collection"), [{ ...hist, expiresAtMs: T0 - 1 }]), /no_current_approved/);
  assert.match(activityRefusal(req("historical_collection"), [{ ...hist, reviewDueAtMs: T0 - 1 }]), /no_current_approved/);
});

const identity = (venue = "binance") => ({ venue, productType: "spot", venueInstrumentId: "BTCUSDT", canonicalInstrumentId: "BTC-USDT", baseAsset: "BTC", quoteAsset: "USDT",
  settlementAsset: null, sourceQuantityUnit: "base_asset", contractSizeInBaseAsset: null, mappingVersion: "v1" });
const trade = (id, t, o = {}) => ({ schemaVersion: 1, identity: identity(o.venue), sourceEventId: String(id), eventTimeMs: t, exchangeEventTimeMs: t, receivedAtMs: t + (o.lag ?? 50),
  sourceQuantity: "1", sourceQuantityUnit: "base_asset", baseQuantity: o.base === undefined ? "1" : o.base, price: "100", quoteTurnover: "100",
  aggressor: { status: "known", side: "buyer", source: "reconstructed_from_buyer_is_maker" }, rpiClassification: { status: "not_reported", reason: "field_unavailable" },
  isBlockTrade: null, sourceSequence: o.seq ?? null, rawPayloadHash: null, adapterVersion: "t" });

test("trade-feed report: Binance ID gaps and duplicates; Bybit shared sequences are not gaps; missing quantity is never zero", () => {
  const b = buildTradeFeedReport([trade(1, T0), trade(2, T0 + 1), trade(2, T0 + 1), trade(5, T0 + 2, { lag: -3 })]);
  assert.equal(b.duplicateTradeIds, 1);
  assert.deepEqual([b.idChain.gaps, b.idChain.missingIds], [1, 2]);
  assert.equal(b.receiveLagMs.negative, 1, "negative lag is reported as a clock problem, not hidden");
  const y = buildTradeFeedReport([trade("a", T0, { venue: "bybit", seq: "9" }), trade("b", T0, { venue: "bybit", seq: "9" }), trade("c", T0 + 5, { venue: "bybit", seq: "10" })]);
  assert.equal(y.trades, 3, "each trade in a multi-trade message counts individually");
  assert.equal(y.sharedSequenceGroups, 1);
  assert.equal(y.idChain.applicable, false);
  assert.throws(() => buildTradeFeedReport([trade(1, T0), trade(2, T0, { venue: "bybit" })]), /mixes instruments/);
  const k = [{ series: key, openTimeMs: T0, closeTimeMs: T0 + H, open: "1", high: "1", low: "1", close: "1", baseVolume: "2.5", quoteVolume: null, tradeCount: 3, isFinal: true, source: "t" }];
  const rows = reconcileTradesWithKlines([trade(1, T0 + 10), trade(2, T0 + 20)], k, "1h", { startMs: T0 + 5, endMs: T0 + 2 * H });
  assert.equal(rows[0].coverage, "partial_capture");
  assert.equal(rows[0].baseVolumeDifference, "-0.5", "difference reported, not forced to zero");
  assert.equal(reconcileTradesWithKlines([trade(1, T0 + 10, { base: null })], k, "1h", { startMs: T0, endMs: T0 + H })[0].tradeBaseVolume, null);
});
