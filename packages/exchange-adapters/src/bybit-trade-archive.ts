import { createHash } from "node:crypto";
import { createGunzip } from "node:zlib";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  TIMEFRAME_MS, decAdd, decCmp, decMul, validateCandle,
  asNonNegativeDecimalString, type Candle, type CandleSeriesKey
} from "@vie-mavi/domain";

const BASE = "https://public.bybit.com";
const MAX_COMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_TRADES_PER_ARCHIVE = 10_000_000;
const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);

export interface BybitTradeArchiveOptions {
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly minRequestIntervalMs?: number;
  readonly maxCompressedBytes?: number;
  readonly maxDecompressedBytes?: number;
}
export interface BybitTradeArchiveReport {
  readonly url: string;
  readonly archiveDate: string;
  readonly archiveSha256: string;
  readonly compressedBytes: number;
  readonly decompressedBytes: number;
  readonly totalRows: number;
  readonly validTrades: number;
  readonly invalidRows: number;
  readonly invalidSamples: readonly { readonly row: number; readonly reason: string }[];
  readonly adjacentDuplicateRows: number;
  readonly rpiTrades: number;
  readonly rpiUnreportedTrades: number;
  readonly boundaryTimestampAmbiguities: number;
  readonly openCandlesSkipped: number;
  readonly firstTradeTimeMs: number | null;
  readonly lastTradeTimeMs: number | null;
  readonly candles: readonly Candle[];
}
interface CsvTrade {
  readonly tradeId: string;
  readonly timeMs: number;
  readonly timeOrder: bigint;
  readonly price: string;
  readonly baseVolume: string;
  readonly quoteVolume: string;
  readonly rpi: boolean | null;
}
interface Bucket {
  readonly openTimeMs: number;
  firstOrder: bigint;
  lastOrder: bigint;
  openTradeId: string;
  closeTradeId: string;
  open: string;
  close: string;
  high: string;
  low: string;
  baseVolume: string;
  quoteVolume: string;
  tradeCount: number;
  ambiguousBoundary: boolean;
}

function dateRange(value: string): { startMs: number; endMs: number } {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) throw new RangeError("archive date must be YYYY-MM-DD.");
  const startMs = Date.parse(value + "T00:00:00.000Z");
  if (!Number.isFinite(startMs) || new Date(startMs).toISOString().slice(0, 10) !== value) throw new RangeError("Invalid UTC archive date.");
  return { startMs, endMs: startMs + 86_400_000 };
}
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let value = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { value += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else value += ch;
    } else if (ch === '"' && value.length === 0) quoted = true;
    else if (ch === ",") { cells.push(value); value = ""; }
    else value += ch;
  }
  if (quoted) throw new Error("unterminated_csv_quote");
  cells.push(value);
  return cells;
}
function timestamp(value: string, spot: boolean): { ms: number; order: bigint } {
  if (spot) {
    if (!/^\d{13}$/u.test(value)) throw new Error("invalid_spot_timestamp_ms");
    const ms = Number(value);
    if (!Number.isSafeInteger(ms)) throw new Error("unsafe_spot_timestamp_ms");
    return { ms, order: BigInt(ms) * 1_000_000n };
  }
  const match = /^(\d{10})(?:\.(\d{1,9}))?$/u.exec(value);
  if (match === null) throw new Error("invalid_linear_timestamp_seconds");
  const seconds = Number(match[1]);
  if (!Number.isSafeInteger(seconds)) throw new Error("unsafe_linear_timestamp_seconds");
  const fraction = (match[2] ?? "").padEnd(9, "0");
  const order = BigInt(seconds) * 1_000_000_000n + BigInt(fraction);
  const ms = Number(order / 1_000_000n);
  if (!Number.isSafeInteger(ms)) throw new Error("unsafe_linear_timestamp_ms");
  return { ms, order };
}
function positiveDecimal(value: string, field: string): string {
  const parsed = asNonNegativeDecimalString(value);
  if (decCmp(parsed, "0") <= 0) throw new Error(field + "_must_be_positive");
  return parsed;
}
function nonNegativeDecimal(value: string, field: string): string {
  try { return asNonNegativeDecimalString(value); }
  catch { throw new Error("invalid_" + field); }
}
function optionalRpi(value: string | undefined): boolean | null {
  if (value === undefined || value === "") return null;
  if (value === "1" || value.toLowerCase() === "true") return true;
  if (value === "0" || value.toLowerCase() === "false") return false;
  throw new Error("invalid_rpi_flag");
}
function parseTrade(cells: Record<string, string>, series: CandleSeriesKey, range: { startMs: number; endMs: number }): CsvTrade {
  const spot = series.productType === "spot";
  const tradeId = cells[spot ? "id" : "trdMatchID"];
  if (tradeId === undefined || tradeId.trim() === "") throw new Error("missing_trade_id");
  if (cells.symbol !== undefined && cells.symbol !== series.symbol) throw new Error("symbol_mismatch");
  const time = timestamp(cells.timestamp ?? "", spot);
  if (time.ms < range.startMs || time.ms >= range.endMs) throw new Error("trade_timestamp_outside_archive_date");
  let timeOrder = time.order;
  if (spot) {
    if (!/^\d+$/u.test(tradeId)) throw new Error("invalid_spot_trade_id");
    const sequence = BigInt(tradeId);
    if (sequence <= 0n || sequence >= 1_000_000_000_000_000_000n) throw new Error("spot_trade_id_out_of_range");
    // Spot archive IDs count trades within the UTC day and order executions that share one millisecond.
    timeOrder = BigInt(time.ms) * 1_000_000_000_000_000_000n + sequence;
  }
  const price = positiveDecimal(cells.price ?? "", "price");
  const side = cells.side;
  if (spot ? (side !== "buy" && side !== "sell") : (side !== "Buy" && side !== "Sell")) throw new Error("invalid_taker_side");
  let baseVolume: string;
  let quoteVolume: string;
  if (spot) {
    baseVolume = positiveDecimal(cells.volume ?? "", "volume");
    quoteVolume = decMul(price, baseVolume);
  } else {
    const size = positiveDecimal(cells.size ?? "", "size");
    const home = positiveDecimal(cells.homeNotional ?? "", "homeNotional");
    const foreign = positiveDecimal(cells.foreignNotional ?? "", "foreignNotional");
    if (decCmp(size, home) !== 0) throw new Error("size_homeNotional_mismatch");
    baseVolume = home;
    quoteVolume = foreign;
  }
  return { tradeId, timeMs: time.ms, timeOrder, price, baseVolume, quoteVolume, rpi: optionalRpi(cells.rpi ?? cells.RPI) };
}

class BybitTradeCsvAggregator {
  private readonly series: CandleSeriesKey;
  private readonly importedAtMs: number;
  private readonly range: { startMs: number; endMs: number };
  private readonly spot: boolean;
  private header: string[] | null = null;
  private totalRows = 0;
  private validTrades = 0;
  private invalidRows = 0;
  private adjacentDuplicateRows = 0;
  private rpiTrades = 0;
  private rpiUnreportedTrades = 0;
  private firstTradeTimeMs: number | null = null;
  private lastTradeTimeMs: number | null = null;
  private readonly invalidSamples: { row: number; reason: string }[] = [];
  private readonly buckets = new Map<number, Bucket>();
  private previousRowFingerprint = "";

  public constructor(series: CandleSeriesKey, archiveDate: string, importedAtMs: number) {
    if (series.venue !== "bybit") throw new RangeError("Bybit trade archives require a Bybit series.");
    if (!Number.isSafeInteger(importedAtMs) || importedAtMs < 0) throw new RangeError("importedAtMs must be a non-negative safe integer.");
    this.series = series;
    this.importedAtMs = importedAtMs;
    this.range = dateRange(archiveDate);
    this.spot = series.productType === "spot";
  }

  public addLine(rawLine: string, lineNumber: number): void {
    const line = rawLine.trim();
    if (line === "") return;
    const cells = parseCsvLine(line);
    if (this.header === null) {
      this.header = cells.map((cell, index) => index === 0 ? cell.replace(/^\uFEFF/u, "").trim() : cell.trim());
      const required = this.spot ? ["id", "timestamp", "price", "volume", "side"] :
        ["timestamp", "symbol", "side", "size", "price", "trdMatchID", "homeNotional", "foreignNotional"];
      for (const name of required) if (!this.header.includes(name)) throw new Error("Bybit " + (this.spot ? "Spot" : "linear") + " archive header missing " + name + ".");
      return;
    }
    this.totalRows += 1;
    if (this.totalRows > MAX_TRADES_PER_ARCHIVE) throw new Error("Bybit archive exceeded the 10-million-trade safety limit.");
    if (cells.length !== this.header.length) {
      this.invalidRows += 1;
      if (this.invalidSamples.length < 50) this.invalidSamples.push({ row: lineNumber, reason: "column_count_mismatch" });
      return;
    }
    const record = Object.fromEntries(this.header.map((name, index) => [name, cells[index] ?? ""])) as Record<string, string>;
    try {
      const trade = parseTrade(record, this.series, this.range);
      const fingerprint = trade.tradeId + "|" + trade.timeOrder.toString() + "|" + trade.price + "|" + trade.baseVolume;
      if (fingerprint === this.previousRowFingerprint) { this.adjacentDuplicateRows += 1; return; }
      this.previousRowFingerprint = fingerprint;
      this.validTrades += 1;
      if (this.firstTradeTimeMs === null || trade.timeMs < this.firstTradeTimeMs) this.firstTradeTimeMs = trade.timeMs;
      if (this.lastTradeTimeMs === null || trade.timeMs > this.lastTradeTimeMs) this.lastTradeTimeMs = trade.timeMs;
      if (trade.rpi === true) this.rpiTrades += 1;
      if (trade.rpi === null) this.rpiUnreportedTrades += 1;
      const timeframeMs = TIMEFRAME_MS[this.series.timeframe];
      const openTimeMs = Math.floor(trade.timeMs / timeframeMs) * timeframeMs;
      const bucket = this.buckets.get(openTimeMs);
      if (bucket === undefined) {
        this.buckets.set(openTimeMs, {
          openTimeMs, firstOrder: trade.timeOrder, lastOrder: trade.timeOrder,
          openTradeId: trade.tradeId, closeTradeId: trade.tradeId,
          open: trade.price, close: trade.price, high: trade.price, low: trade.price,
          baseVolume: trade.baseVolume, quoteVolume: trade.quoteVolume, tradeCount: 1, ambiguousBoundary: false
        });
      } else {
        bucket.baseVolume = decAdd(bucket.baseVolume, trade.baseVolume);
        bucket.quoteVolume = decAdd(bucket.quoteVolume, trade.quoteVolume);
        bucket.tradeCount += 1;
        if (!Number.isSafeInteger(bucket.tradeCount)) throw new Error("trade_count_overflow");
        if (decCmp(trade.price, bucket.high) > 0) bucket.high = trade.price;
        if (decCmp(trade.price, bucket.low) < 0) bucket.low = trade.price;
        if (trade.timeOrder < bucket.firstOrder) {
          bucket.firstOrder = trade.timeOrder; bucket.open = trade.price; bucket.openTradeId = trade.tradeId;
        } else if (trade.timeOrder === bucket.firstOrder) {
          if (decCmp(trade.price, bucket.open) !== 0) bucket.ambiguousBoundary = true;
          if (trade.tradeId.localeCompare(bucket.openTradeId) < 0) { bucket.open = trade.price; bucket.openTradeId = trade.tradeId; }
        }
        if (trade.timeOrder > bucket.lastOrder) {
          bucket.lastOrder = trade.timeOrder; bucket.close = trade.price; bucket.closeTradeId = trade.tradeId;
        } else if (trade.timeOrder === bucket.lastOrder) {
          if (decCmp(trade.price, bucket.close) !== 0) bucket.ambiguousBoundary = true;
          if (trade.tradeId.localeCompare(bucket.closeTradeId) > 0) { bucket.close = trade.price; bucket.closeTradeId = trade.tradeId; }
        }
      }
    } catch (error) {
      this.invalidRows += 1;
      if (this.invalidSamples.length < 50) this.invalidSamples.push({ row: lineNumber, reason: error instanceof Error ? error.message : "invalid_trade" });
    }
  }

  public finish(source: string): Omit<BybitTradeArchiveReport, "url" | "archiveDate" | "archiveSha256" | "compressedBytes" | "decompressedBytes"> {
    if (this.header === null || this.totalRows === 0) throw new Error("Bybit archive has no header or no trade rows.");
    const candles: Candle[] = [];
    let boundaryTimestampAmbiguities = 0, openCandlesSkipped = 0;
    for (const bucket of [...this.buckets.values()].sort((a, b) => a.openTimeMs - b.openTimeMs)) {
      if (bucket.openTimeMs + TIMEFRAME_MS[this.series.timeframe] > this.importedAtMs) { openCandlesSkipped += 1; continue; }
      if (bucket.ambiguousBoundary) { boundaryTimestampAmbiguities += 1; continue; }
      try {
        candles.push(validateCandle({
          series: this.series, openTimeMs: bucket.openTimeMs, closeTimeMs: bucket.openTimeMs + TIMEFRAME_MS[this.series.timeframe],
          open: bucket.open, high: bucket.high, low: bucket.low, close: bucket.close,
          baseVolume: bucket.baseVolume, quoteVolume: bucket.quoteVolume, tradeCount: bucket.tradeCount,
          isFinal: true, source
        }));
      } catch (error) {
        this.invalidRows += 1;
        if (this.invalidSamples.length < 50) this.invalidSamples.push({ row: 0, reason: "invalid_aggregated_candle:" + (error instanceof Error ? error.message : "invalid") });
      }
    }
    return {
      totalRows: this.totalRows, validTrades: this.validTrades, invalidRows: this.invalidRows, invalidSamples: this.invalidSamples,
      adjacentDuplicateRows: this.adjacentDuplicateRows, rpiTrades: this.rpiTrades, rpiUnreportedTrades: this.rpiUnreportedTrades,
      boundaryTimestampAmbiguities, openCandlesSkipped, firstTradeTimeMs: this.firstTradeTimeMs,
      lastTradeTimeMs: this.lastTradeTimeMs, candles
    };
  }
}

export function parseBybitTradeArchiveCsv(csv: string, series: CandleSeriesKey, archiveDate: string, importedAtMs: number, source: string) {
  const parser = new BybitTradeCsvAggregator(series, archiveDate, importedAtMs);
  const lines = csv.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) parser.addLine(lines[index]!, index + 1);
  return parser.finish(source);
}

export class BybitTradeArchiveClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly minRequestIntervalMs: number;
  private readonly maxCompressedBytes: number;
  private readonly maxDecompressedBytes: number;
  private nextRequestAtMs = 0;

  public constructor(options: BybitTradeArchiveOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.minRequestIntervalMs = options.minRequestIntervalMs ?? 1_000;
    this.maxCompressedBytes = options.maxCompressedBytes ?? MAX_COMPRESSED_BYTES;
    this.maxDecompressedBytes = options.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES;
    for (const [name, value] of Object.entries({ timeoutMs: this.timeoutMs, maxAttempts: this.maxAttempts,
      maxCompressedBytes: this.maxCompressedBytes, maxDecompressedBytes: this.maxDecompressedBytes })) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(name + " must be a positive safe integer.");
    }
    if (!Number.isSafeInteger(this.minRequestIntervalMs) || this.minRequestIntervalMs < 0) {
      throw new RangeError("minRequestIntervalMs must be a non-negative safe integer.");
    }
  }

  public archiveUrl(series: CandleSeriesKey, archiveDate: string): string {
    dateRange(archiveDate);
    if (series.venue !== "bybit") throw new RangeError("Bybit archive URL requires a Bybit series.");
    const basePath = series.productType === "spot" ? "/spot/" + encodeURIComponent(series.symbol) + "/" :
      "/trading/" + encodeURIComponent(series.symbol) + "/";
    const filename = series.productType === "spot"
      ? series.symbol + "_" + archiveDate + ".csv.gz"
      : series.symbol + archiveDate + ".csv.gz";
    return BASE + basePath + filename;
  }

  public async fetchDay(series: CandleSeriesKey, archiveDate: string, importedAtMs = this.now()): Promise<BybitTradeArchiveReport> {
    const url = this.archiveUrl(series, archiveDate);
    let response: Response | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
        const wait = Math.max(0, this.nextRequestAtMs - this.now());
        if (wait > 0) await this.sleep(wait);

        const controller = new AbortController();
        timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
          response = await this.fetchImpl(url, { method: "GET", redirect: "error", signal: controller.signal });
        } catch (error) {
          clearTimeout(timer);
          timer = null;
          this.nextRequestAtMs = this.now() + this.minRequestIntervalMs;
          if (attempt === this.maxAttempts) throw error;
          await this.sleep(Math.min(10_000, 500 * 2 ** (attempt - 1)));
          continue;
        }

        this.nextRequestAtMs = this.now() + this.minRequestIntervalMs;
        if (response.ok) break;

        clearTimeout(timer);
        timer = null;
        if (response.body !== null) await response.body.cancel().catch(() => undefined);
        if ([403, 418, 451].includes(response.status)) {
          throw new Error("Bybit public archive access blocked with HTTP " + response.status + "; no retry was attempted.");
        }
        if (!RETRYABLE.has(response.status) || attempt === this.maxAttempts) {
          throw new Error("Bybit public archive returned HTTP " + response.status + " for " + url + ".");
        }
        const retry = Number(response.headers.get("retry-after") ?? "0");
        await this.sleep(Math.min(30_000, Math.max(500 * 2 ** (attempt - 1), Number.isFinite(retry) ? retry * 1000 : 0)));
      }

      if (response === null || !response.ok) throw new Error("Bybit archive request did not produce a successful response.");
      const contentLength = Number(response.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > this.maxCompressedBytes) {
        if (response.body !== null) await response.body.cancel().catch(() => undefined);
        throw new Error("Bybit compressed archive exceeds configured size limit.");
      }
      if (response.body === null) throw new Error("Bybit archive response body is empty.");

      const hash = createHash("sha256");
      let compressedBytes = 0, decompressedBytes = 0;
      const tap = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          compressedBytes += chunk.byteLength;
          if (compressedBytes > this.maxCompressedBytes) {
            callback(new Error("Bybit compressed archive exceeds configured size limit."));
            return;
          }
          hash.update(chunk);
          callback(null, chunk);
        }
      });
      const source = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
      const gunzip = createGunzip();
      const pump = pipeline(source, tap, gunzip);
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const parser = new BybitTradeCsvAggregator(series, archiveDate, importedAtMs);
      let pending = "", lineNumber = 0;
      try {
        for await (const chunk of gunzip) {
          decompressedBytes += (chunk as Buffer).byteLength;
          if (decompressedBytes > this.maxDecompressedBytes) throw new Error("Bybit decompressed archive exceeds configured size limit.");
          pending += decoder.decode(chunk as Buffer, { stream: true });
          const lines = pending.split(/\r?\n/u);
          pending = lines.pop() ?? "";
          for (const line of lines) parser.addLine(line, ++lineNumber);
        }
        pending += decoder.decode();
        if (pending.trim() !== "") parser.addLine(pending, ++lineNumber);
        await pump;
      } catch (error) {
        source.destroy();
        tap.destroy();
        gunzip.destroy();
        await pump.catch(() => undefined);
        throw error;
      }
      if (compressedBytes === 0 || decompressedBytes === 0) throw new Error("Bybit archive is empty.");
      const archiveSha256 = hash.digest("hex");
      const sourceRef = "bybit-public-trades:" + series.productType + ":" + series.symbol + ":" + archiveDate + ":sha256=" + archiveSha256;
      const parsed = parser.finish(sourceRef);
      return { url, archiveDate, archiveSha256, compressedBytes, decompressedBytes, ...parsed };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
}
