import { createHash } from "node:crypto";
import { dec } from "@vie-mavi/domain";
import { PublicJsonHttpClient, validatePublicHttpsBaseUrl } from "./public-json-http-client.js";

const BYBIT_BASE = "https://api.bybit.com";
const MAX_LIMIT = 200;

export interface BybitFundingRate {
  readonly symbol: string;
  readonly fundingTimeMs: number;
  readonly rate: string;
}
export interface BybitFundingPage {
  readonly rates: readonly BybitFundingRate[];
  readonly pageHash: string;
  readonly fetchedAtMs: number;
  readonly requestEndTimeMs: number;
}
export interface BybitFundingHistoryClientOptions {
  readonly httpClient?: PublicJsonHttpClient;
  readonly baseUrl?: string;
  readonly now?: () => number;
}

function integerText(value: unknown, field: string): number {
  if (typeof value !== "string" || !/^\\d+$/u.test(value)) throw new TypeError(field + " must be an unsigned integer string.");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new RangeError(field + " is outside the safe integer range.");
  return parsed;
}

export function parseBybitFundingHistory(payload: unknown, symbol: string, requestEndTimeMs: number, fetchedAtMs: number): BybitFundingPage {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new TypeError("Bybit funding response must be an object.");
  const envelope = payload as Record<string, unknown>;
  if (envelope.retCode !== 0) throw new Error("Bybit funding API returned retCode " + String(envelope.retCode) + ".");
  if (typeof envelope.result !== "object" || envelope.result === null || Array.isArray(envelope.result)) throw new TypeError("Bybit funding result must be an object.");
  const result = envelope.result as Record<string, unknown>;
  if (result.category !== "linear") throw new TypeError("Bybit funding category mismatch; expected linear.");
  if (!Array.isArray(result.list)) throw new TypeError("Bybit funding result.list must be an array.");
  const byTime = new Map<number, BybitFundingRate>();
  for (const [index, raw] of result.list.entries()) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new TypeError("Bybit funding row " + index + " must be an object.");
    const row = raw as Record<string, unknown>;
    if (row.symbol !== symbol) throw new Error("Bybit funding symbol mismatch at row " + index + ".");
    const fundingTimeMs = integerText(row.fundingRateTimestamp, "fundingRateTimestamp");
    if (fundingTimeMs > requestEndTimeMs) throw new Error("Bybit funding API returned a rate later than requested endTime.");
    if (fundingTimeMs > fetchedAtMs) throw new Error("Bybit funding API returned a future funding timestamp.");
    if (typeof row.fundingRate !== "string") throw new TypeError("fundingRate must be a decimal string.");
    const rate = dec(row.fundingRate);
    const item = { symbol, fundingTimeMs, rate };
    const previous = byTime.get(fundingTimeMs);
    if (previous !== undefined && previous.rate !== rate) throw new Error("Conflicting Bybit funding rates at timestamp " + fundingTimeMs + ".");
    byTime.set(fundingTimeMs, item);
  }
  const rates = [...byTime.values()].sort((a, b) => a.fundingTimeMs - b.fundingTimeMs);
  const pageHash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return { rates, pageHash, fetchedAtMs, requestEndTimeMs };
}

/**
 * Public Bybit V5 funding history. The endpoint returns at most 200 rows and
 * permits endTime-only pagination; startTime-only requests are invalid.
 */
export class BybitFundingHistoryClient {
  private readonly http: PublicJsonHttpClient;
  private readonly baseUrl: string;
  private readonly now: () => number;

  public constructor(options: BybitFundingHistoryClientOptions = {}) {
    this.http = options.httpClient ?? new PublicJsonHttpClient();
    this.baseUrl = validatePublicHttpsBaseUrl(options.baseUrl ?? BYBIT_BASE);
    this.now = options.now ?? Date.now;
  }

  public async fetchPage(symbol: string, endTimeMs: number, limit = MAX_LIMIT): Promise<BybitFundingPage> {
    if (!/^[A-Z0-9]{2,30}$/u.test(symbol)) throw new RangeError("Invalid Bybit funding symbol.");
    if (!Number.isSafeInteger(endTimeMs) || endTimeMs < 0) throw new RangeError("endTimeMs must be a non-negative safe integer.");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new RangeError("Funding page limit must be 1..200.");
    const payload = await this.http.getJson(this.baseUrl, "/v5/market/funding/history", {
      category: "linear", symbol, endTime: String(endTimeMs), limit: String(limit)
    });
    return parseBybitFundingHistory(payload, symbol, endTimeMs, this.now());
  }
}
