import { createHash } from "node:crypto";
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
  /** Rights re-check at collection time for this mode; NULL = permitted. Optional so pure fakes can omit it (then nothing is refused here; the DB still refuses writes). */
  collectionRefusal?(series: CollectableSeries, mode: CollectionMode, atMs: number): Promise<string | null>;
  /** Resumable backfill checkpoints keyed by series + run key (mode and requested range). */
  loadCheckpoint?(seriesId: string, runKey: string): Promise<BackfillCheckpoint | null>;
  saveCheckpoint?(checkpoint: BackfillCheckpoint): Promise<void>;
  /** Durable endpoint block (403/418/451) recorded earlier; NULL = not blocked. */
  endpointBlockReason?(origin: string): Promise<string | null>;
  recordEndpointBlock?(origin: string, httpStatus: number | null, reason: string): Promise<void>;
  recordFetch?(evidence: {
    readonly seriesId: string; readonly endpoint: string; readonly requestedStartMs: number; readonly pageLimit: number; readonly fetchedAtMs: number;
    readonly rowsReceived: number; readonly closedRows: number; readonly openRowsSkipped: number; readonly invalidRows: number;
    readonly outOfOrderRows: number; readonly duplicateRowsInPage: number; readonly inserted: number; readonly identicalDuplicates: number;
    readonly conflicts: number; readonly rejected: number; readonly pageContentHash: string; readonly invalidSamples: readonly unknown[];
  }): Promise<void>;
}

export type CollectionMode = "historical" | "forward";

export interface BackfillCheckpoint {
  readonly seriesId: string;
  readonly runKey: string;
  readonly mode: CollectionMode;
  readonly fromMs: number;
  readonly untilMs: number;
  /** Next open time to request. */
  readonly cursorMs: number;
  readonly pages: number;
  readonly status: "in_progress" | "completed" | "failed" | "blocked";
  readonly lastError: string | null;
}

/**
 * Shared request pacing across every collector in the process (one instance
 * per process): waits until the origin's request budget allows another call.
 */
export interface RatePacer {
  beforeRequest(origin: string): Promise<void>;
}

export function backfillRunKey(mode: CollectionMode, fromMs: number, untilMs: number): string {
  return mode + ":" + fromMs + ":" + untilMs;
}

/** Deterministic hash of a parsed page (closed rows, invalid rows and counts): fetch evidence. */
export function candlePageHash(page: CandlePage): string {
  const rows = page.closed.map(c => [c.openTimeMs, c.open, c.high, c.low, c.close, c.baseVolume, c.quoteVolume, c.tradeCount]);
  return createHash("sha256").update(JSON.stringify({ rows, invalid: page.invalid, open: page.openCandlesSkipped, dup: page.duplicatesInResponse, ooo: page.outOfOrderInResponse })).digest("hex");
}

/** Origin (scheme + host) of an endpoint URL, as used by the endpoint-block register. */
export function originOf(endpoint: string): string {
  try {
    return new URL(endpoint).origin;
  } catch {
    return endpoint;
  }
}

export type CollectionStatus = "completed" | "page_budget_exhausted" | "failed" | "refused_not_enabled" | "refused_rights" | "refused_endpoint_blocked"
  | "endpoint_blocked" | "nothing_to_fetch" | "no_start_point";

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
  /** Shared pacer; when absent, pacing relies on the HTTP client's bounded retries and ban cooldown only. */
  readonly pacer?: RatePacer;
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

  public async collect(series: CollectableSeries, range: { fromMs?: number; untilMs?: number; mode?: CollectionMode } = {}): Promise<CollectionReport> {
    const mode: CollectionMode = range.mode ?? "historical";
    const tf = TIMEFRAME_MS[series.key.timeframe];
    const empty = {
      seriesId: series.seriesId, pages: 0, received: 0, inserted: 0, identicalDuplicates: 0, conflicts: 0,
      rejected: 0, invalidInResponse: 0, openCandlesSkipped: 0, error: null
    };
    if (series.sourceKind !== "exchange_rest" || !series.collectionEnabled) {
      return { ...empty, status: "refused_not_enabled", fromMs: null, lastClosedOpenTimeMs: null };
    }
    // Rights are re-checked on every run: an expired, revoked or out-of-scope entitlement stops collection before any request.
    const refusal = await this.options.store.collectionRefusal?.(series, mode, this.options.clock.now()) ?? null;
    if (refusal !== null) {
      this.logger.log("warn", "candle_collection_refused_rights", { seriesId: series.seriesId, refusal });
      return { ...empty, status: "refused_rights", fromMs: null, lastClosedOpenTimeMs: null, error: refusal };
    }
    const blocked = await this.options.store.endpointBlockReason?.(originOf(this.options.source.endpointFor(series.key))) ?? null;
    if (blocked !== null) {
      this.logger.log("warn", "candle_collection_refused_endpoint_blocked", { seriesId: series.seriesId, blocked });
      return { ...empty, status: "refused_endpoint_blocked", fromMs: null, lastClosedOpenTimeMs: null, error: blocked };
    }
    const limit = this.options.pageLimit ?? 1000;
    const maxPages = this.options.maxPagesPerRun ?? 50;
    const latest = await this.options.store.latestOpenTime(series.seriesId);
    const requestedStart = range.fromMs !== undefined ? Math.floor(range.fromMs / tf) * tf : latest === null ? null : latest + tf;
    if (requestedStart === null) return { ...empty, status: "no_start_point", fromMs: null, lastClosedOpenTimeMs: null };
    const nowAtStart = this.options.clock.now();
    const untilClosed = Math.min(lastClosedOpenTime(series.key.timeframe, nowAtStart), range.untilMs === undefined ? Number.MAX_SAFE_INTEGER : range.untilMs);
    // An explicit range is a backfill run: it resumes from its own checkpoint after an interruption.
    const runKey = range.fromMs !== undefined && range.untilMs !== undefined ? backfillRunKey(mode, requestedStart, range.untilMs) : null;
    const checkpoint = runKey === null ? null : await this.options.store.loadCheckpoint?.(series.seriesId, runKey) ?? null;
    if (checkpoint !== null && checkpoint.status === "completed" && checkpoint.cursorMs > untilClosed) {
      return { ...empty, status: "nothing_to_fetch", fromMs: requestedStart, lastClosedOpenTimeMs: untilClosed };
    }
    const start = checkpoint !== null && checkpoint.cursorMs > requestedStart ? checkpoint.cursorMs : requestedStart;
    let cursor: number = start;
    const fromMs = cursor;
    if (cursor > untilClosed) return { ...empty, status: "nothing_to_fetch", fromMs, lastClosedOpenTimeMs: untilClosed };
    const saveCheckpoint = async (status: BackfillCheckpoint["status"], pages: number, lastError: string | null): Promise<void> => {
      if (runKey === null || this.options.store.saveCheckpoint === undefined) return;
      await this.options.store.saveCheckpoint({
        seriesId: series.seriesId, runKey, mode, fromMs: requestedStart, untilMs: range.untilMs as number, cursorMs: cursor,
        pages: (checkpoint?.pages ?? 0) + pages, status, lastError
      });
    };

    const totals = { ...empty };
    const endpoint = this.options.source.endpointFor(series.key);
    try {
      while (cursor <= untilClosed) {
        if (totals.pages >= maxPages) {
          await saveCheckpoint("in_progress", totals.pages, null);
          await this.options.store.recordCollectionOutcome(series.seriesId, { ok: true });
          return { ...totals, status: "page_budget_exhausted", fromMs, lastClosedOpenTimeMs: untilClosed };
        }
        await this.options.pacer?.beforeRequest(originOf(endpoint));
        const page = await this.options.source.fetchPage(series.key, cursor, limit);
        const fetchedAt = this.options.clock.now();
        totals.pages += 1;
        totals.received += page.closed.length;
        totals.invalidInResponse += page.invalid.length;
        totals.openCandlesSkipped += page.openCandlesSkipped;
        const wanted = page.closed.filter(candle => candle.openTimeMs >= cursor && candle.openTimeMs <= untilClosed);
        const pageResult = { inserted: 0, identicalDuplicates: 0, conflicts: 0, rejected: 0 };
        if (wanted.length > 0) {
          const result = await this.options.store.insertCandles(series, wanted, endpoint, fetchedAt);
          pageResult.inserted = result.inserted;
          pageResult.identicalDuplicates = result.identicalDuplicates;
          pageResult.conflicts = result.conflicts;
          pageResult.rejected = result.rejected.length;
          totals.inserted += result.inserted;
          totals.identicalDuplicates += result.identicalDuplicates;
          totals.conflicts += result.conflicts;
          totals.rejected += result.rejected.length;
        }
        if (page.invalid.length > 0) {
          this.logger.log("warn", "candle_page_invalid_rows", { seriesId: series.seriesId, invalid: page.invalid.slice(0, 10) });
        }
        await this.options.store.recordFetch?.({
          seriesId: series.seriesId, endpoint, requestedStartMs: cursor, pageLimit: limit, fetchedAtMs: fetchedAt,
          rowsReceived: page.closed.length + page.invalid.length + page.openCandlesSkipped + page.duplicatesInResponse,
          closedRows: page.closed.length, openRowsSkipped: page.openCandlesSkipped, invalidRows: page.invalid.length,
          outOfOrderRows: page.outOfOrderInResponse, duplicateRowsInPage: page.duplicatesInResponse,
          inserted: pageResult.inserted, identicalDuplicates: pageResult.identicalDuplicates, conflicts: pageResult.conflicts,
          rejected: pageResult.rejected, pageContentHash: candlePageHash(page), invalidSamples: page.invalid.slice(0, 20)
        });
        const next: number = wanted.length > 0 ? (wanted.at(-1) as Candle).openTimeMs + tf : cursor + limit * tf;
        if (next <= cursor) throw new Error("Collector made no progress at " + cursor);
        cursor = next;
        await saveCheckpoint("in_progress", totals.pages, null);
      }
      await saveCheckpoint("completed", totals.pages, null);
      await this.options.store.recordCollectionOutcome(series.seriesId, { ok: true });
      this.logger.log("info", "candle_collection_completed", { seriesId: series.seriesId, pages: totals.pages, inserted: totals.inserted, conflicts: totals.conflicts });
      return { ...totals, status: "completed", fromMs, lastClosedOpenTimeMs: untilClosed };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.options.store.recordCollectionOutcome(series.seriesId, { ok: false, error: message }).catch(() => undefined);
      // A ban or regional block (403/418/451) is recorded durably: the endpoint is not called again until an operator clears it.
      const blockedError = error as { kind?: unknown; status?: unknown };
      if (blockedError.kind === "access_blocked") {
        const status = typeof blockedError.status === "number" ? blockedError.status : null;
        await this.options.store.recordEndpointBlock?.(originOf(endpoint), status, message).catch(() => undefined);
        await saveCheckpoint("blocked", totals.pages, message).catch(() => undefined);
        this.logger.log("error", "candle_endpoint_blocked", { seriesId: series.seriesId, status, endpoint });
        return { ...totals, status: "endpoint_blocked", fromMs, lastClosedOpenTimeMs: untilClosed, error: message };
      }
      await saveCheckpoint("failed", totals.pages, message).catch(() => undefined);
      this.logger.log("error", "candle_collection_failed", { seriesId: series.seriesId, error: message, pages: totals.pages });
      return { ...totals, status: "failed", fromMs, lastClosedOpenTimeMs: untilClosed, error: message };
    }
  }
}
