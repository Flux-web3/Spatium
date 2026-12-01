import { TIMEFRAME_MS, type Candle, type CandleSeriesKey, type CandleTimeframe } from "@vie-mavi/domain";
import type { CandlePage } from "@vie-mavi/exchange-adapters";
import type { Clock } from "../util/clock.js";
import { silentLogger, type Logger } from "../util/logger.js";

export interface CandlePageSource {
  fetchPage(series: CandleSeriesKey, startMs: number, limit: number): Promise<CandlePage>;
  endpointFor(series: CandleSeriesKey): string;
}

export interface CollectableSeries {
  readonly seriesId: string;
  readonly key: CandleSeriesKey;
  readonly sourceKind: "exchange_rest" | "fixture" | "local_import";
  readonly collectionEnabled: boolean;
}

export interface CandleStoreInsertResult {
  readonly inserted: number;
  readonly identicalDuplicates: number;
  readonly conflicts: number;
  readonly rejected: readonly { readonly openTimeMs: number; readonly reason: string }[];
}

export interface CandleStore {
  latestOpenTime(seriesId: string): Promise<number | null>;
  insertCandles(series: CollectableSeries, candles: readonly Candle[], sourceEndpoint: string, fetchedAtMs: number): Promise<CandleStoreInsertResult>;
  recordCollectionOutcome(seriesId: string, outcome: { ok: true } | { ok: false; error: string }): Promise<void>;
}

export type CollectionStatus = "completed" | "page_budget_exhausted" | "failed" | "refused_not_enabled" | "nothing_to_fetch" | "no_start_point";

export interface CollectionReport {
  readonly seriesId: string;
  readonly status: CollectionStatus;
  readonly pages: number;
  readonly received: number;
  readonly inserted: number;
  readonly identicalDuplicates: number;
  readonly conflicts: number;
  readonly rejected: number;
  readonly invalidInResponse: number;
  readonly openCandlesSkipped: number;
  readonly fromMs: number | null;
  readonly lastClosedOpenTimeMs: number | null;
  readonly error: string | null;
}

/** Open time of the most recent candle that is fully closed at nowMs. */
export function lastClosedOpenTime(timeframe: CandleTimeframe, nowMs: number): number {
  const tf = TIMEFRAME_MS[timeframe];
  return Math.floor(nowMs / tf) * tf - tf;
}

export type FreshnessState = "fresh" | "stale" | "no_data";

/** A series is fresh when its latest stored candle is the latest closed candle (within grace). */
export function assessCandleFreshness(latestOpenTimeMs: number | null, timeframe: CandleTimeframe, nowMs: number, graceMs: number): { state: FreshnessState; lagCandles: number | null } {
  if (latestOpenTimeMs === null) return { state: "no_data", lagCandles: null };
  const tf = TIMEFRAME_MS[timeframe];
  const expected = lastClosedOpenTime(timeframe, nowMs - graceMs);
  const lag = Math.max(0, Math.round((expected - latestOpenTimeMs) / tf));
  return { state: latestOpenTimeMs >= expected ? "fresh" : "stale", lagCandles: lag };
}

export interface CandleCollectorOptions {
  readonly source: CandlePageSource;
  readonly store: CandleStore;
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly pageLimit?: number;
  readonly maxPagesPerRun?: number;
}

/**
 * REST candle collector (historical backfill and incremental). Refuses to
 * contact a provider unless the series is an exchange series with collection
 * enabled (which the database only allows with an approved klines
 * entitlement). Only closed candles are persisted; pages advance by the
 * latest stored open time; the run is bounded by a page budget.
 */
export class CandleCollector {
  private readonly options: CandleCollectorOptions;
  private readonly logger: Logger;

  public constructor(options: CandleCollectorOptions) {
    this.options = options;
    this.logger = (options.logger ?? silentLogger).child({ component: "candle_collector" });
  }

  public async collect(series: CollectableSeries, range: { fromMs?: number; untilMs?: number } = {}): Promise<CollectionReport> {
    const tf = TIMEFRAME_MS[series.key.timeframe];
    const empty = {
      seriesId: series.seriesId, pages: 0, received: 0, inserted: 0, identicalDuplicates: 0, conflicts: 0,
      rejected: 0, invalidInResponse: 0, openCandlesSkipped: 0, error: null
    };
    if (series.sourceKind !== "exchange_rest" || !series.collectionEnabled) {
      return { ...empty, status: "refused_not_enabled", fromMs: null, lastClosedOpenTimeMs: null };
    }
    const limit = this.options.pageLimit ?? 1000;
    const maxPages = this.options.maxPagesPerRun ?? 50;
    const latest = await this.options.store.latestOpenTime(series.seriesId);
    const start = range.fromMs !== undefined ? Math.floor(range.fromMs / tf) * tf : latest === null ? null : latest + tf;
    if (start === null) return { ...empty, status: "no_start_point", fromMs: null, lastClosedOpenTimeMs: null };
    let cursor: number = start;
    const fromMs = cursor;
    const nowAtStart = this.options.clock.now();
    const untilClosed = Math.min(lastClosedOpenTime(series.key.timeframe, nowAtStart), range.untilMs === undefined ? Number.MAX_SAFE_INTEGER : range.untilMs);
    if (cursor > untilClosed) return { ...empty, status: "nothing_to_fetch", fromMs, lastClosedOpenTimeMs: untilClosed };

    const totals = { ...empty };
    const endpoint = this.options.source.endpointFor(series.key);
    try {
      while (cursor <= untilClosed) {
        if (totals.pages >= maxPages) {
          await this.options.store.recordCollectionOutcome(series.seriesId, { ok: true });
          return { ...totals, status: "page_budget_exhausted", fromMs, lastClosedOpenTimeMs: untilClosed };
        }
        const page = await this.options.source.fetchPage(series.key, cursor, limit);
        const fetchedAt = this.options.clock.now();
        totals.pages += 1;
        totals.received += page.closed.length;
        totals.invalidInResponse += page.invalid.length;
        totals.openCandlesSkipped += page.openCandlesSkipped;
        const wanted = page.closed.filter(candle => candle.openTimeMs >= cursor && candle.openTimeMs <= untilClosed);
        if (wanted.length > 0) {
          const result = await this.options.store.insertCandles(series, wanted, endpoint, fetchedAt);
          totals.inserted += result.inserted;
          totals.identicalDuplicates += result.identicalDuplicates;
          totals.conflicts += result.conflicts;
          totals.rejected += result.rejected.length;
        }
        if (page.invalid.length > 0) {
          this.logger.log("warn", "candle_page_invalid_rows", { seriesId: series.seriesId, invalid: page.invalid.slice(0, 10) });
        }
        const next: number = wanted.length > 0 ? (wanted.at(-1) as Candle).openTimeMs + tf : cursor + limit * tf;
        if (next <= cursor) throw new Error("Collector made no progress at " + cursor);
        cursor = next;
      }
      await this.options.store.recordCollectionOutcome(series.seriesId, { ok: true });
      this.logger.log("info", "candle_collection_completed", { seriesId: series.seriesId, pages: totals.pages, inserted: totals.inserted, conflicts: totals.conflicts });
      return { ...totals, status: "completed", fromMs, lastClosedOpenTimeMs: untilClosed };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.options.store.recordCollectionOutcome(series.seriesId, { ok: false, error: message }).catch(() => undefined);
      this.logger.log("error", "candle_collection_failed", { seriesId: series.seriesId, error: message, pages: totals.pages });
      return { ...totals, status: "failed", fromMs, lastClosedOpenTimeMs: untilClosed, error: message };
    }
  }
}
