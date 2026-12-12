import type { CandleCollector, CollectionMode, CollectionReport, CollectableSeries } from "./collector.js";

/**
 * Rights-gated trade-data entry point. Only the 5m canonical trade source may
 * enter this path. CandleCollector re-checks provider rights, collection
 * enablement and endpoint blocks before any provider request. This wrapper
 * does not grant entitlements or start collection automatically.
 */
export class TradeCandleAcquirer {
  private readonly collector: Pick<CandleCollector, "collect">;

  public constructor(collector: Pick<CandleCollector, "collect">) {
    this.collector = collector;
  }

  // async so a refused interval surfaces as a rejected promise, never a synchronous throw.
  public async collectBaseSeries(
    series: CollectableSeries,
    range: { readonly fromMs?: number; readonly untilMs?: number; readonly mode?: CollectionMode } = {}
  ): Promise<CollectionReport> {
    if (series.key.timeframe !== "5m") {
      throw new RangeError("Trade acquisition accepts only the 5m canonical source; 1m and pre-aggregated intervals are prohibited.");
    }
    return this.collector.collect(series, range);
  }
}
