import { createHash } from "node:crypto";
import type { ProductType, Venue } from "@vie-mavi/domain";
import {
  InstrumentMetadataError,
  parseBinanceSpotInstrument,
  parseBinanceUsdMPerpetualInstrument,
  PublicRestError,
  type InstrumentMetadataCandidate
} from "@vie-mavi/exchange-adapters";
import type { Clock } from "../util/clock.js";
import { silentLogger, type Logger } from "../util/logger.js";
import { Semaphore } from "../util/semaphore.js";

export interface MetadataFetcher {
  getBinanceSpotSymbols(symbols: readonly string[]): Promise<unknown>;
  getBinanceUsdMCatalogue(): Promise<unknown>;
  getBybitSpotCandidate(symbol: string): Promise<InstrumentMetadataCandidate>;
  getBybitLinearPerpetualCandidate(symbol: string): Promise<InstrumentMetadataCandidate>;
}

export interface MetadataRequest {
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly symbol: string;
}

export type MetadataErrorKind =
  | "not_listed"
  | "invalid_metadata"
  | "rate_limited_or_blocked"
  | "network"
  | "http_status"
  | "unknown";

export type MetadataResult =
  | {
      readonly status: "ok";
      readonly candidate: InstrumentMetadataCandidate;
      readonly fetchedAtMs: number;
      readonly fromCache: boolean;
      readonly fingerprint: string;
    }
  | {
      readonly status: "error";
      readonly errorKind: MetadataErrorKind;
      readonly message: string;
      readonly attemptedAtMs: number;
    };

export function metadataKey(request: MetadataRequest): string {
  return request.venue + ":" + request.productType + ":" + request.symbol;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

/** Stable SHA-256 fingerprint of every candidate field (exact decimal strings). */
export function candidateFingerprint(candidate: InstrumentMetadataCandidate): string {
  return createHash("sha256").update(canonicalJson(candidate)).digest("hex");
}

const CONTRACT_FIELDS = [
  "venue", "productType", "venueInstrumentId", "canonicalInstrumentId", "baseAsset", "quoteAsset",
  "settlementAsset", "contractType", "quantityUnitAssessment"
] as const;
const LIMIT_FIELDS = [
  "priceTickSize", "quantityStep", "minSourceQuantity", "maxSourceQuantity", "maxMarketSourceQuantity",
  "minQuoteOrderAmount", "basePrecision", "quotePrecision"
] as const;

export type MetadataChange =
  | { readonly kind: "unchanged" }
  | { readonly kind: "limits_changed"; readonly fields: readonly string[] }
  | { readonly kind: "status_changed"; readonly from: string; readonly to: string }
  | { readonly kind: "contract_changed"; readonly fields: readonly string[] };

/**
 * Compare stored and current metadata. Contract or status changes invalidate
 * the mapping version (fail closed); limit/precision changes are recorded as
 * a new metadata snapshot without changing quantity semantics.
 */
export function compareMetadata(
  previous: InstrumentMetadataCandidate,
  current: InstrumentMetadataCandidate
): MetadataChange {
  const contract = CONTRACT_FIELDS.filter(field => previous[field] !== current[field]);
  if (contract.length > 0) return { kind: "contract_changed", fields: contract };
  if (previous.isTrading !== current.isTrading || previous.exchangeStatus !== current.exchangeStatus) {
    return { kind: "status_changed", from: previous.exchangeStatus, to: current.exchangeStatus };
  }
  const limits = LIMIT_FIELDS.filter(field => previous[field] !== current[field]);
  if (limits.length > 0) return { kind: "limits_changed", fields: limits };
  return { kind: "unchanged" };
}

function classifyError(error: unknown): { kind: MetadataErrorKind; message: string } {
  if (error instanceof InstrumentMetadataError) {
    const notListed = /found 0/u.test(error.message);
    return { kind: notListed ? "not_listed" : "invalid_metadata", message: error.message };
  }
  if (error instanceof PublicRestError) {
    if (error.kind === "access_blocked" || error.kind === "circuit_open" || error.status === 429) {
      return { kind: "rate_limited_or_blocked", message: error.message };
    }
    if (error.kind === "network") return { kind: "network", message: error.message };
    if (error.kind === "invalid_json" || error.kind === "response_too_large") return { kind: "invalid_metadata", message: error.message };
    return { kind: "http_status", message: error.message };
  }
  return { kind: "unknown", message: error instanceof Error ? error.message : "unknown error" };
}

export interface InstrumentMetadataServiceOptions {
  readonly fetcher: MetadataFetcher;
  readonly clock: Clock;
  /** Cache lifetime; repeated calls within it never hit the exchange. */
  readonly cacheTtlMs?: number;
  readonly maxConcurrentRequests?: number;
  readonly logger?: Logger;
}

interface CacheEntry<T> {
  readonly value: T;
  readonly fetchedAtMs: number;
}

/**
 * Cached, concurrency-bounded instrument metadata retrieval.
 * - Binance USDⓈ-M: one catalogue fetch serves every symbol (no symbol filter exists).
 * - Binance Spot: one exchangeInfo?symbols=[...] request per refresh batch.
 * - Bybit: one category+symbol request per instrument.
 * Concurrent identical requests share one in-flight promise.
 */
export class InstrumentMetadataService {
  private readonly fetcher: MetadataFetcher;
  private readonly clock: Clock;
  private readonly ttlMs: number;
  private readonly semaphore: Semaphore;
  private readonly logger: Logger;
  private usdmCatalogue: CacheEntry<unknown> | null = null;
  private readonly candidates = new Map<string, CacheEntry<InstrumentMetadataCandidate>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private requestCount = 0;

  public constructor(options: InstrumentMetadataServiceOptions) {
    this.fetcher = options.fetcher;
    this.clock = options.clock;
    this.ttlMs = options.cacheTtlMs ?? 5 * 60_000;
    this.semaphore = new Semaphore(options.maxConcurrentRequests ?? 2);
    this.logger = (options.logger ?? silentLogger).child({ component: "metadata_service" });
  }

  /** Number of outbound metadata requests issued (for tests and diagnostics). */
  public get outboundRequests(): number {
    return this.requestCount;
  }

  public invalidate(): void {
    this.usdmCatalogue = null;
    this.candidates.clear();
  }

  public async getCandidates(requests: readonly MetadataRequest[]): Promise<ReadonlyMap<string, MetadataResult>> {
    const results = new Map<string, MetadataResult>();
    const now = this.clock.now();
    const pendingSpot: MetadataRequest[] = [];
    const tasks: Array<Promise<void>> = [];

    for (const request of requests) {
      const key = metadataKey(request);
      const cached = this.candidates.get(key);
      if (cached !== undefined && now - cached.fetchedAtMs < this.ttlMs) {
        results.set(key, ok(cached, true));
        continue;
      }
      if (request.venue === "binance" && request.productType === "spot") {
        pendingSpot.push(request);
        continue;
      }
      tasks.push(this.fetchOne(request).then(result => { results.set(key, result); }));
    }

    if (pendingSpot.length > 0) {
      tasks.push(this.fetchBinanceSpot(pendingSpot).then(batch => {
        for (const [key, result] of batch) results.set(key, result);
      }));
    }
    await Promise.all(tasks);
    return results;
  }

  private async singleFlight<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing !== undefined) return existing as Promise<T>;
    const promise = this.semaphore.run(() => {
      this.requestCount += 1;
      return task();
    }).finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  private async fetchBinanceSpot(requests: readonly MetadataRequest[]): Promise<Map<string, MetadataResult>> {
    const symbols = [...new Set(requests.map(request => request.symbol))].sort();
    const out = new Map<string, MetadataResult>();
    let payload: unknown;
    try {
      payload = await this.singleFlight("binance:spot:" + symbols.join(","), () => this.fetcher.getBinanceSpotSymbols(symbols));
    } catch (error) {
      for (const request of requests) out.set(metadataKey(request), this.failure(request, error));
      return out;
    }
    const fetchedAtMs = this.clock.now();
    for (const request of requests) {
      try {
        const candidate = parseBinanceSpotInstrument(payload, request.symbol);
        const entry = { value: candidate, fetchedAtMs };
        this.candidates.set(metadataKey(request), entry);
        out.set(metadataKey(request), ok(entry, false));
      } catch (error) {
        out.set(metadataKey(request), this.failure(request, error));
      }
    }
    return out;
  }

  private async fetchOne(request: MetadataRequest): Promise<MetadataResult> {
    const key = metadataKey(request);
    try {
      let candidate: InstrumentMetadataCandidate;
      if (request.venue === "binance") {
        const catalogue = await this.binanceUsdMCatalogue();
        candidate = parseBinanceUsdMPerpetualInstrument(catalogue.value, request.symbol);
        const entry = { value: candidate, fetchedAtMs: catalogue.fetchedAtMs };
        this.candidates.set(key, entry);
        return ok(entry, false);
      }
      candidate = await this.singleFlight(key, () => request.productType === "spot"
        ? this.fetcher.getBybitSpotCandidate(request.symbol)
        : this.fetcher.getBybitLinearPerpetualCandidate(request.symbol));
      const entry = { value: candidate, fetchedAtMs: this.clock.now() };
      this.candidates.set(key, entry);
      return ok(entry, false);
    } catch (error) {
      return this.failure(request, error);
    }
  }

  private async binanceUsdMCatalogue(): Promise<CacheEntry<unknown>> {
    const cached = this.usdmCatalogue;
    if (cached !== null && this.clock.now() - cached.fetchedAtMs < this.ttlMs) return cached;
    const value = await this.singleFlight("binance:usdm:catalogue", () => this.fetcher.getBinanceUsdMCatalogue());
    const entry = { value, fetchedAtMs: this.clock.now() };
    this.usdmCatalogue = entry;
    return entry;
  }

  private failure(request: MetadataRequest, error: unknown): MetadataResult {
    const classified = classifyError(error);
    this.logger.log("warn", "metadata_fetch_failed", { ...request, errorKind: classified.kind, message: classified.message });
    return { status: "error", errorKind: classified.kind, message: classified.message, attemptedAtMs: this.clock.now() };
  }
}

function ok(entry: CacheEntry<InstrumentMetadataCandidate>, fromCache: boolean): MetadataResult {
  return {
    status: "ok",
    candidate: entry.value,
    fetchedAtMs: entry.fetchedAtMs,
    fromCache,
    fingerprint: candidateFingerprint(entry.value)
  };
}

/**
 * Tracks Binance X-MBX-USED-WEIGHT-1M headers and reports how long to pause
 * before the next request so that usage stays under a safety fraction.
 */
export class RequestWeightGovernor {
  private readonly limits: ReadonlyMap<string, number>;
  private readonly safetyFraction: number;
  private readonly used = new Map<string, { weight: number; atMs: number }>();

  public constructor(limitsByOrigin: ReadonlyMap<string, number>, safetyFraction = 0.5) {
    this.limits = limitsByOrigin;
    this.safetyFraction = safetyFraction;
  }

  public observe(origin: string, headers: Headers, atMs: number): void {
    const value = headers.get("x-mbx-used-weight-1m");
    if (value === null || !/^\d+$/u.test(value)) return;
    this.used.set(origin, { weight: Number(value), atMs });
  }

  /** Milliseconds to wait before using the origin again (0 when within budget). */
  public delayMs(origin: string, nowMs: number): number {
    const limit = this.limits.get(origin);
    const usage = this.used.get(origin);
    if (limit === undefined || usage === undefined) return 0;
    const minuteStart = usage.atMs - (usage.atMs % 60_000);
    if (nowMs >= minuteStart + 60_000) return 0;
    return usage.weight >= limit * this.safetyFraction ? minuteStart + 60_000 - nowMs : 0;
  }
}
