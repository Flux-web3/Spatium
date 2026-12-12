import { createHash } from "node:crypto";
import type { InstrumentMetadataCandidate } from "./metadata/types.js";
import { parseBinanceSpotInstrument, parseBinanceUsdMPerpetualInstrument } from "./binance/instruments.js";
import { parseBybitInstrument } from "./bybit/instruments.js";
import { PublicJsonHttpClient } from "./public-json-http-client.js";

export interface BybitLinearInstrumentMetadataSnapshot {
  readonly candidate: InstrumentMetadataCandidate;
  readonly sourceEndpoint: string;
  /** SHA-256 of the JSON-serialized API response payload, not raw HTTP bytes. */
  readonly payloadSha256: string;
}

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
   * Binance USDⓈ-M exchangeInfo has no symbol query parameter. The response
   * contains a symbols array; the parser selects exactly one requested symbol.
   */
  public async getBinanceUsdMPerpetualCandidate(symbol: string): Promise<InstrumentMetadataCandidate> {
    const payload = await this.http.getJson(
      this.binanceUsdMBaseUrl,
      "/fapi/v1/exchangeInfo"
    );
    return parseBinanceUsdMPerpetualInstrument(payload, symbol);
  }

  /**
   * Fetch the full public USDⓈ-M catalogue once. Callers (the metadata cache)
   * parse several symbols from one response instead of re-fetching per symbol.
   */
  public async getBinanceUsdMCatalogue(): Promise<unknown> {
    return this.http.getJson(this.binanceUsdMBaseUrl, "/fapi/v1/exchangeInfo");
  }

  /**
   * Binance Spot exchangeInfo accepts a JSON-array "symbols" parameter, so one
   * request covers every requested Spot symbol.
   */
  public async getBinanceSpotSymbols(symbols: readonly string[]): Promise<unknown> {
    if (symbols.length === 0) throw new RangeError("At least one symbol is required.");
    for (const symbol of symbols) {
      if (!/^[A-Z0-9]{2,30}$/u.test(symbol)) throw new TypeError("Unexpected Binance symbol format: " + symbol);
    }
    return this.http.getJson(this.binanceSpotBaseUrl, "/api/v3/exchangeInfo", {
      symbols: JSON.stringify([...new Set(symbols)].sort())
    });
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

  /** Fetch one Bybit linear instrument and retain a content hash of its response payload. */
  public async getBybitLinearPerpetualSnapshot(symbol: string): Promise<BybitLinearInstrumentMetadataSnapshot> {
    if (!/^[A-Z0-9]{2,30}$/u.test(symbol)) throw new RangeError("Invalid Bybit linear instrument symbol.");
    const payload = await this.http.getJson(
      this.bybitBaseUrl,
      "/v5/market/instruments-info",
      { category: "linear", symbol }
    );
    const candidate = parseBybitInstrument(payload, "linear", symbol);
    if (candidate.launchTimeMs === null || candidate.launchTimeMs === undefined ||
        candidate.fundingIntervalMinutes === null || candidate.fundingIntervalMinutes === undefined) {
      throw new Error("Bybit linear instrument response omitted launchTime or fundingInterval.");
    }
    const sourceEndpoint = this.bybitBaseUrl + "/v5/market/instruments-info?category=linear&symbol=" + encodeURIComponent(symbol);
    const payloadSha256 = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    return { candidate, sourceEndpoint, payloadSha256 };
  }
}
