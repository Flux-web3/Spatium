import type { CandleSeriesKey } from "@vie-mavi/domain";
import { PublicRestError } from "./public-rest-error.js";
import { parseCryptoDataDownloadCsv } from "./cryptodatadownload.js";
import { retryAfterMilliseconds, validatePublicHttpsBaseUrl } from "./public-json-http-client.js";

const CDD_API_BASE_URL = "https://api.cryptodatadownload.com";
const CDD_API_MAX_PAGE_SIZE = 2_000;
const CDD_API_RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);

async function readBoundedResponse(response: Response, maxBytes: number, url: string): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PublicRestError({
          kind: "response_too_large", url,
          message: "CryptoDataDownload API response exceeds the configured size limit."
        });
      }
      chunks.push(next.value);
    }
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(combined);
    } catch {
      throw new PublicRestError({
        kind: "invalid_json", url,
        message: "CryptoDataDownload API response is not valid UTF-8."
      });
    }
  } finally {
    reader.releaseLock();
  }
}

export interface CryptoDataDownloadApiClientOptions {
  readonly apiToken: string;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly minRequestIntervalMs?: number;
  readonly maxRetryAfterMs?: number;
  readonly maxResponseBytes?: number;
}

export interface CryptoDataDownloadPageRequest {
  readonly endDate?: string;
  readonly limit?: number;
}

export interface CryptoDataDownloadPageResponse {
  readonly body: string;
  readonly requestUrl: string;
  readonly fetchedAtMs: number;
  readonly status: number;
  readonly attempts: number;
}

/**
 * Token-authenticated, read-only client for CryptoDataDownload's historical
 * Binance OHLCV API. Tokens are sent only in the Authorization header and
 * never appear in request URLs or returned metadata.
 */
export class CryptoDataDownloadApiClient {
  private readonly apiToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly minRequestIntervalMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly maxResponseBytes: number;
  private nextRequestAtMs = 0;
  private readonly baseUrl: string;

  public constructor(options: CryptoDataDownloadApiClientOptions) {
    const token = options.apiToken.trim();
    if (token.length === 0) throw new TypeError("CDD_API_TOKEN is required for CryptoDataDownload API access.");
    this.apiToken = token;
    this.baseUrl = validatePublicHttpsBaseUrl(CDD_API_BASE_URL);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
    this.now = options.now ?? Date.now;
    this.timeoutMs = this.positive(options.timeoutMs ?? 20_000, "timeoutMs");
    this.maxAttempts = this.positive(options.maxAttempts ?? 3, "maxAttempts");
    this.minRequestIntervalMs = this.nonNegative(options.minRequestIntervalMs ?? 1_000, "minRequestIntervalMs");
    this.maxRetryAfterMs = this.nonNegative(options.maxRetryAfterMs ?? 30_000, "maxRetryAfterMs");
    this.maxResponseBytes = this.positive(options.maxResponseBytes ?? 16 * 1024 * 1024, "maxResponseBytes");
  }

  private positive(value: number, field: string): number {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(field + " must be a positive safe integer.");
    return value;
  }

  private nonNegative(value: number, field: string): number {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(field + " must be a non-negative safe integer.");
    return value;
  }

  private async pace(interval: string): Promise<void> {
    // CDD publishes a stricter 100-requests/hour cap for 1-minute data
    // endpoints, compared with the 60/min general API burst limit.
    const minimumInterval = Math.max(this.minRequestIntervalMs, interval === "1m" ? 36_000 : 0);
    const now = this.now();
    const delay = Math.max(0, this.nextRequestAtMs - now);
    this.nextRequestAtMs = Math.max(now, this.nextRequestAtMs) + minimumInterval;
    if (delay > 0) await this.sleep(delay);
  }

  private intervalFor(series: CandleSeriesKey): string {
    if (series.venue !== "binance") throw new RangeError("CryptoDataDownload API OHLCV supports Binance only.");
    if (series.productType !== "spot" && series.productType !== "linear_perpetual") {
      throw new RangeError("CryptoDataDownload API supports Binance Spot and USDⓈ-M linear perpetual only; COIN-M is excluded.");
    }
    if (series.timeframe === "1d" || series.timeframe === "1h" || series.timeframe === "1m") return series.timeframe;
    if (series.timeframe === "4h" && series.productType === "linear_perpetual") return "4h";
    throw new RangeError("CryptoDataDownload API does not publish " + series.timeframe + " candles for this Binance product.");
  }

  public async fetchHistoricalCandlesPage(
    series: CandleSeriesKey,
    request: CryptoDataDownloadPageRequest = {}
  ): Promise<CryptoDataDownloadPageResponse> {
    const interval = this.intervalFor(series);
    if (!/^[A-Z0-9]{2,30}$/u.test(series.symbol)) throw new TypeError("CryptoDataDownload symbol must be uppercase alphanumeric.");
    const limit = request.limit ?? CDD_API_MAX_PAGE_SIZE;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > CDD_API_MAX_PAGE_SIZE) {
      throw new RangeError("CDD API page limit must be between 1 and " + CDD_API_MAX_PAGE_SIZE + ".");
    }
    if (request.endDate !== undefined && !isUtcDate(request.endDate)) {
      throw new TypeError("--end-date must be a valid UTC calendar date in YYYY-MM-DD format.");
    }

    const productPath = series.productType === "spot" ? "spot/" : "futures/um/";
    const url = new URL("/v1/data/ohlc/binance/" + productPath, this.baseUrl);
    url.searchParams.set("symbol", series.symbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("return", "JSON");
    if (request.endDate !== undefined) url.searchParams.set("enddate", request.endDate);

    let lastStatus = 0;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      await this.pace(interval);
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: "GET",
          headers: { accept: "application/json", authorization: "Token " + this.apiToken },
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs)
        });
      } catch {
        if (attempt >= this.maxAttempts) {
          throw new PublicRestError({
            kind: "network", url: url.toString(),
            message: "CryptoDataDownload API request failed after " + attempt + " attempt(s)."
          });
        }
        await this.sleep(Math.min(this.maxRetryAfterMs, 500 * (2 ** (attempt - 1))));
        continue;
      }
      lastStatus = response.status;

      if (!response.ok) {
        if (CDD_API_RETRYABLE.has(response.status) && attempt < this.maxAttempts) {
          const retryAfter = retryAfterMilliseconds(response.headers.get("retry-after"), this.now());
          if (retryAfter !== null && retryAfter > this.maxRetryAfterMs) {
            throw new PublicRestError({
              kind: "http_status", url: url.toString(), status: response.status,
              message: "CryptoDataDownload API retry-after exceeds the configured bounded wait."
            });
          }
          const delay = retryAfter ?? Math.min(this.maxRetryAfterMs, 500 * (2 ** (attempt - 1)));
          await response.body?.cancel().catch(() => undefined);
          await this.sleep(delay);
          continue;
        }
        const kind = response.status === 401 || response.status === 403 || response.status === 451 ? "access_blocked" : "http_status";
        await response.body?.cancel().catch(() => undefined);
        throw new PublicRestError({
          kind, url: url.toString(), status: response.status,
          message: response.status === 401 || response.status === 403
            ? "CryptoDataDownload API denied access. Check the API token, subscription and dataset entitlement."
            : "CryptoDataDownload API returned HTTP " + response.status + "."
        });
      }

      const contentLength = Number(response.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > this.maxResponseBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new PublicRestError({
          kind: "response_too_large", url: url.toString(),
          message: "CryptoDataDownload API response exceeds the configured size limit."
        });
      }
      let body: string;
      try {
        body = await readBoundedResponse(response, this.maxResponseBytes, url.toString());
      } catch (error) {
        if (error instanceof PublicRestError) throw error;
        if (attempt >= this.maxAttempts) {
          throw new PublicRestError({
            kind: "network", url: url.toString(),
            message: "CryptoDataDownload API response body could not be read."
          });
        }
        await this.sleep(Math.min(this.maxRetryAfterMs, 500 * (2 ** (attempt - 1))));
        continue;
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType !== "" && !/^(application\/json|application\/[a-z0-9.+-]+\+json)(?:\s*;|$)/iu.test(contentType)) {
        throw new PublicRestError({
          kind: "invalid_json", url: url.toString(),
          message: "CryptoDataDownload API did not return JSON; response body was not imported."
        });
      }
      return { body, requestUrl: url.toString(), fetchedAtMs: this.now(), status: response.status, attempts: attempt };
    }
    throw new PublicRestError({
      kind: "http_status", url: url.toString(), status: lastStatus,
      message: "CryptoDataDownload API request exhausted its retry budget."
    });
  }
}

function isUtcDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = Date.parse(value + "T00:00:00.000Z");
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function apiCell(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  return "";
}

function csvCell(value: string): string {
  return /[",\r\n]/u.test(value) ? '"' + value.replace(/"/gu, '""') + '"' : value;
}

/** Convert the official CDD API JSON envelope into the canonical candle page. */
export function parseCryptoDataDownloadApiResponse(
  body: string,
  series: CandleSeriesKey,
  importedAtMs: number,
  source: string
): import("./candles.js").CandlePage {
  let payload: unknown;
  try { payload = JSON.parse(body) as unknown; }
  catch { throw new TypeError("CryptoDataDownload API returned malformed JSON."); }
  let rows: unknown;
  if (Array.isArray(payload)) rows = payload;
  else if (typeof payload === "object" && payload !== null && "result" in payload) {
    rows = (payload as { result: unknown }).result;
  }
  if (!Array.isArray(rows)) throw new TypeError("CryptoDataDownload API result is not an OHLCV row array.");

  const header = [
    "Unix Timestamp", "Date", "Symbol", "Open", "High", "Low", "Close",
    "Volume (Crypto)", "Volume Base Ccy", "Trade Count"
  ];
  const lines = [header.map(csvCell).join(",")];
  for (const value of rows) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      lines.push(["", "", "", "", "", "", "", "", "", ""].map(csvCell).join(","));
      continue;
    }
    const row = value as Record<string, unknown>;
    lines.push([
      apiCell(row.unix), apiCell(row.date), apiCell(row.symbol), apiCell(row.open),
      apiCell(row.high), apiCell(row.low), apiCell(row.close), apiCell(row.volume),
      apiCell(row.volume_from), apiCell(row.tradecount)
    ].map(csvCell).join(","));
  }
  return parseCryptoDataDownloadCsv(lines.join("\n"), series, importedAtMs, source);
}
