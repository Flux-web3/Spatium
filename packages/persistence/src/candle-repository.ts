import type { CollectionMode } from "./qualification-repository.js";
import { QualificationRepository, RightsRepository, type FetchEvidence } from "./qualification-repository.js";
import {
  TIMEFRAME_MS,
  dec,
  decCmp,
  validateCandle,
  type Candle,
  type CandleSeriesKey,
  type CandleTimeframe,
  type ProductType,
  type Venue
} from "@vie-mavi/domain";
import type pg from "pg";
import type { Database, Queryable } from "./database.js";
import { candleReadRelation } from "./candle-source.js";

export type CandleSourceKind = "exchange_rest" | "fixture" | "local_import";

export type SeriesPurpose = "private_historical_research" | "private_forward_research";

/**
 * Persisted candle_series currently supports these explicit intervals.
 * 10m/45m have no native exchange kline endpoint; 30m is native at both
 * providers but is not allowed by the current production DB constraint.
 * New trade decisions use canonical 5m data. Slower strategy bars are built
 * from 5m in memory; 1m persistence remains archive/legacy only. Native
 * higher-interval bars are independent quality-control comparators only.
 */
const PERSISTED_CANDLE_TIMEFRAMES = new Set<CandleTimeframe>(["1m", "5m", "15m", "1h", "4h", "1d"]);

function assertPersistableCandleTimeframe(timeframe: CandleTimeframe): void {
  if (!PERSISTED_CANDLE_TIMEFRAMES.has(timeframe)) {
    throw new RangeError("Cannot persist " + timeframe + " candles: the current production schema does not allow this interval; use in-memory 5m-derived trade bars until schema and data-rights approval.");
  }
}

export interface CandleSeriesRecord {
  readonly seriesId: string;
  readonly key: CandleSeriesKey;
  readonly sourceKind: CandleSourceKind;
  readonly provider: string;
  readonly sourceEndpoint: string | null;
  readonly entitlementId: string | null;
  readonly purpose: SeriesPurpose;
  readonly collectionEnabled: boolean;
  readonly forwardEvaluationEnabled: boolean;
  readonly lastSuccessAtMs: number | null;
  readonly lastError: string | null;
  readonly lastErrorAtMs: number | null;
}

interface SeriesRow {
  series_id: string;
  purpose: SeriesPurpose;
  venue: Venue;
  product_type: ProductType;
  symbol: string;
  timeframe: CandleTimeframe;
  source_kind: CandleSourceKind;
  provider: string;
  source_endpoint: string | null;
  entitlement_id: string | null;
  collection_enabled: boolean;
  forward_evaluation_enabled: boolean;
  last_success_at: Date | null;
  last_error: string | null;
  last_error_at: Date | null;
}

function toSeries(row: SeriesRow): CandleSeriesRecord {
  return {
    seriesId: row.series_id,
    key: { venue: row.venue, productType: row.product_type, symbol: row.symbol, timeframe: row.timeframe },
    sourceKind: row.source_kind,
    provider: row.provider,
    sourceEndpoint: row.source_endpoint,
    entitlementId: row.entitlement_id,
    purpose: row.purpose,
    collectionEnabled: row.collection_enabled,
    forwardEvaluationEnabled: row.forward_evaluation_enabled,
    lastSuccessAtMs: row.last_success_at?.getTime() ?? null,
    lastError: row.last_error,
    lastErrorAtMs: row.last_error_at?.getTime() ?? null
  };
}

export interface BackfillCheckpointRecord {
  readonly seriesId: string;
  readonly runKey: string;
  readonly mode: CollectionMode;
  readonly fromMs: number;
  readonly untilMs: number;
  readonly cursorMs: number;
  readonly pages: number;
  readonly status: "in_progress" | "completed" | "failed" | "blocked";
  readonly lastError: string | null;
}

export interface InsertCandlesResult {
  readonly inserted: number;
  readonly identicalDuplicates: number;
  readonly conflicts: number;
  readonly rejected: readonly { readonly openTimeMs: number; readonly reason: string }[];
}

export interface SeriesStatus {
  readonly candleCount: number;
  readonly firstOpenTimeMs: number | null;
  readonly lastOpenTimeMs: number | null;
  readonly missingCandles: number;
  readonly gaps: readonly { readonly afterOpenTimeMs: number; readonly nextOpenTimeMs: number; readonly missing: number }[];
  readonly conflicts: number;
}

/**
 * Candle store. Only validated, final candles are inserted; an identical
 * re-insert is a no-op; a differing re-insert of an existing candle is kept
 * as a conflict record and never overwrites the stored value.
 */
export class CandleRepository {
  private readonly db: Database;

  public constructor(db: Database) {
    this.db = db;
  }

  public async ensureSeries(key: CandleSeriesKey, sourceKind: CandleSourceKind, provider: string, sourceEndpoint: string | null,
    purpose: SeriesPurpose = "private_historical_research"): Promise<CandleSeriesRecord> {
    assertPersistableCandleTimeframe(key.timeframe);
    await this.db.query(
      `INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, purpose)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (venue, product_type, symbol, timeframe, source_kind, purpose) DO NOTHING`,
      [key.venue, key.productType, key.symbol, key.timeframe, sourceKind, provider, sourceEndpoint, purpose]
    );
    const result = await this.db.query<SeriesRow>(
      `SELECT * FROM vie.candle_series WHERE venue = $1 AND product_type = $2 AND symbol = $3 AND timeframe = $4 AND source_kind = $5 AND purpose = $6`,
      [key.venue, key.productType, key.symbol, key.timeframe, sourceKind, purpose]
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("Series row missing after upsert.");
    if (row.provider !== provider) throw new Error("Series provider mismatch: " + row.provider + " vs " + provider);
    return toSeries(row);
  }

  public async getSeries(seriesId: string, client: Queryable = this.db): Promise<CandleSeriesRecord> {
    const result = await client.query<SeriesRow>("SELECT * FROM vie.candle_series WHERE series_id = $1", [seriesId]);
    const row = result.rows[0];
    if (row === undefined) throw new Error("Unknown candle series " + seriesId);
    return toSeries(row);
  }

  public async listSeries(): Promise<readonly CandleSeriesRecord[]> {
    const result = await this.db.query<SeriesRow>("SELECT * FROM vie.candle_series ORDER BY venue, product_type, symbol, timeframe, source_kind");
    return result.rows.map(toSeries);
  }

  /** Enable live collection; the database trigger re-checks the klines entitlement. */
  /** Attach an archive-download entitlement to a local_import series (the database checks it matches). */
  public async setImportEntitlement(seriesId: string, entitlementId: string): Promise<CandleSeriesRecord> {
    await this.db.query("UPDATE vie.candle_series SET entitlement_id = $2 WHERE series_id = $1 AND source_kind = 'local_import'", [seriesId, entitlementId]);
    return this.getSeries(seriesId);
  }

  /** Rights re-check at collection time (NULL = permitted). Expiry, revocation or a lapsed review stops collection. */
  public async collectionRefusal(series: { readonly seriesId: string }, mode: CollectionMode, atMs: number): Promise<string | null> {
    return new RightsRepository(this.db).seriesCollectionRefusal(series.seriesId, mode, atMs);
  }

  public async loadCheckpoint(seriesId: string, runKey: string): Promise<BackfillCheckpointRecord | null> {
    const row = (await this.db.query<{ mode: CollectionMode; from_time: Date; until_time: Date; cursor_time: Date; pages: number; status: BackfillCheckpointRecord["status"]; last_error: string | null }>(
      "SELECT mode, from_time, until_time, cursor_time, pages, status, last_error FROM vie.candle_backfill_checkpoints WHERE series_id = $1 AND run_key = $2",
      [seriesId, runKey]
    )).rows[0];
    if (row === undefined) return null;
    return { seriesId, runKey, mode: row.mode, fromMs: row.from_time.getTime(), untilMs: row.until_time.getTime(), cursorMs: row.cursor_time.getTime(), pages: row.pages, status: row.status, lastError: row.last_error };
  }

  public async saveCheckpoint(c: BackfillCheckpointRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO vie.candle_backfill_checkpoints (series_id, run_key, mode, from_time, until_time, cursor_time, pages, status, last_error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (series_id, run_key) DO UPDATE SET cursor_time = EXCLUDED.cursor_time, pages = EXCLUDED.pages, status = EXCLUDED.status,
         last_error = EXCLUDED.last_error, updated_at = now()`,
      [c.seriesId, c.runKey, c.mode, new Date(c.fromMs), new Date(c.untilMs), new Date(c.cursorMs), c.pages, c.status, c.lastError === null ? null : c.lastError.slice(0, 2000)]
    );
  }

  public async endpointBlockReason(origin: string): Promise<string | null> {
    return new QualificationRepository(this.db).endpointBlockReason(origin);
  }

  public async recordEndpointBlock(origin: string, httpStatus: number | null, reason: string): Promise<void> {
    await new QualificationRepository(this.db).recordEndpointEvent({ origin, event: "blocked", httpStatus, reason, locationLabel: null, recordedBy: "candle_collector" });
  }

  public async recordFetch(evidence: FetchEvidence): Promise<void> {
    await new QualificationRepository(this.db).recordFetch(evidence);
  }

  public async setCollection(seriesId: string, enabled: boolean, entitlementId: string | null, forwardEvaluation = false): Promise<CandleSeriesRecord> {
    await this.db.query(
      `UPDATE vie.candle_series SET collection_enabled = $2, entitlement_id = COALESCE($3, entitlement_id),
         forward_evaluation_enabled = $4 WHERE series_id = $1`,
      [seriesId, enabled, entitlementId, enabled && forwardEvaluation]
    );
    return this.getSeries(seriesId);
  }

  public async recordCollectionOutcome(seriesId: string, outcome: { ok: true } | { ok: false; error: string }): Promise<void> {
    if (outcome.ok) {
      await this.db.query("UPDATE vie.candle_series SET last_success_at = now() WHERE series_id = $1", [seriesId]);
    } else {
      await this.db.query("UPDATE vie.candle_series SET last_error = $2, last_error_at = now() WHERE series_id = $1", [seriesId, outcome.error.slice(0, 2000)]);
    }
  }

  /** Validate and insert candles for one series in one transaction. */
  public async insertCandles(series: CandleSeriesRecord, candles: readonly Candle[], sourceEndpoint: string, fetchedAtMs: number): Promise<InsertCandlesResult> {
    assertPersistableCandleTimeframe(series.key.timeframe);
    const rejected: { openTimeMs: number; reason: string }[] = [];
    const valid: Candle[] = [];
    for (const candle of candles) {
      const key = candle.series;
      if (key.venue !== series.key.venue || key.productType !== series.key.productType || key.symbol !== series.key.symbol || key.timeframe !== series.key.timeframe) {
        rejected.push({ openTimeMs: candle.openTimeMs, reason: "series_mismatch" });
        continue;
      }
      if (candle.closeTimeMs > fetchedAtMs) {
        rejected.push({ openTimeMs: candle.openTimeMs, reason: "not_closed_at_fetch" });
        continue;
      }
      try {
        valid.push(validateCandle(candle));
      } catch (error) {
        rejected.push({ openTimeMs: candle.openTimeMs, reason: "invalid:" + (error instanceof Error ? error.message : String(error)) });
      }
    }
    let inserted = 0;
    let identical = 0;
    let conflicts = 0;
    await this.db.withTransaction(async client => {
      for (const candle of valid) {
        const result = await client.query(
          `INSERT INTO vie.market_candles (series_id, open_time, close_time, open_price, high_price, low_price, close_price,
             base_volume, quote_volume, trade_count, source_endpoint, fetched_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (series_id, open_time) DO NOTHING`,
          [series.seriesId, new Date(candle.openTimeMs), new Date(candle.closeTimeMs), candle.open, candle.high, candle.low,
            candle.close, candle.baseVolume, candle.quoteVolume, candle.tradeCount, sourceEndpoint, new Date(fetchedAtMs)]
        );
        if ((result.rowCount ?? 0) === 1) {
          inserted += 1;
          continue;
        }
        const existing = await client.query<{ same: boolean; stored: Record<string, unknown> }>(
          `SELECT (open_price = $3::numeric AND high_price = $4::numeric AND low_price = $5::numeric AND close_price = $6::numeric
                   AND base_volume = $7::numeric AND quote_volume IS NOT DISTINCT FROM $8::numeric
                   AND trade_count IS NOT DISTINCT FROM $9::bigint) AS same,
                  jsonb_build_object('open', open_price::text, 'high', high_price::text, 'low', low_price::text, 'close', close_price::text,
                    'base_volume', base_volume::text, 'quote_volume', quote_volume::text, 'trade_count', trade_count) AS stored
           FROM vie.market_candles WHERE series_id = $1 AND open_time = $2`,
          [series.seriesId, new Date(candle.openTimeMs), candle.open, candle.high, candle.low, candle.close, candle.baseVolume, candle.quoteVolume, candle.tradeCount]
        );
        const row = existing.rows[0];
        if (row?.same === true) {
          identical += 1;
          continue;
        }
        conflicts += 1;
        await client.query(
          `INSERT INTO vie.candle_conflicts (series_id, open_time, stored, incoming, source_endpoint)
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5) ON CONFLICT DO NOTHING`,
          [series.seriesId, new Date(candle.openTimeMs), JSON.stringify(row?.stored ?? {}),
            JSON.stringify({ open: candle.open, high: candle.high, low: candle.low, close: candle.close, base_volume: candle.baseVolume, quote_volume: candle.quoteVolume, trade_count: candle.tradeCount }),
            sourceEndpoint]
        );
      }
    });
    return { inserted, identicalDuplicates: identical, conflicts, rejected };
  }

  public async loadCandles(series: CandleSeriesRecord, fromMs?: number, toMs?: number, client: Queryable = this.db): Promise<readonly Candle[]> {
    const rel = await candleReadRelation(this.db);
    const result = await client.query<{
      open_time: Date; close_time: Date; open_price: string; high_price: string; low_price: string; close_price: string;
      base_volume: string; quote_volume: string | null; trade_count: string | null; source_endpoint: string;
    }>(
      `SELECT open_time, close_time, open_price::text, high_price::text, low_price::text, close_price::text,
              base_volume::text, quote_volume::text, trade_count::text, source_endpoint
       FROM ${rel} WHERE series_id = $1 AND ($2::timestamptz IS NULL OR open_time >= $2) AND ($3::timestamptz IS NULL OR open_time < $3)
       ORDER BY open_time`,
      [series.seriesId, fromMs === undefined ? null : new Date(fromMs), toMs === undefined ? null : new Date(toMs)]
    );
    return result.rows.map(row => ({
      series: series.key,
      openTimeMs: row.open_time.getTime(),
      closeTimeMs: row.close_time.getTime(),
      open: dec(row.open_price),
      high: dec(row.high_price),
      low: dec(row.low_price),
      close: dec(row.close_price),
      baseVolume: dec(row.base_volume),
      quoteVolume: row.quote_volume === null ? null : dec(row.quote_volume),
      tradeCount: row.trade_count === null ? null : Number(row.trade_count),
      isFinal: true as const,
      source: series.sourceKind + ":" + row.source_endpoint
    }));
  }

  /**
   * Series whose 5m candles are the live scanner's bars (vie.scan_markets.series_5m_id). Since
   * migration 046 they are read from vie.scan_bars, so REST collection into vie.market_candles
   * would store the same bars twice; callers skip collection for these ids.
   */
  public async scannerDerivedSeriesIds(): Promise<ReadonlySet<string>> {
    const rel = await candleReadRelation(this.db);
    if (rel === "vie.market_candles") return new Set();
    const result = await this.db.query<{ series_id: string }>("SELECT series_5m_id::text AS series_id FROM vie.scan_markets WHERE series_5m_id IS NOT NULL");
    return new Set(result.rows.map(r => r.series_id));
  }

  public async latestOpenTime(seriesId: string): Promise<number | null> {
    const rel = await candleReadRelation(this.db);
    const result = await this.db.query<{ latest: Date | null }>(`SELECT max(open_time) AS latest FROM ${rel} WHERE series_id = $1`, [seriesId]);
    return result.rows[0]?.latest?.getTime() ?? null;
  }

  /** Counts, coverage and missing-candle gaps of one series. */
  public async seriesStatus(series: CandleSeriesRecord): Promise<SeriesStatus> {
    const tf = TIMEFRAME_MS[series.key.timeframe];
    const rel = await candleReadRelation(this.db);
    const summary = await this.db.query<{ n: string; first: Date | null; last: Date | null }>(
      `SELECT count(*)::text AS n, min(open_time) AS first, max(open_time) AS last FROM ${rel} WHERE series_id = $1`,
      [series.seriesId]
    );
    const gaps = await this.db.query<{ open_time: Date; next_open: Date }>(
      `SELECT open_time, next_open FROM (
         SELECT open_time, lead(open_time) OVER (ORDER BY open_time) AS next_open FROM ${rel} WHERE series_id = $1
       ) t WHERE next_open IS NOT NULL AND next_open - open_time > vie.timeframe_interval($2) ORDER BY open_time LIMIT 1000`,
      [series.seriesId, series.key.timeframe]
    );
    const conflicts = await this.db.query<{ n: string }>("SELECT count(*)::text AS n FROM vie.candle_conflicts WHERE series_id = $1", [series.seriesId]);
    const gapList = gaps.rows.map(row => ({
      afterOpenTimeMs: row.open_time.getTime(),
      nextOpenTimeMs: row.next_open.getTime(),
      missing: (row.next_open.getTime() - row.open_time.getTime()) / tf - 1
    }));
    const row = summary.rows[0];
    return {
      candleCount: Number(row?.n ?? "0"),
      firstOpenTimeMs: row?.first?.getTime() ?? null,
      lastOpenTimeMs: row?.last?.getTime() ?? null,
      missingCandles: gapList.reduce((sum, gap) => sum + gap.missing, 0),
      gaps: gapList,
      conflicts: Number(conflicts.rows[0]?.n ?? "0")
    };
  }
}

/** Exact equality of two candles' OHLCV values. */
export function sameCandleValues(a: Candle, b: Candle): boolean {
  return decCmp(a.open, b.open) === 0 && decCmp(a.high, b.high) === 0 && decCmp(a.low, b.low) === 0 &&
    decCmp(a.close, b.close) === 0 && decCmp(a.baseVolume, b.baseVolume) === 0 &&
    (a.quoteVolume === null ? b.quoteVolume === null : b.quoteVolume !== null && decCmp(a.quoteVolume, b.quoteVolume) === 0) &&
    a.tradeCount === b.tradeCount;
}

export type { pg };
