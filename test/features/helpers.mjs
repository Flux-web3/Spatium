// Hand-built one-minute aggregates for exact feature tests (no randomness).
import { decAdd } from "../../packages/domain/dist/index.js";
import { barsFromAggregates } from "../../packages/features/dist/index.js";

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const T0 = Date.UTC(2024, 0, 22);
export const EVAL = T0 + 7 * DAY;

export function identity(overrides = {}) {
  return { seriesKind: "trade_aggregate", seriesRef: "m-btc-spot", venue: "binance", productType: "spot", instrument: "BTCUSDT", quoteAsset: "USDT", mappingVersion: "v1", dataClass: "fixture", ...overrides };
}

/**
 * One minute aggregate. quote = buy + sell + unknown (strings, exact).
 * opts: { buy, sell, unknown, open, close, trades, state, reasons, rpi:{rpi,non,unk,status}, block:{...}, legacy }
 */
export function minute(t, opts = {}, id = identity()) {
  const buy = opts.buy ?? "500";
  const sell = opts.sell ?? "500";
  const unknown = opts.unknown ?? "0";
  const quote = opts.quote ?? decAdd(decAdd(buy, sell), unknown);
  const trades = opts.trades ?? 30;
  const state = opts.state ?? (Number(unknown) > 0 ? "degraded" : "complete");
  const unknownTrades = Number(unknown) > 0 ? Math.max(1, Math.round(trades / 10)) : 0;
  const buyTrades = Math.floor((trades - unknownTrades) / 2);
  const legacy = opts.legacy === true;
  const rpi = opts.rpi;
  const block = opts.block;
  return {
    series: { mappingId: id.seriesRef, venue: id.venue, productType: id.productType, venueInstrumentId: id.instrument, canonicalInstrumentId: id.instrument.replace("USDT", "/USDT"), quoteAsset: id.quoteAsset, mappingVersion: id.mappingVersion ?? "v1" },
    windowStartMs: t, windowEndMs: t + MIN, coverageState: state, coveredDurationMs: state === "complete" || state === "degraded" ? MIN : 30_000,
    openPrice: opts.open ?? "100", highPrice: opts.high ?? String(Math.max(Number(opts.open ?? 100), Number(opts.close ?? 100))), lowPrice: opts.low ?? String(Math.min(Number(opts.open ?? 100), Number(opts.close ?? 100))), closePrice: opts.close ?? "100",
    baseQuantity: opts.base ?? "10", quoteTurnover: quote, tradeCount: trades,
    takerBuyQuoteTurnover: Number(unknown) > 0 ? null : buy, takerSellQuoteTurnover: Number(unknown) > 0 ? null : sell,
    aggressorClassificationStatus: legacy ? null : Number(unknown) > 0 ? "partial" : "complete",
    aggressorBuyQuoteTurnover: legacy ? null : buy, aggressorSellQuoteTurnover: legacy ? null : sell, aggressorUnknownQuoteTurnover: legacy ? null : unknown,
    aggressorBuyTradeCount: legacy ? null : buyTrades, aggressorSellTradeCount: legacy ? null : trades - unknownTrades - buyTrades, aggressorUnknownTradeCount: legacy ? null : unknownTrades,
    duplicateEventCount: opts.duplicates ?? 0,
    rpiClassificationStatus: rpi?.status ?? "not_reported", rpiQuoteTurnover: rpi?.rpi ?? null, nonRpiQuoteTurnover: rpi?.non ?? null, rpiUnclassifiedQuoteTurnover: rpi?.unk ?? null,
    blockTradeClassificationStatus: block?.status ?? "not_reported", blockTradeQuoteTurnover: block?.block ?? null, nonBlockTradeQuoteTurnover: block?.non ?? null, blockTradeUnclassifiedQuoteTurnover: block?.unk ?? null,
    firstSourceEventTimeMs: t, lastSourceEventTimeMs: t + 59_000, firstSourceEventId: String(t), lastSourceEventId: String(t + 1), lastReceivedAtMs: t + 59_500,
    adapterVersions: ["fixture-v1"], aggregationVersion: "vie-agg-1m-v1", qualityReasons: opts.reasons ?? (Number(unknown) > 0 ? ["aggressor_partially_unknown"] : [])
  };
}

/** A 1m series over 8 days where only the listed minutes exist (others are missing bars). */
export function sparseSeries(minutes, id = identity(), from = T0, to = T0 + 8 * DAY) {
  return barsFromAggregates(id, minutes, "1m", { fromMs: from, toMs: to });
}

/** Baseline minutes for `at`: the seven aligned prior minutes with the given buy/sell turnover. */
export function baselineFor(at, opts = {}, id = identity()) {
  return [1, 2, 3, 4, 5, 6, 7].map(k => minute(at - k * DAY, opts, id));
}
