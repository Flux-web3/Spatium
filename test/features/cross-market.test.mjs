// VIE-006 cross-market layer: compatibility, alignment, no pooling, missing counterparts, lead/lag diagnostics.
import assert from "node:assert/strict";
import test from "node:test";

import { SeriesFeatureEngine, crossMarketActivity, crossMarketFlow, crossMarketLeadLag, crossMarketSynchronized, pairKind } from "../../packages/features/dist/index.js";
import { EVAL, HOUR, MIN, baselineFor, identity, minute, sparseSeries } from "./helpers.mjs";

const at = EVAL + 10 * HOUR;
const spot = identity({ seriesRef: "spot" });
const perp = identity({ seriesRef: "perp", productType: "linear_perpetual" });
const bybit = identity({ seriesRef: "bybit", venue: "bybit" });
const eth = identity({ seriesRef: "eth", instrument: "ETHUSDT" });
const xrp = identity({ seriesRef: "xrp", instrument: "XRPUSDT" });

function engine(id, mult, extra = {}) {
  return new SeriesFeatureEngine(sparseSeries([...baselineFor(at, {}, id), minute(at, { buy: String(500 * mult), sell: String(500 * mult), trades: 40, ...extra }, id)], id));
}

test("[pairKind] spot/perpetual, venue/venue and asset/asset only; everything else is incompatible", () => {
  assert.equal(pairKind(spot, perp), "spot_vs_perpetual");
  assert.equal(pairKind(spot, bybit), "venue_vs_venue");
  assert.equal(pairKind(spot, eth), "asset_vs_asset");
  assert.equal(pairKind(perp, bybit), null, "different venue AND product");
  assert.equal(pairKind(spot, identity({ seriesKind: "candle", seriesRef: "c" })), null, "trade-derived vs candle never compared");
  assert.equal(pairKind(spot, identity({ seriesRef: "x", instrument: "BTCUSDC", quoteAsset: "USDC" })), null);
});

test("[xm_activity] compares each series' own rvol (never raw turnover); divergence needs one expanding side and a gap; missing counterpart is not divergence", () => {
  const a = engine(spot, 3).rvol(at);
  const b = engine(perp, 1).rvol(at);
  const o = crossMarketActivity(spot, perp, a, b, "1m", at);
  assert.equal(o.availability, "available");
  assert.deepEqual([o.values.pairKind, o.values.agreement, o.values.divergence, o.values.rvolDifference], ["spot_vs_perpetual", "a_only_expanding", true, "2"]);
  assert.deepEqual(o.inputs.map(i => i.kind), ["feature_observation", "feature_observation"], "inputs are feature observations, not raw turnover");
  assert.ok(!JSON.stringify(o.values).includes("Turnover"), "no turnover in the comparison");
  const both = crossMarketActivity(spot, perp, a, engine(perp, 3).rvol(at), "1m", at);
  assert.deepEqual([both.values.agreement, both.values.divergence], ["both_expanding", false]);
  const missing = crossMarketActivity(spot, perp, a, undefined, "1m", at);
  assert.deepEqual([missing.availability, missing.values.divergence], ["missing_counterpart", false]);
  const unavailable = crossMarketActivity(spot, perp, a, new SeriesFeatureEngine(sparseSeries([minute(at, {}, perp)], perp)).rvol(at), "1m", at);
  assert.equal(unavailable.availability, "missing_counterpart");
  assert.equal(crossMarketActivity(spot, perp, a, engine(perp, 1).rvol(at - MIN), "1m", at).availability, "incompatible_pair", "misaligned window");
  assert.equal(crossMarketActivity(spot, { ...perp, dataClass: "exchange" }, a, b, "1m", at).availability, "mixed_data_class");
  assert.equal(crossMarketActivity(xrp, identity({ seriesRef: "xrp2", instrument: "XRPUSDT", venue: "bybit" }), a, b, "1m", at).availability, "not_in_allowlist");
});

test("[xm_flow] direction agreement uses eligible normalised delta and window returns", () => {
  const a = engine(spot, 1, { buy: "800", sell: "200", open: "100", close: "101" }).flowPrice(at);
  const b = engine(perp, 1, { buy: "200", sell: "800", open: "100", close: "99" }).flowPrice(at);
  const o = crossMarketFlow(spot, perp, a, b, "1m", at);
  assert.deepEqual([o.availability, o.values.flowAgreement, o.values.priceAgreement], ["available", "opposite", "opposite"]);
});

test("[xm_synchronized] synchronised vs isolated, with qualified and excluded series and reasons", () => {
  const ids = [spot, eth, identity({ seriesRef: "sol", instrument: "SOLUSDT" })];
  const entries = ids.map(id => ({ series: id, rvol: engine(id, 3).rvol(at) }));
  const s = crossMarketSynchronized(entries, "1m", at);
  assert.deepEqual([s.availability, s.values.pattern, s.values.qualified, s.values.expanding], ["available", "synchronised", 3, 3]);
  const iso = crossMarketSynchronized([{ series: ids[0], rvol: engine(ids[0], 3).rvol(at) }, { series: ids[1], rvol: engine(ids[1], 1).rvol(at) }, { series: ids[2], rvol: engine(ids[2], 1).rvol(at) }], "1m", at);
  assert.equal(iso.values.pattern, "isolated");
  const short = crossMarketSynchronized([{ series: ids[0], rvol: engine(ids[0], 3).rvol(at) }, { series: ids[1], rvol: undefined }, { series: xrp, rvol: engine(xrp, 3).rvol(at) }], "1m", at);
  assert.equal(short.availability, "insufficient_qualified_series");
  assert.deepEqual(short.values.excluded.map(e => e.reason).sort(), ["missing", "not_in_allowlist"]);
});

function leadLagReturns(end, n, phase, tag) {
  const m = new Map();
  for (let k = 0; k < n; k += 1) {
    const t = end - k * MIN;
    m.set(t, { ret: String(Math.sin((k + phase) / 3) / 100), barHash: tag + ":" + t });
  }
  return m;
}

test("[xm_lead_lag] needs enough aligned complete windows; computes lagged correlations without ever claiming a leading relationship or looking past t", () => {
  const end = at;
  const ra = leadLagReturns(end, 300, 0, "a");
  const rb = leadLagReturns(end, 300, 1, "b");
  const ok = crossMarketLeadLag(spot, eth, ra, rb, "1m", end, MIN);
  assert.equal(ok.availability, "available");
  assert.equal(ok.values.claim, "none");
  assert.equal(ok.values.correlations.length, 7);
  assert.ok(ok.values.correlations.every(c => c.observations > 0));
  const few = crossMarketLeadLag(spot, eth, new Map([...ra].slice(0, 50)), rb, "1m", end, MIN);
  assert.equal(few.availability, "insufficient_aligned_observations");
  assert.equal(few.values.alignedObservations, 50);
  // Adding returns after t changes nothing.
  const later = new Map(ra);
  for (let k = 1; k <= 10; k += 1) later.set(end + k * MIN, { ret: "0.5", barHash: "future" });
  assert.equal(crossMarketLeadLag(spot, eth, later, rb, "1m", end, MIN).observationHash, ok.observationHash);
});

test("[review 4] xm_lead_lag enforces the pair, allowlist and data-class rules", () => {
  const ra = leadLagReturns(at, 300, 0, "a");
  const rb = leadLagReturns(at, 300, 1, "b");
  const outside = crossMarketLeadLag(spot, xrp, ra, rb, "1m", at, MIN);
  assert.equal(outside.availability, "not_in_allowlist");
  assert.deepEqual(outside.reasons, ["not_in_allowlist:XRPUSDT"]);
  assert.deepEqual(outside.values.correlations, []);
  assert.deepEqual(outside.inputs, [], "a refused pair reads no source windows");
  assert.equal(crossMarketLeadLag(xrp, spot, ra, rb, "1m", at, MIN).availability, "not_in_allowlist", "either side");
  assert.equal(crossMarketLeadLag(perp, bybit, ra, rb, "1m", at, MIN).availability, "incompatible_pair");
  assert.equal(crossMarketLeadLag(spot, identity({ seriesKind: "candle", seriesRef: "c", instrument: "ETHUSDT" }), ra, rb, "1m", at, MIN).availability, "incompatible_pair");
  const mixed = crossMarketLeadLag(spot, identity({ seriesRef: "eth-x", instrument: "ETHUSDT", dataClass: "synthetic" }), ra, rb, "1m", at, MIN);
  assert.equal(mixed.availability, "mixed_data_class");
  assert.deepEqual(mixed.reasons, ["mixed_data_class:fixture/synthetic"]);
});

test("[review 4] xm_lead_lag carries deterministic per-series input provenance with the exact source-window range and count", () => {
  const ra = leadLagReturns(at, 600, 0, "a");
  const rb = leadLagReturns(at, 600, 1, "b");
  const o = crossMarketLeadLag(spot, eth, ra, rb, "1m", at, MIN);
  assert.equal(o.inputs.length, 2);
  const [ia, ib] = o.inputs;
  // lookbackWindows 500, maxLag 3: A reads [t-499, t]; B additionally 3 earlier windows for negative lags.
  assert.equal(ia.kind, "trade_aggregate_bars");
  assert.match(ia.ref, /m-btc-spot|spot/);
  assert.equal(ia.firstOpenTimeMs, at - 499 * MIN);
  assert.equal(ia.lastOpenTimeMs, at);
  assert.equal(ia.count, 500);
  assert.equal(ib.firstOpenTimeMs, at - 502 * MIN);
  assert.equal(ib.lastOpenTimeMs, at);
  assert.equal(ib.count, 503);
  assert.match(ia.hash, /^[0-9a-f]{64}$/);
  assert.notEqual(ia.hash, ib.hash);
  assert.equal(o.values.alignedObservations, 500);
  assert.equal(o.values.alignedFirstOpenTimeMs, at - 499 * MIN);
  assert.equal(o.values.alignedLastOpenTimeMs, at);
  // Stable on replay, independent of map insertion order.
  const again = crossMarketLeadLag(spot, eth, new Map([...ra].reverse()), new Map([...rb].reverse()), "1m", at, MIN);
  assert.deepEqual(again.inputs, o.inputs);
  assert.equal(again.observationHash, o.observationHash);
  // Windows outside the read range (older, or after t) do not change provenance.
  const extra = new Map(ra);
  extra.set(at - 1000 * MIN, { ret: "9", barHash: "old" });
  extra.set(at + MIN, { ret: "9", barHash: "future" });
  assert.deepEqual(crossMarketLeadLag(spot, eth, extra, rb, "1m", at, MIN).inputs, o.inputs);
  // A changed source bar inside the window changes that series' input hash (and the observation), not the other's.
  const changed = new Map(ra);
  changed.set(at - 5 * MIN, { ...ra.get(at - 5 * MIN), barHash: "corrected" });
  const c = crossMarketLeadLag(spot, eth, changed, rb, "1m", at, MIN);
  assert.notEqual(c.inputs[0].hash, ia.hash);
  assert.equal(c.inputs[1].hash, ib.hash);
  assert.notEqual(c.observationHash, o.observationHash);
  assert.equal(c.identityHash, o.identityHash);
});

test("[review 4] xm_lead_lag: BTC/ETH and BTC/SOL accepted when eligible; missing counterpart is unavailable (never divergence or a result); off-grid timestamps refused", () => {
  const sol = identity({ seriesRef: "sol", instrument: "SOLUSDT" });
  const ra = leadLagReturns(at, 600, 0, "a");
  const rb = leadLagReturns(at, 600, 1, "b");
  assert.equal(crossMarketLeadLag(spot, eth, ra, rb, "1m", at, MIN).availability, "available", "BTC/ETH");
  const bs = crossMarketLeadLag(spot, sol, ra, rb, "1m", at, MIN);
  assert.equal(bs.availability, "available", "BTC/SOL");
  assert.equal(bs.inputs.length, 2);
  const missing = crossMarketLeadLag(spot, sol, ra, new Map(), "1m", at, MIN);
  assert.equal(missing.availability, "insufficient_aligned_observations");
  assert.equal(missing.values.alignedObservations, 0);
  assert.deepEqual(missing.values.correlations, []);
  assert.equal(missing.values.bestLag, null);
  assert.equal(missing.inputs[1].count, 0, "the empty counterpart is recorded, not filled");
  // Gaps are not filled: removing windows from B lowers the aligned count by exactly that many.
  const gappy = new Map(rb);
  for (let k = 0; k < 10; k += 1) gappy.delete(at - k * 7 * MIN);
  assert.equal(crossMarketLeadLag(spot, eth, ra, gappy, "1m", at, MIN).values.alignedObservations, 490);
  const offGrid = new Map(rb);
  offGrid.set(at - 30_000, { ret: "0", barHash: "x" });
  assert.throws(() => crossMarketLeadLag(spot, eth, ra, offGrid, "1m", at, MIN), /not aligned/);
  assert.throws(() => crossMarketLeadLag(spot, eth, ra, rb, "1m", at + 1, MIN), /not aligned/);
});

test("[review 5] cross-market trade evidence: pair minTradeCount is the weaker series (null if either unknown); synchronised uses every contributing series", () => {
  const a = engine(spot, 3, { trades: 400 }).rvol(at);
  const bLow = engine(perp, 1, { trades: 7 }).rvol(at);
  const bHigh = engine(perp, 1, { trades: 300 }).rvol(at);
  assert.equal(a.values.tradeCount, 400);
  assert.equal(crossMarketActivity(spot, perp, a, bHigh, "1m", at).values.minTradeCount, 300, "both above the minimum");
  assert.equal(crossMarketActivity(spot, perp, a, bLow, "1m", at).values.minTradeCount, 7, "one series below the minimum");
  const unknown = { ...bHigh, values: { ...bHigh.values, tradeCount: null } };
  assert.equal(crossMarketActivity(spot, perp, a, unknown, "1m", at).values.minTradeCount, null, "missing trade evidence");
  const sol = identity({ seriesRef: "sol", instrument: "SOLUSDT" });
  // Three series expand with many trades; SOL qualifies (contributes) without expanding and has only 4 trades.
  const sync = crossMarketSynchronized([
    { series: spot, rvol: engine(spot, 3, { trades: 400 }).rvol(at) },
    { series: eth, rvol: engine(eth, 3, { trades: 500 }).rvol(at) },
    { series: bybit, rvol: engine(bybit, 3, { trades: 450 }).rvol(at) },
    { series: sol, rvol: engine(sol, 1, { trades: 4 }).rvol(at) }], "1m", at);
  assert.equal(sync.values.pattern, "synchronised");
  assert.equal(sync.values.minTradeCount, 4, "insufficient evidence in any contributing series bounds the whole");
});
