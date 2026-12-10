import { PublicRestError } from "./public-rest-error.js";
import { PublicJsonHttpClient } from "./public-json-http-client.js";

export interface PublicOrderBookLevel {
  readonly price: string;
  readonly quantity: string;
}

export interface PublicOrderBookSnapshot {
  readonly venue: "binance" | "bybit";
  readonly productType: "spot" | "linear_perpetual";
  readonly symbol: string;
  readonly timestampMs: number;
  readonly sequence: string | null;
  readonly bids: readonly PublicOrderBookLevel[];
  readonly asks: readonly PublicOrderBookLevel[];
  readonly requestedLimit: number;
  readonly receivedAtMs: number;
  readonly adapterVersion: string;
}

export interface PublicOrderBookClientOptions {
  readonly httpClient: PublicJsonHttpClient;
  readonly binanceSpotBaseUrl: string;
  readonly binanceUsdMBaseUrl: string;
  readonly bybitBaseUrl: string;
  readonly now?: () => number;
}

export const ORDERBOOK_ADAPTER_VERSION = "spatium-public-orderbook-v1";

/** GET-only adapters for public L2 snapshots. No credentials, signatures or trading methods exist here. */
export class PublicOrderBookClient {
  private readonly http: PublicJsonHttpClient;
  private readonly spotUrl: string;
  private readonly futuresUrl: string;
  private readonly bybitUrl: string;
  private readonly now: () => number;

  public constructor(options: PublicOrderBookClientOptions) {
    this.http = options.httpClient;
    this.spotUrl = options.binanceSpotBaseUrl;
    this.futuresUrl = options.binanceUsdMBaseUrl;
    this.bybitUrl = options.bybitBaseUrl;
    this.now = options.now ?? Date.now;
  }

  public async getOrderBook(
    venue: "binance" | "bybit",
    productType: "spot" | "linear_perpetual",
    symbol: string,
    options: { readonly limit?: number } = {}
  ): Promise<PublicOrderBookSnapshot> {
    if (!/^[A-Z0-9]{2,26}USDT$/u.test(symbol)) throw new TypeError("symbol must be an uppercase USDT pair.");
    const limit = options.limit ?? (venue === "bybit" && productType === "spot" ? 50 : 100);
    const validLimits = venue === "binance"
      ? new Set([5, 10, 20, 50, 100, 500, 1000])
      : new Set([1, 50, 100, 200, 500, 1000]);
    if (!validLimits.has(limit)) throw new RangeError("Unsupported order-book limit for " + venue + ".");
    const receivedAtMs = this.now();

    if (venue === "binance") {
      const base = productType === "spot" ? this.spotUrl : this.futuresUrl;
      const path = productType === "spot" ? "/api/v3/depth" : "/fapi/v1/depth";
      const raw = await this.http.getJson(base, path, { symbol, limit: String(limit) });
      const value = record(raw, "Binance order book");
      const bids = levels(value["bids"], "Binance bids");
      const asks = levels(value["asks"], "Binance asks");
      const timestampMs = numericTime(value["E"] ?? value["T"]) ?? receivedAtMs;
      const sequence = value["lastUpdateId"] === undefined ? null : String(value["lastUpdateId"]);
      return { venue, productType, symbol, timestampMs, sequence, bids, asks, requestedLimit: limit, receivedAtMs, adapterVersion: ORDERBOOK_ADAPTER_VERSION };
    }

    const raw = await this.http.getJson(this.bybitUrl, "/v5/market/orderbook", {
      category: productType === "spot" ? "spot" : "linear",
      symbol,
      limit: String(limit)
    });
    const envelope = record(raw, "Bybit envelope");
    if (Number(envelope["retCode"]) !== 0) {
      throw new PublicRestError({
        kind: "http_status",
        url: this.bybitUrl + "/v5/market/orderbook",
        message: "Bybit order-book request failed: retCode=" + String(envelope["retCode"]) + " " + String(envelope["retMsg"] ?? "")
      });
    }
    const result = record(envelope["result"], "Bybit order-book result");
    const bids = levels(result["b"], "Bybit bids");
    const asks = levels(result["a"], "Bybit asks");
    const timestampMs = numericTime(result["ts"]) ?? receivedAtMs;
    const sequence = result["seq"] === undefined ? (result["u"] === undefined ? null : String(result["u"])) : String(result["seq"]);
    return { venue, productType, symbol, timestampMs, sequence, bids, asks, requestedLimit: limit, receivedAtMs, adapterVersion: ORDERBOOK_ADAPTER_VERSION };
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(label + " must be an object.");
  return value as Record<string, unknown>;
}

function levels(value: unknown, label: string): readonly PublicOrderBookLevel[] {
  if (!Array.isArray(value)) throw new TypeError(label + " must be an array.");
  return value.map((entry, index) => {
    if (!Array.isArray(entry) || entry.length < 2) throw new TypeError(label + "[" + index + "] must be a [price, quantity] tuple.");
    const price = String(entry[0]);
    const quantity = String(entry[1]);
    if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(price) || Number(price) <= 0 ||
        !/^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(quantity) || Number(quantity) <= 0) {
      throw new TypeError(label + "[" + index + "] contains an invalid decimal.");
    }
    return { price, quantity };
  });
}

function numericTime(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/u.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
