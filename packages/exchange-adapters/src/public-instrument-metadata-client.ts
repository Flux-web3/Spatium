import type { InstrumentMetadataCandidate } from "./metadata/types.js";
import {
  parseBinanceSpotInstrument,
  parseBinanceUsdMPerpetualInstrument
} from "./index.js";
import { parseBybitInstrument } from "./bybit/instruments.js";
import { PublicJsonHttpClient } from "./public-json-http-client.js";

export interface PublicInstrumentMetadataClientOptions {
  readonly httpClient?: PublicJsonHttpClient;
  readonly binanceSpotBaseUrl?: string;
  readonly binanceUsdMBaseUrl?: string;
  readonly bybitBaseUrl?: string;
}

/**
 * Reads only public exchange instrument-information endpoints.
 * Every method returns an unapproved candidate; no method creates an
 * ApprovedInstrumentMapping or opens a live trade-data stream.
 */
export class PublicInstrumentMetadataClient {
  private readonly http: PublicJsonHttpClient;
  private readonly binanceSpotBaseUrl: string;
  private readonly binanceUsdMBaseUrl: string;
  private readonly bybitBaseUrl: string;

  public constructor(options: PublicInstrumentMetadataClientOptions = {}) {
    this.http = options.httpClient ?? new PublicJsonHttpClient();
    this.binanceSpotBaseUrl = options.binanceSpotBaseUrl ?? "https://api.binance.com";
    this.binanceUsdMBaseUrl = options.binanceUsdMBaseUrl ?? "https://fapi.binance.com";
    this.bybitBaseUrl = options.bybitBaseUrl ?? "https://api.bybit.com";
  }

  public async getBinanceSpotCandidate(symbol: string): Promise<InstrumentMetadataCandidate> {
    const payload = await this.http.getJson(
      this.binanceSpotBaseUrl,
      "/api/v3/exchangeInfo",
      { symbol }
    );
    return parseBinanceSpotInstrument(payload, symbol);
  }

  /**
   * Binance USDⓈ-M exchangeInfo currently has no symbol query parameter.
   * The response contains a symbols array; the parser selects exactly one
   * matching symbol from the returned catalog.
   */
  public async getBinanceUsdMPerpetualCandidate(symbol: string): Promise<InstrumentMetadataCandidate> {
    const payload = await this.http.getJson(
      this.binanceUsdMBaseUrl,
      "/fapi/v1/exchangeInfo"
    );
    return parseBinanceUsdMPerpetualInstrument(payload, symbol);
  }

  public async getBybitSpotCandidate(symbol: string): Promise<InstrumentMetadataCandidate> {
    const payload = await this.http.getJson(
      this.bybitBaseUrl,
      "/v5/market/instruments-info",
      { category: "spot", symbol }
    );
    return parseBybitInstrument(payload, "spot", symbol);
  }

  public async getBybitLinearPerpetualCandidate(symbol: string): Promise<InstrumentMetadataCandidate> {
    const payload = await this.http.getJson(
      this.bybitBaseUrl,
      "/v5/market/instruments-info",
      { category: "linear", symbol }
    );
    return parseBybitInstrument(payload, "linear", symbol);
  }
}
