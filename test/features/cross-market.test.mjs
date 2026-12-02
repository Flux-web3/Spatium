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

test("[xm_lead_lag] needs enough aligned complete windows; computes lagged correlations without ever claiming a leading relationship or looking past t", () => {
  const ra = new Map();
  const rb = new Map();
  const end = at;
  for (let k = 0; k < 300; k += 1) {
    const t = end - k * MIN;
    ra.set(t, String(Math.sin(k / 3) / 100));
    rb.set(t, String(Math.sin((k + 1) / 3) / 100));
  }
  const ok = crossMarketLeadLag(spot, eth, ra, rb, "1m", end, MIN);
  assert.equal(ok.availability, "available");
  assert.equal(ok.values.claim, "none");
  assert.equal(ok.values.correlations.length, 7);
  assert.ok(ok.values.correlations.every(c => c.observations > 0));
  const few = crossMarketLeadLag(spot, eth, new Map([...ra].slice(0, 50)), rb, "1m", end, MIN);
  assert.equal(few.availability, "insufficient_aligned_observations");
  // Adding returns after t changes nothing.
  const later = new Map(ra);
  for (let k = 1; k <= 10; k += 1) later.set(end + k * MIN, "0.5");
  assert.equal(crossMarketLeadLag(spot, eth, later, rb, "1m", end, MIN).observationHash, ok.observationHash);
});
