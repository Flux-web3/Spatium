import {
  CandleValidationError,
  TIMEFRAME_MS,
  validateCandle,
  type Candle,
  type CandleSeriesKey,
  type CandleTimeframe
} from "@vie-mavi/domain";
import { PublicJsonHttpClient } from "./public-json-http-client.js";

/**
 * Public OHLCV candle retrieval (GET only, no credentials).
 * - Binance Spot  GET /api/v3/klines   (limit <= 1000)
 * - Binance USDⓈ-M GET /fapi/v1/klines (limit <= 1500; 1000 used)
 *   rows: [openTime, open, high, low, close, volume, closeTime(open+tf-1),
 *          quoteAssetVolume, trades, ...], ascending.
 * - Bybit V5      GET /v5/market/kline (limit <= 1000) rows:
 *   [startTime, open, high, low, close, volume, turnover], newest first;
 *   no trade count (null).
 * The provider's current, still-open candle is identified by its close time
 * and is never returned as a final candle.
 */

/** Exchange-native candle intervals supported by both Binance and Bybit adapters. */
export type NativeExchangeCandleTimeframe = Exclude<CandleTimeframe, "10m" | "45m">;

export function isNativeExchangeCandleTimeframe(value: CandleTimeframe): value is NativeExchangeCandleTimeframe {
  return value !== "10m" && value !== "45m";
}

/** 10m/45m are derived-only for the trading pipeline; 1m retrieval is legacy/archive only. */
export function assertNativeExchangeCandleTimeframe(value: CandleTimeframe): NativeExchangeCandleTimeframe {
  if (!isNativeExchangeCandleTimeframe(value)) {
    throw new RangeError("Exchange does not provide " + value + " klines; derive it from complete 5m candles for trade use.");
  }
  return value;
}

export interface CandlePage {
  readonly closed: readonly Candle[];
  readonly openCandlesSkipped: number;
  readonly invalid: readonly { readonly openTimeMs: number | null; readonly reason: string }[];
  readonly duplicatesInResponse: number;
  /** Rows whose open time breaks the venue's documented row order (ascending for Binance, newest-first for Bybit). */
  readonly outOfOrderInResponse: number;
}

const BYBIT_INTERVAL: Readonly<Record<NativeExchangeCandleTimeframe, string>> = {
  "1m": "1",
  "5m": "5",
  "15m": "15",
  "30m": "30",
  "1h": "60",
  "4h": "240",
  "1d": "D"
};

function integer(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/u.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function outOfOrder(raw: readonly { openTimeMs: number | null }[], expected: "ascending" | "descending"): number {
  let count = 0;
  let previous: number | null = null;
  for (const row of raw) {
    if (row.openTimeMs === null) continue;
    if (previous !== null && (expected === "ascending" ? row.openTimeMs <= previous : row.openTimeMs >= previous)) count += 1;
    previous = row.openTimeMs;
  }
  return count;
}

function finalise(raw: readonly { candle: Candle | null; openTimeMs: number | null; reason: string | null }[], fetchedAtMs: number,
  expectedOrder: "ascending" | "descending"): CandlePage {
  const invalid: { openTimeMs: number | null; reason: string }[] = [];
  const byTime = new Map<number, Candle[]>();
  let open = 0;
  for (const row of raw) {
    if (row.candle === null) {
      invalid.push({ openTimeMs: row.openTimeMs, reason: row.reason ?? "invalid" });
      continue;
    }
    if (row.candle.closeTimeMs > fetchedAtMs) {
      open += 1;
      continue;
    }
    const list = byTime.get(row.candle.openTimeMs) ?? [];
    list.push(row.candle);
    byTime.set(row.candle.openTimeMs, list);
  }
  const closed: Candle[] = [];
  let duplicates = 0;
  for (const [openTimeMs, list] of [...byTime.entries()].sort(([a], [b]) => a - b)) {
    const first = list[0] as Candle;
    if (list.some(candle => JSON.stringify(candle) !== JSON.stringify(first))) {
      invalid.push({ openTimeMs, reason: "conflicting_duplicate_in_response" });
      continue;
    }
    duplicates += list.length - 1;
    closed.push(first);
  }
  return { closed, openCandlesSkipped: open, invalid, duplicatesInResponse: duplicates, outOfOrderInResponse: outOfOrder(raw, expectedOrder) };
}

function build(series: CandleSeriesKey, values: {
  openTimeMs: number | null; open: string | null; high: string | null; low: string | null; close: string | null;
  baseVolume: string | null; quoteVolume: string | null; tradeCount: number | null; source: string;
}): { candle: Candle | null; openTimeMs: number | null; reason: string | null } {
  if (values.openTimeMs === null) return { candle: null, openTimeMs: null, reason: "missing_open_time" };
  if (values.open === null || values.high === null || values.low === null || values.close === null || values.baseVolume === null) {
    return { candle: null, openTimeMs: values.openTimeMs, reason: "missing_field" };
  }
  try {
    const candle = validateCandle({
      series,
      openTimeMs: values.openTimeMs,
      closeTimeMs: values.openTimeMs + TIMEFRAME_MS[series.timeframe],
      open: values.open, high: values.high, low: values.low, close: values.close,
      baseVolume: values.baseVolume, quoteVolume: values.quoteVolume, tradeCount: values.tradeCount,
      isFinal: true, source: values.source
    });
    return { candle, openTimeMs: values.openTimeMs, reason: null };
  } catch (error) {
    return { candle: null, openTimeMs: values.openTimeMs, reason: error instanceof CandleValidationError ? "invalid:" + error.message : "invalid" };
  }
}

export function parseBinanceCandlePage(payload: unknown, series: CandleSeriesKey, fetchedAtMs: number, source: string): CandlePage {
  if (series.venue !== "binance") throw new RangeError("Binance parser requires a Binance series.");
  assertNativeExchangeCandleTimeframe(series.timeframe);
  if (!Array.isArray(payload)) throw new TypeError("Binance klines response must be an array.");
  const tf = TIMEFRAME_MS[series.timeframe];
  return finalise(payload.map(row => {
    if (!Array.isArray(row) || row.length < 9) return { candle: null, openTimeMs: null, reason: "malformed_row" };
    const openTimeMs = integer(row[0]);
    const closeTime = integer(row[6]);
    if (openTimeMs !== null && closeTime !== openTimeMs + tf - 1) return { candle: null, openTimeMs, reason: "unexpected_close_time" };
    return build(series, {
      openTimeMs, open: text(row[1]), high: text(row[2]), low: text(row[3]), close: text(row[4]),
      baseVolume: text(row[5]), quoteVolume: text(row[7]), tradeCount: integer(row[8]), source
    });
  }), fetchedAtMs, "ascending");
}

export function parseBybitCandlePage(payload: unknown, series: CandleSeriesKey, fetchedAtMs: number, source: string): CandlePage {
  if (series.venue !== "bybit") throw new RangeError("Bybit parser requires a Bybit series.");
  assertNativeExchangeCandleTimeframe(series.timeframe);
  const envelope = payload as { retCode?: unknown; result?: { category?: unknown; symbol?: unknown; list?: unknown } };
  if (typeof payload !== "object" || payload === null || envelope.retCode !== 0) throw new TypeError("Bybit kline response returned an error.");
  const category = series.productType === "spot" ? "spot" : "linear";
  if (envelope.result?.category !== category || envelope.result?.symbol !== series.symbol) throw new TypeError("Bybit kline category/symbol mismatch.");
  if (!Array.isArray(envelope.result?.list)) throw new TypeError("Bybit kline list missing.");
  return finalise((envelope.result.list as unknown[]).map(row => {
    if (!Array.isArray(row) || row.length < 7) return { candle: null, openTimeMs: null, reason: "malformed_row" };
    return build(series, {
      openTimeMs: integer(row[0]), open: text(row[1]), high: text(row[2]), low: text(row[3]), close: text(row[4]),
      baseVolume: text(row[5]), quoteVolume: text(row[6]), tradeCount: null, source
    });
  }), fetchedAtMs, "descending");
}

export interface CandleClientOptions {
  readonly httpClient?: PublicJsonHttpClient;
  readonly binanceSpotBaseUrl?: string;
  readonly binanceUsdMBaseUrl?: string;
  readonly bybitBaseUrl?: string;
  readonly now?: () => number;
}

export const CANDLE_PAGE_LIMIT = 1000;

/** Fetches one page of candles opening in [startMs, startMs + limit·tf). */
export class PublicCandleClient {
  private readonly http: PublicJsonHttpClient;
  private readonly binanceSpot: string;
  private readonly binanceUsdM: string;
  private readonly bybit: string;
  private readonly now: () => number;

  public constructor(options: CandleClientOptions = {}) {
    this.http = options.httpClient ?? new PublicJsonHttpClient();
    this.binanceSpot = options.binanceSpotBaseUrl ?? "https://api.binance.com";
    this.binanceUsdM = options.binanceUsdMBaseUrl ?? "https://fapi.binance.com";
    this.bybit = options.bybitBaseUrl ?? "https://api.bybit.com";
    this.now = options.now ?? Date.now;
  }

  public endpointFor(series: CandleSeriesKey): string {
    assertNativeExchangeCandleTimeframe(series.timeframe);
    if (series.venue === "binance") return series.productType === "spot" ? this.binanceSpot + "/api/v3/klines" : this.binanceUsdM + "/fapi/v1/klines";
    return this.bybit + "/v5/market/kline";
  }

  public async fetchPage(series: CandleSeriesKey, startMs: number, limit = CANDLE_PAGE_LIMIT): Promise<CandlePage> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > CANDLE_PAGE_LIMIT) throw new RangeError("limit must be 1..1000.");
    const timeframe = assertNativeExchangeCandleTimeframe(series.timeframe);
    const tf = TIMEFRAME_MS[timeframe];
    if (startMs % tf !== 0) throw new RangeError("startMs must be aligned to the timeframe.");
    const endInclusive = startMs + limit * tf - 1;
    if (series.venue === "binance") {
      const spot = series.productType === "spot";
      const payload = await this.http.getJson(spot ? this.binanceSpot : this.binanceUsdM, spot ? "/api/v3/klines" : "/fapi/v1/klines", {
        symbol: series.symbol, interval: series.timeframe, startTime: String(startMs), endTime: String(endInclusive), limit: String(limit)
      });
      return parseBinanceCandlePage(payload, series, this.now(), this.endpointFor(series));
    }
    const payload = await this.http.getJson(this.bybit, "/v5/market/kline", {
      category: series.productType === "spot" ? "spot" : "linear", symbol: series.symbol, interval: BYBIT_INTERVAL[timeframe],
      start: String(startMs), end: String(endInclusive), limit: String(limit)
    });
    return parseBybitCandlePage(payload, series, this.now(), this.endpointFor(series));
  }
}

/**
 * Parse a Binance public-data kline CSV (no header):
 * open_time,open,high,low,close,volume,close_time,quote_volume,count,...
 * Newer archives may use microsecond timestamps; those are converted only
 * when exactly divisible by 1000. Used for operator-supplied local imports;
 * the operator is responsible for the archive's licence terms.
 */
export function parseBinanceKlineCsv(textContent: string, series: CandleSeriesKey, importedAtMs: number, source: string): CandlePage {
  if (series.venue !== "binance") throw new RangeError("Binance CSV parser requires a Binance series.");
  assertNativeExchangeCandleTimeframe(series.timeframe);
  const rows = textContent.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0 && !/^open_time/u.test(line));
  const tf = TIMEFRAME_MS[series.timeframe];
  return finalise(rows.map(line => {
    const cells = line.split(",");
    if (cells.length < 9) return { candle: null, openTimeMs: null, reason: "malformed_row" };
    const openRaw = integer(cells[0]);
    const closeRaw = integer(cells[6]);
    if (openRaw === null || closeRaw === null) return { candle: null, openTimeMs: null, reason: "malformed_timestamp" };
    // Millisecond archives: close = open + tf - 1 ms. Microsecond archives: close = open + tf*1000 - 1 µs.
    const micro = openRaw > 1e14;
    if (micro && openRaw % 1000 !== 0) return { candle: null, openTimeMs: null, reason: "malformed_timestamp" };
    const unit = micro ? 1000 : 1;
    const openTimeMs = micro ? openRaw / 1000 : openRaw;
    if (closeRaw !== openRaw + tf * unit - 1) return { candle: null, openTimeMs, reason: "unexpected_close_time" };
    return build(series, {
      openTimeMs, open: text(cells[1]), high: text(cells[2]), low: text(cells[3]), close: text(cells[4]),
      baseVolume: text(cells[5]), quoteVolume: text(cells[7]), tradeCount: integer(cells[8]), source
    });
  }), importedAtMs, "ascending");
}
