import { createHash } from "node:crypto";
import { dec, decCmp } from "@vie-mavi/domain";
import { PublicJsonHttpClient } from "./public-json-http-client.js";

export interface BinanceFundingRate {
  readonly symbol: string;
  readonly fundingTimeMs: number;
  readonly rate: string;
  /** Actual mark price associated with this funding settlement (public API field). */
  readonly markPrice: string | null;
}

export interface BinanceFundingPage {
  readonly rates: readonly BinanceFundingRate[];
  readonly pageHash: string;
  readonly fetchedAtMs: number;
  readonly startTimeMs: number;
  readonly endTimeMs: number;
}

export interface BinanceFundingHistoryClientOptions {
  readonly httpClient?: PublicJsonHttpClient;
  readonly baseUrl?: string;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  /** Default pacing is about 97 calls per five minutes, leaving substantial headroom in the shared 500/5-minute IP request-weight bucket. */
  readonly minRequestIntervalMs?: number;
}

/**
 * Parses the public USDⓈ-M funding history endpoint.
 * Binance documents ascending response order, startTime + limit paging,
 * and a maximum of 1,000 rows. Special funding rows are rejected: this ledger
 * currently models one regular funding amount per settlement timestamp.
 */
export function parseBinanceFundingHistory(
  payload: unknown,
  symbol: string,
  startTimeMs: number,
  endTimeMs: number,
  fetchedAtMs: number
): BinanceFundingPage {
  if (!Array.isArray(payload)) throw new TypeError("Binance funding history response must be an array.");
  if (!/^[A-Z0-9]{2,30}$/u.test(symbol)) throw new TypeError("Invalid Binance USDⓈ-M symbol.");
  if (!Number.isSafeInteger(startTimeMs) || !Number.isSafeInteger(endTimeMs) ||
      startTimeMs < 0 || endTimeMs < startTimeMs || endTimeMs > fetchedAtMs ||
      !Number.isSafeInteger(fetchedAtMs) || fetchedAtMs < 0) {
    throw new RangeError("Invalid Binance funding-history request window.");
  }

  const byTime = new Map<number, BinanceFundingRate>();
  let previousTime: number | null = null;
  for (const [index, raw] of payload.entries()) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new TypeError("Binance funding row " + index + " must be an object.");
    }
    const row = raw as Record<string, unknown>;
    if (row.symbol !== symbol) throw new Error("Binance funding symbol mismatch at row " + index + ".");
    if (row.rateType !== undefined && row.rateType !== "Regular") {
      throw new Error("Binance funding rateType '" + String(row.rateType) + "' is unsupported; Special rates are not silently merged into regular funding.");
    }
    const rawTime = row.fundingTime;
    const fundingTimeMs = typeof rawTime === "number" ? rawTime :
      typeof rawTime === "string" && /^\d+$/u.test(rawTime) ? Number(rawTime) : NaN;
    if (!Number.isSafeInteger(fundingTimeMs) || fundingTimeMs < startTimeMs || fundingTimeMs > endTimeMs) {
      throw new RangeError("Invalid or out-of-request Binance fundingTime at row " + index + ".");
    }
    if (fundingTimeMs > fetchedAtMs) throw new RangeError("Binance funding history contains a future settlement timestamp.");
    if (previousTime !== null && fundingTimeMs < previousTime) {
      throw new Error("Binance funding history response is not in documented ascending timestamp order.");
    }
    previousTime = fundingTimeMs;

    if (typeof row.fundingRate !== "string" || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(row.fundingRate)) {
      throw new TypeError("Binance fundingRate must be a plain signed decimal string.");
    }
    let markPrice: string | null = null;
    if (row.markPrice !== undefined && row.markPrice !== null) {
      if (typeof row.markPrice !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(row.markPrice)) {
        throw new TypeError("Binance markPrice must be a plain non-negative decimal string.");
      }
      markPrice = dec(row.markPrice);
      if (decCmp(markPrice, "0") <= 0) throw new RangeError("Binance funding markPrice must be positive.");
    }
    const item = { symbol, fundingTimeMs, rate: dec(row.fundingRate), markPrice };
    const existing = byTime.get(fundingTimeMs);
    if (existing !== undefined && (existing.rate !== item.rate || existing.markPrice !== item.markPrice)) {
      throw new Error("Conflicting Binance funding rate or settlement mark price at timestamp " + fundingTimeMs + ".");
    }
    byTime.set(fundingTimeMs, item);
  }

  return {
    rates: [...byTime.values()],
    pageHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    fetchedAtMs,
    startTimeMs,
    endTimeMs
  };
}

/**
 * Public Binance USDⓈ-M funding history. Uses only /fapi/v1/fundingRate;
 * no credentials, account endpoints or trading methods are present.
 */
export class BinanceFundingHistoryClient {
  private readonly http: PublicJsonHttpClient;
  private readonly baseUrl: string;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly minRequestIntervalMs: number;
  private nextRequestAtMs = 0;

  public constructor(options: BinanceFundingHistoryClientOptions = {}) {
    this.http = options.httpClient ?? new PublicJsonHttpClient();
    this.baseUrl = options.baseUrl ?? "https://fapi.binance.com";
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
    this.minRequestIntervalMs = options.minRequestIntervalMs ?? 3_100;
    if (!Number.isSafeInteger(this.minRequestIntervalMs) || this.minRequestIntervalMs < 0) {
      throw new RangeError("minRequestIntervalMs must be a non-negative safe integer.");
    }
  }

  public async fetchPage(
    symbol: string,
    startTimeMs: number,
    endTimeMs: number,
    limit = 1_000
  ): Promise<BinanceFundingPage> {
    if (!/^[A-Z0-9]{2,30}$/u.test(symbol)) throw new TypeError("Invalid Binance USDⓈ-M symbol.");
    if (!Number.isSafeInteger(startTimeMs) || !Number.isSafeInteger(endTimeMs) ||
        startTimeMs < 0 || endTimeMs < startTimeMs) throw new RangeError("Invalid Binance funding-history time range.");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) throw new RangeError("Binance funding history limit must be 1..1000.");

    const wait = Math.max(0, this.nextRequestAtMs - this.now());
    if (wait > 0) await this.sleep(wait);
    this.nextRequestAtMs = this.now() + this.minRequestIntervalMs;

    const payload = await this.http.getJson(this.baseUrl, "/fapi/v1/fundingRate", {
      symbol,
      startTime: String(startTimeMs),
      endTime: String(endTimeMs),
      limit: String(limit)
    });
    const fetchedAtMs = this.now();
    return parseBinanceFundingHistory(payload, symbol, startTimeMs, endTimeMs, fetchedAtMs);
  }
}
