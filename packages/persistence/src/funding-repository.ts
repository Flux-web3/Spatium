import { dec, decCmp, type Venue } from "@vie-mavi/domain";
import type { Database } from "./database.js";

export interface FundingSeriesRecord {
  readonly seriesId: string;
  readonly venue: Venue;
  readonly productType: "linear_perpetual";
  readonly symbol: string;
  readonly provider: string;
  readonly sourceEndpoint: string;
  readonly entitlementId: string | null;
  readonly purpose: "private_historical_research";
}
export interface FundingRateInput {
  readonly fundingTimeMs: number;
  readonly rate: string;
  /** Exchange settlement mark price, when supplied by the source (e.g. Binance USDⓈ-M). */
  readonly markPrice?: string | null;
}
export interface FundingInsertResult {
  readonly inserted: number;
  readonly identicalDuplicates: number;
  readonly conflicts: number;
}
export interface FundingHistoryWindow {
  readonly rates: readonly FundingRateInput[];
  readonly pageSha256s: readonly string[];
  readonly sourceRefs: readonly string[];
  readonly conflicts: number;
}
export interface BybitFundingIntervalMetadata {
  readonly snapshotId: string;
  readonly fetchedAtMs: number;
  readonly sourceEndpoint: string;
  readonly fundingIntervalMinutes: number;
  readonly launchTimeMs: number;
  readonly entitlementId: string;
  readonly payloadSha256: string;
}
export interface FundingSeriesStatus {
  readonly rows: number;
  readonly firstFundingTimeMs: number | null;
  readonly lastFundingTimeMs: number | null;
  readonly cadenceUniform: boolean | null;
  readonly observedIntervals: number;
  readonly intervalMilliseconds: readonly number[];
  readonly intervalCounts: readonly { readonly milliseconds: number; readonly occurrences: number }[];
  readonly conflicts: number;
}

interface SeriesRow {
  series_id: string;
  venue: Venue;
  product_type: "linear_perpetual";
  symbol: string;
  provider: string;
  source_endpoint: string;
  entitlement_id: string | null;
  purpose: "private_historical_research";
}
function toSeries(row: SeriesRow): FundingSeriesRecord {
  return { seriesId: row.series_id, venue: row.venue, productType: row.product_type, symbol: row.symbol,
    provider: row.provider, sourceEndpoint: row.source_endpoint, entitlementId: row.entitlement_id, purpose: row.purpose };
}
function decimal(value: string): string {
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value)) throw new TypeError("Funding rate must be a plain signed decimal.");
  const [whole = "0", fraction = ""] = value.replace(/^-/, "").split(".");
  if (whole.length > 20 || fraction.length > 30) throw new RangeError("Funding rate exceeds NUMERIC(50,30) precision.");
  return dec(value);
}

function positiveMarkPrice(value: string): string {
  if (!/^(?:0|[1-9]\\d*)(?:\\.\\d+)?$/u.test(value)) {
    throw new TypeError("Funding mark price must be a plain non-negative decimal.");
  }
  const [whole = "0", fraction = ""] = value.split(".");
  if (whole.length > 20 || fraction.length > 30) {
    throw new RangeError("Funding mark price exceeds NUMERIC(50,30) precision.");
  }
  const normalized = dec(value);
  if (decCmp(normalized, "0") <= 0) throw new RangeError("Funding mark price must be positive.");
  return normalized;
}

export class FundingRepository {
  public constructor(private readonly db: Database) {}

  public async ensureSeries(input: {
    venue: Venue; symbol: string; provider: "binance" | "bybit"; sourceEndpoint: string;
  }): Promise<FundingSeriesRecord> {
    if (input.provider !== input.venue) throw new Error("Funding provider must match the series venue.");
    if (!/^[A-Z0-9]{2,30}$/u.test(input.symbol)) throw new Error("Invalid funding symbol.");
    const row = (await this.db.query<SeriesRow>(
      `INSERT INTO vie.funding_series (venue, product_type, symbol, provider, source_endpoint)
       VALUES ($1, 'linear_perpetual', $2, $3, $4)
       ON CONFLICT (venue, product_type, symbol, provider) DO UPDATE SET source_endpoint = EXCLUDED.source_endpoint
       RETURNING *`,
      [input.venue, input.symbol, input.provider, input.sourceEndpoint]
    )).rows[0];
    if (row === undefined) throw new Error("Funding series upsert did not return a row.");
    return toSeries(row);
  }

  public async findSeries(venue: Venue, symbol: string): Promise<FundingSeriesRecord | null> {
    const row = (await this.db.query<SeriesRow>(
      "SELECT * FROM vie.funding_series WHERE venue = $1 AND product_type = 'linear_perpetual' AND symbol = $2 AND provider = $1",
      [venue, symbol]
    )).rows[0];
    return row === undefined ? null : toSeries(row);
  }

  /** Persist a Bybit metadata snapshot against the exact current Y11 entitlement used for the request. */
  public async persistBybitMetadataSnapshot(input: {
    symbol: string;
    fundingIntervalMinutes: number;
    launchTimeMs: number;
    sourceEndpoint: string;
    payloadSha256: string;
    entitlementId: string;
    fetchedAtMs: number;
  }): Promise<BybitFundingIntervalMetadata> {
    if (!/^[A-Z0-9]{2,30}$/u.test(input.symbol)) throw new RangeError("Invalid Bybit linear symbol.");
    if (!Number.isSafeInteger(input.fundingIntervalMinutes) || input.fundingIntervalMinutes < 1 || input.fundingIntervalMinutes > 1440) {
      throw new RangeError("Funding interval must be 1..1440 minutes.");
    }
    if (!Number.isSafeInteger(input.launchTimeMs) || input.launchTimeMs < 0) throw new RangeError("Invalid Bybit instrument launch timestamp.");
    if (!/^https:\/\/api\.bybit\.com\/v5\/market\/instruments-info\?category=linear&symbol=[A-Z0-9]{2,30}$/u.test(input.sourceEndpoint) ||
        !input.sourceEndpoint.endsWith("symbol=" + input.symbol)) throw new Error("Funding metadata endpoint must be the exact public Bybit linear instruments-info URL for this symbol.");
    if (!/^[0-9a-f]{64}$/u.test(input.payloadSha256)) throw new TypeError("Metadata payload SHA-256 must be lowercase hex.");
    if (!Number.isSafeInteger(input.fetchedAtMs) || input.fetchedAtMs < 0 || input.fetchedAtMs > Date.now()) {
      throw new RangeError("Metadata fetchedAtMs must be a non-future safe timestamp.");
    }
    const entitlement = (await this.db.query<{ provider: string }>(
      "SELECT provider FROM vie.provider_entitlements WHERE entitlement_id = $1", [input.entitlementId]
    )).rows[0];
    if (entitlement?.provider !== "bybit") throw new Error("Metadata snapshot requires a Bybit entitlement.");

    const row = (await this.db.query<{ snapshot_id: string; fetched_at: Date; source_endpoint: string;
      funding_interval_minutes: number; launch_time_ms: string; entitlement_id: string; payload_sha256: string; }>(
      `INSERT INTO vie.funding_instrument_metadata_snapshots
        (venue, product_type, symbol, funding_interval_minutes, launch_time_ms, source_endpoint,
         payload_sha256, entitlement_id, fetched_at)
       VALUES ('bybit','linear_perpetual',$1,$2,$3,$4,$5,$6,$7)
       RETURNING snapshot_id, fetched_at, source_endpoint, funding_interval_minutes, launch_time_ms::text, entitlement_id, payload_sha256`,
      [input.symbol, input.fundingIntervalMinutes, String(input.launchTimeMs), input.sourceEndpoint,
       input.payloadSha256, input.entitlementId, new Date(input.fetchedAtMs)]
    )).rows[0];
    if (row === undefined) throw new Error("Funding metadata snapshot insert did not return a row.");
    return {
      snapshotId: row.snapshot_id, fetchedAtMs: row.fetched_at.getTime(), sourceEndpoint: row.source_endpoint,
      fundingIntervalMinutes: row.funding_interval_minutes, launchTimeMs: Number(row.launch_time_ms),
      entitlementId: row.entitlement_id, payloadSha256: row.payload_sha256
    };
  }

  /** Latest append-only funding-specific Bybit metadata snapshot for the linear symbol. */
  public async latestBybitIntervalMetadata(symbol: string): Promise<BybitFundingIntervalMetadata | null> {
    const row = (await this.db.query<{
      snapshot_id: string; fetched_at: Date; source_endpoint: string;
      funding_interval_minutes: number; launch_time_ms: string;
      entitlement_id: string; payload_sha256: string;
    }>(
      `SELECT snapshot_id, fetched_at, source_endpoint, funding_interval_minutes,
        launch_time_ms::text, entitlement_id, payload_sha256
       FROM vie.funding_instrument_metadata_snapshots
       WHERE venue = 'bybit' AND product_type = 'linear_perpetual' AND symbol = $1
       ORDER BY created_at DESC, fetched_at DESC, snapshot_id DESC LIMIT 1`, [symbol]
    )).rows[0];
    if (row === undefined) return null;
    return {
      snapshotId: row.snapshot_id, fetchedAtMs: row.fetched_at.getTime(), sourceEndpoint: row.source_endpoint,
      fundingIntervalMinutes: row.funding_interval_minutes, launchTimeMs: Number(row.launch_time_ms),
      entitlementId: row.entitlement_id, payloadSha256: row.payload_sha256
    };
  }

  /** Rates plus page provenance and conflicts over the exact closed interval. */
  public async loadWindow(seriesId: string, fromMs: number, untilMs: number): Promise<FundingHistoryWindow> {
    if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(untilMs) || fromMs < 0 || untilMs < fromMs) {
      throw new RangeError("Funding history window must be a valid inclusive millisecond range.");
    }
    const rows = await this.db.query<{ funding_time: Date; rate: string; mark_price: string | null; source_ref: string; page_sha256: string }>(
      `SELECT funding_time, rate::text, mark_price::text, source_ref, page_sha256 FROM vie.funding_rates
       WHERE series_id = $1 AND funding_time >= $2 AND funding_time <= $3 ORDER BY funding_time ASC`,
      [seriesId, new Date(fromMs), new Date(untilMs)]
    );
    const conflicts = (await this.db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM vie.funding_rate_conflicts
       WHERE series_id = $1 AND funding_time >= $2 AND funding_time <= $3`,
      [seriesId, new Date(fromMs), new Date(untilMs)]
    )).rows[0];
    return {
      rates: rows.rows.map(row => ({
        fundingTimeMs: row.funding_time.getTime(), rate: decimal(row.rate),
        ...(row.mark_price === null ? {} : { markPrice: positiveMarkPrice(row.mark_price) })
      })),
      pageSha256s: [...new Set(rows.rows.map(row => row.page_sha256))].sort(),
      sourceRefs: [...new Set(rows.rows.map(row => row.source_ref))].sort(),
      conflicts: Number(conflicts?.n ?? "0")
    };
  }

  public async getSeries(seriesId: string): Promise<FundingSeriesRecord> {
    const row = (await this.db.query<SeriesRow>("SELECT * FROM vie.funding_series WHERE series_id = $1", [seriesId])).rows[0];
    if (row === undefined) throw new Error("Unknown funding series " + seriesId);
    return toSeries(row);
  }

  public async attachEntitlement(seriesId: string, entitlementId: string): Promise<FundingSeriesRecord> {
    const series = await this.getSeries(seriesId);
    const row = (await this.db.query<{ provider: string }>("SELECT provider FROM vie.provider_entitlements WHERE entitlement_id = $1", [entitlementId])).rows[0];
    if (row === undefined) throw new Error("Unknown funding entitlement " + entitlementId);
    if (row.provider !== series.provider) throw new Error("Funding entitlement provider mismatch.");
    await this.db.query("UPDATE vie.funding_series SET entitlement_id = $2 WHERE series_id = $1", [seriesId, entitlementId]);
    return this.getSeries(seriesId);
  }

  public async insertRates(series: FundingSeriesRecord, rates: readonly FundingRateInput[], sourceRef: string, pageSha256: string): Promise<FundingInsertResult> {
    if (!/^[0-9a-f]{64}$/u.test(pageSha256)) throw new TypeError("pageSha256 must be SHA-256 hex.");
    if (sourceRef.trim() === "") throw new TypeError("sourceRef is required.");
    let inserted = 0, identicalDuplicates = 0, conflicts = 0;
    const seen = new Map<number, string>();
    for (const item of rates) {
      if (!Number.isSafeInteger(item.fundingTimeMs) || item.fundingTimeMs < 0) throw new RangeError("Invalid funding timestamp.");
      const rate = decimal(item.rate);
      const markPrice = item.markPrice === undefined || item.markPrice === null ? null : positiveMarkPrice(item.markPrice);
      const fingerprint = JSON.stringify([rate, markPrice]);
      const samePage = seen.get(item.fundingTimeMs);
      if (samePage !== undefined) {
        if (samePage === fingerprint) { identicalDuplicates += 1; continue; }
        throw new Error("Funding page contains conflicting rates or mark prices at " + item.fundingTimeMs + ".");
      }
      seen.set(item.fundingTimeMs, fingerprint);
      const result = await this.db.query(
        `INSERT INTO vie.funding_rates (series_id, funding_time, rate, mark_price, source_ref, page_sha256)
         VALUES ($1, $2, $3::numeric, $4::numeric, $5, $6)
         ON CONFLICT (series_id, funding_time) DO NOTHING`,
        [series.seriesId, new Date(item.fundingTimeMs), rate, markPrice, sourceRef, pageSha256]
      );
      if ((result.rowCount ?? 0) === 1) { inserted += 1; continue; }
      const existing = (await this.db.query<{ rate: string; mark_price: string | null }>(
        "SELECT rate::text, mark_price::text FROM vie.funding_rates WHERE series_id = $1 AND funding_time = $2",
        [series.seriesId, new Date(item.fundingTimeMs)]
      )).rows[0];
      if (existing === undefined) throw new Error("Funding insert conflicted but the existing row could not be read.");
      const existingRate = decimal(existing.rate);
      const existingMarkPrice = existing.mark_price === null ? null : positiveMarkPrice(existing.mark_price);
      if (existingRate === rate && existingMarkPrice === markPrice) identicalDuplicates += 1;
      else {
        await this.db.query(
          `INSERT INTO vie.funding_rate_conflicts
             (series_id, funding_time, existing_rate, observed_rate, existing_mark_price, observed_mark_price, source_ref, page_sha256)
           VALUES ($1, $2, $3::numeric, $4::numeric, $5::numeric, $6::numeric, $7, $8)
           ON CONFLICT (series_id, funding_time, existing_rate, observed_rate, existing_mark_price, observed_mark_price, page_sha256) DO NOTHING`,
          [series.seriesId, new Date(item.fundingTimeMs), existingRate, rate, existingMarkPrice, markPrice, sourceRef, pageSha256]
        );
        conflicts += 1;
      }
    }
    return { inserted, identicalDuplicates, conflicts };
  }

  public async listRates(seriesId: string, fromMs?: number, untilMs?: number): Promise<readonly FundingRateInput[]> {
    const clauses = ["series_id = $1"];
    const params: unknown[] = [seriesId];
    if (fromMs !== undefined) { params.push(new Date(fromMs)); clauses.push("funding_time >= $" + params.length); }
    if (untilMs !== undefined) { params.push(new Date(untilMs)); clauses.push("funding_time <= $" + params.length); }
    const rows = await this.db.query<{ funding_time: Date; rate: string; mark_price: string | null }>(
      "SELECT funding_time, rate::text, mark_price::text FROM vie.funding_rates WHERE " + clauses.join(" AND ") + " ORDER BY funding_time ASC", params
    );
    return rows.rows.map(row => ({
      fundingTimeMs: row.funding_time.getTime(), rate: decimal(row.rate),
      ...(row.mark_price === null ? {} : { markPrice: positiveMarkPrice(row.mark_price) })
    }));
  }

  public async status(seriesId: string): Promise<FundingSeriesStatus> {
    const row = (await this.db.query<{ rows: string; first_time: Date | null; last_time: Date | null; conflicts: string }>(
      `SELECT COUNT(*)::text AS rows, MIN(funding_time) AS first_time, MAX(funding_time) AS last_time,
        (SELECT COUNT(*)::text FROM vie.funding_rate_conflicts WHERE series_id = $1) AS conflicts
       FROM vie.funding_rates WHERE series_id = $1`, [seriesId]
    )).rows[0]!;
    const times = await this.db.query<{ ms: string }>(
      `SELECT DISTINCT EXTRACT(EPOCH FROM funding_time) * 1000 AS ms
       FROM vie.funding_rates WHERE series_id = $1 ORDER BY ms ASC`, [seriesId]
    );
    const deltas = new Map<number, number>();
    let previous: number | null = null;
    for (const item of times.rows) {
      const current = Number(item.ms);
      if (previous !== null && current > previous) {
        const delta = current - previous;
        deltas.set(delta, (deltas.get(delta) ?? 0) + 1);
      }
      previous = current;
    }
    const intervalCounts = [...deltas.entries()].sort(([a], [b]) => a - b).map(([milliseconds, occurrences]) => ({ milliseconds, occurrences }));
    const orderedDeltas = intervalCounts.map(item => item.milliseconds);
    return {
      rows: Number(row.rows),
      firstFundingTimeMs: row.first_time?.getTime() ?? null,
      lastFundingTimeMs: row.last_time?.getTime() ?? null,
      cadenceUniform: times.rows.length < 3 ? null : orderedDeltas.length === 1,
      observedIntervals: Math.max(0, times.rows.length - 1),
      intervalMilliseconds: orderedDeltas,
      intervalCounts,
      conflicts: Number(row.conflicts)
    };
  }
}
