import type { TradeObservation, VenueInstrumentIdentity } from "@vie-mavi/domain";
import { parseBinanceRestAggregateTrades } from "./binance/aggregate-trade.js";
import { parseBybitRecentTrades } from "./bybit/public-trade.js";
import { parseBinanceKlines, parseBybitKlines, type ExchangeKline } from "./klines.js";
import { PublicJsonHttpClient } from "./public-json-http-client.js";

export interface PublicTradeHistoryClientOptions {
  readonly httpClient?: PublicJsonHttpClient;
  readonly binanceSpotBaseUrl?: string;
  readonly binanceUsdMBaseUrl?: string;
  readonly bybitBaseUrl?: string;
  readonly now?: () => number;
}

/** Binance documents a maximum of 1000 rows for aggTrades and klines. */
export const BINANCE_AGGTRADES_MAX_LIMIT = 1000;
/** Bybit recent-trade: Spot [1,60], other categories [1,1000]. */
export const BYBIT_RECENT_TRADE_MAX_LIMIT = { spot: 60, linear: 1000 } as const;

function boundedLimit(limit: number, max: number): string {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
    throw new RangeError("limit must be an integer in [1, " + max + "].");
  }
  return String(limit);
}

/**
 * Public, read-only trade-history endpoints used for bounded gap recovery
 * and for opt-in unit-reconciliation evidence. No authenticated endpoint.
 */
export class PublicTradeHistoryClient {
  private readonly http: PublicJsonHttpClient;
  private readonly binanceSpotBaseUrl: string;
  private readonly binanceUsdMBaseUrl: string;
  private readonly bybitBaseUrl: string;
  private readonly now: () => number;

  public constructor(options: PublicTradeHistoryClientOptions = {}) {
    this.http = options.httpClient ?? new PublicJsonHttpClient();
    this.binanceSpotBaseUrl = options.binanceSpotBaseUrl ?? "https://api.binance.com";
    this.binanceUsdMBaseUrl = options.binanceUsdMBaseUrl ?? "https://fapi.binance.com";
    this.bybitBaseUrl = options.bybitBaseUrl ?? "https://api.bybit.com";
    this.now = options.now ?? Date.now;
  }

  /**
   * GET /api/v3/aggTrades or /fapi/v1/aggTrades with fromId (inclusive).
   * USDⓈ-M only serves the past 48 hours; fromId is sent alone because the
   * connector documentation warns that combining it with a time range may time out.
   */
  public async getBinanceAggregateTradesFromId(
    identity: VenueInstrumentIdentity,
    fromId: bigint,
    limit: number
  ): Promise<readonly TradeObservation[]> {
    if (fromId < 0n) throw new RangeError("fromId must be non-negative.");
    const spot = identity.productType === "spot";
    const payload = await this.http.getJson(
      spot ? this.binanceSpotBaseUrl : this.binanceUsdMBaseUrl,
      spot ? "/api/v3/aggTrades" : "/fapi/v1/aggTrades",
      {
        symbol: identity.venueInstrumentId,
        fromId: fromId.toString(),
        limit: boundedLimit(limit, BINANCE_AGGTRADES_MAX_LIMIT)
      }
    );
    return parseBinanceRestAggregateTrades(payload, {
      identity,
      receivedAtMs: this.now(),
      requestedSymbol: identity.venueInstrumentId
    });
  }

  /** GET /v5/market/recent-trade — most recent trades only; no cursor. */
  public async getBybitRecentTrades(
    identity: VenueInstrumentIdentity,
    limit: number
  ): Promise<readonly TradeObservation[]> {
    const category = identity.productType === "spot" ? "spot" : "linear";
    const payload = await this.http.getJson(this.bybitBaseUrl, "/v5/market/recent-trade", {
      category,
      symbol: identity.venueInstrumentId,
      limit: boundedLimit(limit, BYBIT_RECENT_TRADE_MAX_LIMIT[category])
    });
    return parseBybitRecentTrades(payload, category, { identity, receivedAtMs: this.now() });
  }

  public async getOneMinuteKlines(
    venue: "binance" | "bybit",
    productType: "spot" | "linear_perpetual",
    symbol: string,
    startTimeMs: number,
    endTimeMs: number
  ): Promise<readonly ExchangeKline[]> {
    if (venue === "binance") {
      const spot = productType === "spot";
      const payload = await this.http.getJson(
        spot ? this.binanceSpotBaseUrl : this.binanceUsdMBaseUrl,
        spot ? "/api/v3/klines" : "/fapi/v1/klines",
        { symbol, interval: "1m", startTime: String(startTimeMs), endTime: String(endTimeMs), limit: "1000" }
      );
      return parseBinanceKlines(payload);
    }
    const category = productType === "spot" ? "spot" : "linear";
    const payload = await this.http.getJson(this.bybitBaseUrl, "/v5/market/kline", {
      category, symbol, interval: "1", start: String(startTimeMs), end: String(endTimeMs), limit: "1000"
    });
    return parseBybitKlines(payload, category, symbol);
  }
}
