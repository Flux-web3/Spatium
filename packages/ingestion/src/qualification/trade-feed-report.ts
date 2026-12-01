import { TIMEFRAME_MS, decAdd, decSub, type Candle, type CandleTimeframe, type TradeObservation } from "@vie-mavi/domain";

/**
 * Offline public trade-feed qualification for ONE venue/product/symbol
 * capture. It reports what the feed delivered; it does not judge the feed
 * "operational". Bybit messages can carry many trades and share a sequence:
 * trades are counted individually and shared sequences are reported, not
 * treated as gaps or duplicates.
 */
export const TRADE_FEED_REPORT_VERSION = "spatium-trade-feed-v1";

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

export interface TradeFeedReport {
  readonly reportVersion: string;
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  readonly mappingVersion: string;
  readonly trades: number;
  readonly firstEventTime: string | null;
  readonly lastEventTime: string | null;
  readonly duplicateTradeIds: number;
  readonly idChain: { readonly applicable: boolean; readonly gaps: number; readonly missingIds: number; readonly note: string };
  readonly sharedSequenceGroups: number;
  readonly eventTimeRegressions: number;
  readonly receiveLagMs: { readonly min: number | null; readonly p50: number | null; readonly p95: number | null; readonly max: number | null; readonly negative: number };
  readonly aggressor: Readonly<Record<string, number>>;
  readonly rpi: Readonly<Record<string, number>>;
  readonly blockTrades: { readonly flagged: number; readonly notFlagged: number; readonly notReported: number };
  readonly missingBaseQuantity: number;
  readonly missingQuoteTurnover: number;
  readonly sourceQuantityUnits: Readonly<Record<string, number>>;
}

export function buildTradeFeedReport(trades: readonly TradeObservation[]): TradeFeedReport {
  if (trades.length === 0) throw new RangeError("No trades captured: nothing to qualify.");
  const id0 = trades[0]!.identity;
  for (const t of trades) {
    if (t.identity.venue !== id0.venue || t.identity.productType !== id0.productType || t.identity.venueInstrumentId !== id0.venueInstrumentId) {
      throw new RangeError("Trade capture mixes instruments; qualify one venue/product/symbol at a time.");
    }
  }
  const seen = new Set<string>();
  let duplicates = 0;
  for (const t of trades) {
    if (seen.has(t.sourceEventId)) duplicates += 1;
    seen.add(t.sourceEventId);
  }
  // Binance aggregate IDs form a contiguous chain; Bybit trade IDs do not.
  let gaps = 0;
  let missingIds = 0;
  const chain = id0.venue === "binance";
  if (chain) {
    const ids = [...seen].map(id => BigInt(id)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (let i = 1; i < ids.length; i += 1) {
      const step = ids[i]! - ids[i - 1]!;
      if (step > 1n) {
        gaps += 1;
        missingIds += Number(step - 1n);
      }
    }
  }
  const bySequence = new Map<string, number>();
  for (const t of trades) if (t.sourceSequence !== null) bySequence.set(t.sourceSequence, (bySequence.get(t.sourceSequence) ?? 0) + 1);
  let regressions = 0;
  for (let i = 1; i < trades.length; i += 1) if (trades[i]!.eventTimeMs < trades[i - 1]!.eventTimeMs) regressions += 1;
  const lags = trades.map(t => t.receivedAtMs - t.eventTimeMs).sort((a, b) => a - b);
  const count = (key: (t: TradeObservation) => string): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const t of trades) out[key(t)] = (out[key(t)] ?? 0) + 1;
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
  };
  return {
    reportVersion: TRADE_FEED_REPORT_VERSION,
    venue: id0.venue,
    productType: id0.productType,
    symbol: id0.venueInstrumentId,
    mappingVersion: id0.mappingVersion,
    trades: trades.length,
    firstEventTime: new Date(Math.min(...trades.map(t => t.eventTimeMs))).toISOString(),
    lastEventTime: new Date(Math.max(...trades.map(t => t.eventTimeMs))).toISOString(),
    duplicateTradeIds: duplicates,
    idChain: chain
      ? { applicable: true, gaps, missingIds, note: "Binance aggregate trade IDs are contiguous; missing IDs are unrecovered events unless later recovered via REST fromId." }
      : { applicable: false, gaps: 0, missingIds: 0, note: "Bybit public trade IDs are not a contiguous chain; completeness cannot be proven from IDs." },
    sharedSequenceGroups: [...bySequence.values()].filter(n => n > 1).length,
    eventTimeRegressions: regressions,
    receiveLagMs: { min: lags[0] ?? null, p50: percentile(lags, 50), p95: percentile(lags, 95), max: lags.at(-1) ?? null, negative: lags.filter(l => l < 0).length },
    aggressor: count(t => (t.aggressor.status === "known" ? t.aggressor.side + ":" + t.aggressor.source : "unknown:" + t.aggressor.reason)),
    rpi: count(t => (t.rpiClassification.status === "per_trade_flag" ? "flag:" + String(t.rpiClassification.isRpi) : t.rpiClassification.status)),
    blockTrades: {
      flagged: trades.filter(t => t.isBlockTrade === true).length,
      notFlagged: trades.filter(t => t.isBlockTrade === false).length,
      notReported: trades.filter(t => t.isBlockTrade === null).length
    },
    missingBaseQuantity: trades.filter(t => t.baseQuantity === null).length,
    missingQuoteTurnover: trades.filter(t => t.quoteTurnover === null).length,
    sourceQuantityUnits: count(t => t.sourceQuantityUnit)
  };
}

export interface KlineReconciliationRow {
  readonly openTime: string;
  readonly coverage: "complete_capture" | "partial_capture";
  readonly klineBaseVolume: string;
  readonly tradeBaseVolume: string | null;
  readonly baseVolumeDifference: string | null;
  readonly klineTradeCount: number | null;
  readonly tradeCount: number;
}

/**
 * Compare trade-derived aggregates with exchange-completed klines. Equality
 * is NOT expected or forced: kline definitions, RPI/block-trade inclusion,
 * aggregation (Binance aggTrade merges fills), and capture start/stop inside
 * a window all create legitimate differences. Windows not fully inside the
 * capture are labelled partial. Missing base quantity is reported as null,
 * never as zero.
 */
export function reconcileTradesWithKlines(trades: readonly TradeObservation[], klines: readonly Candle[], timeframe: CandleTimeframe,
  capture: { startMs: number; endMs: number }): readonly KlineReconciliationRow[] {
  const tf = TIMEFRAME_MS[timeframe];
  return klines.map(k => {
    const inWindow = trades.filter(t => t.eventTimeMs >= k.openTimeMs && t.eventTimeMs < k.openTimeMs + tf);
    const complete = capture.startMs <= k.openTimeMs && capture.endMs >= k.openTimeMs + tf;
    const anyMissing = inWindow.some(t => t.baseQuantity === null);
    const sum = anyMissing ? null : inWindow.reduce((acc, t) => decAdd(acc, t.baseQuantity as string), "0");
    const diff = sum === null ? null : decSub(sum, k.baseVolume);
    return {
      openTime: new Date(k.openTimeMs).toISOString(),
      coverage: complete ? "complete_capture" : "partial_capture",
      klineBaseVolume: k.baseVolume,
      tradeBaseVolume: sum,
      baseVolumeDifference: diff,
      klineTradeCount: k.tradeCount,
      tradeCount: inWindow.length
    };
  });
}
