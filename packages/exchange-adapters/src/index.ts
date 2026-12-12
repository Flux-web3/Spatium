export {
  parseBinanceAggregateTrade,
  parseBinanceRestAggregateTrades,
  BINANCE_AGGTRADE_REST_ADAPTER_VERSION,
  BINANCE_AGGTRADE_WS_ADAPTER_VERSION
} from "./binance/aggregate-trade.js";
export type { BinanceAggregateTradeParseContext } from "./binance/aggregate-trade.js";
export {
  parseBybitPublicTrade,
  parseBybitRecentTrades,
  BYBIT_PUBLIC_TRADE_WS_ADAPTER_VERSION,
  BYBIT_RECENT_TRADE_REST_ADAPTER_VERSION
} from "./bybit/public-trade.js";
export type { BybitPublicTradeParseContext } from "./bybit/public-trade.js";
export { TradePayloadError } from "./trade-payload-error.js";

export { parseBinanceSpotInstrument, parseBinanceUsdMPerpetualInstrument } from "./binance/instruments.js";
export { parseBybitInstrument } from "./bybit/instruments.js";
export { approveInstrumentMapping } from "./metadata/approve-instrument-mapping.js";
export { InstrumentMetadataError } from "./metadata/instrument-metadata-error.js";
export type { InstrumentMetadataCandidate, QuantityUnitApproval, ApprovedInstrumentMapping, QuantityUnitAssessment } from "./metadata/types.js";
export type { BybitInstrumentCategory } from "./bybit/instruments.js";

export { PublicJsonHttpClient, validatePublicHttpsBaseUrl } from "./public-json-http-client.js";
export type { PublicJsonHttpClientOptions, PublicHttpResponseInfo } from "./public-json-http-client.js";
export { retryAfterMilliseconds } from "./public-json-http-client.js";
export { PublicRestError } from "./public-rest-error.js";
export type { PublicRestErrorKind } from "./public-rest-error.js";
export { PublicInstrumentMetadataClient } from "./public-instrument-metadata-client.js";
export type { PublicInstrumentMetadataClientOptions, BybitLinearInstrumentMetadataSnapshot } from "./public-instrument-metadata-client.js";

export {
  PublicTradeHistoryClient,
  BINANCE_AGGTRADES_MAX_LIMIT,
  BYBIT_RECENT_TRADE_MAX_LIMIT
} from "./public-trade-history-client.js";
export type { PublicTradeHistoryClientOptions } from "./public-trade-history-client.js";
export { parseBinanceKlines, parseBybitKlines } from "./klines.js";
export type { ExchangeKline } from "./klines.js";
export {
  DEFAULT_STREAM_ENDPOINTS,
  BYBIT_MAX_ARGS_PER_SUBSCRIBE,
  BINANCE_MAX_STREAMS_PER_CONNECTION,
  buildStreamUrl,
  buildSubscribeMessages,
  buildApplicationPing,
  classifyInboundMessage,
  binanceStreamName,
  bybitTradeTopic,
  validateWssUrl,
  venueOfStream
} from "./stream/protocols.js";
export type {
  StreamKind,
  StreamEndpointConfig,
  OutboundSubscribeMessage,
  InboundStreamMessage
} from "./stream/protocols.js";
export { PublicCandleClient, CANDLE_PAGE_LIMIT, parseBinanceCandlePage, parseBybitCandlePage, parseBinanceKlineCsv } from "./candles.js";
export { parseCryptoDataDownloadCsv } from "./cryptodatadownload.js";
export type { CandlePage, CandleClientOptions } from "./candles.js";
export { parseBybitRiskLimits, RiskLimitPayloadError, BYBIT_RISK_LIMIT_SCHEMA_VERSION } from "./bybit/risk-limit.js";
export type { BybitRiskTier, BybitRiskLimitSet } from "./bybit/risk-limit.js";
export { assertPublicMarketDataRequest, PRIVATE_ENDPOINT_PATTERNS } from "./public-endpoint-guard.js";
export { PublicOrderBookClient, ORDERBOOK_ADAPTER_VERSION } from "./public-orderbook-client.js";
export type { PublicOrderBookClientOptions, PublicOrderBookSnapshot, PublicOrderBookLevel } from "./public-orderbook-client.js";

export { CryptoDataDownloadApiClient, parseCryptoDataDownloadApiResponse } from "./cryptodatadownload-api.js";
export type { CryptoDataDownloadApiClientOptions, CryptoDataDownloadPageRequest, CryptoDataDownloadPageResponse } from "./cryptodatadownload-api.js";

export { BinanceVisionArchiveClient } from "./binance-vision-archive.js";
export type { BinanceVisionArchive, BinanceVisionArchiveClientOptions } from "./binance-vision-archive.js";

export { BybitTradeArchiveClient, parseBybitTradeArchiveCsv } from "./bybit-trade-archive.js";
export type { BybitTradeArchiveOptions, BybitTradeArchiveReport } from "./bybit-trade-archive.js";
export { BybitFundingHistoryClient, parseBybitFundingHistory } from "./bybit-funding-history.js";
export type { BybitFundingRate, BybitFundingPage, BybitFundingHistoryClientOptions } from "./bybit-funding-history.js";

export { BinanceFundingHistoryClient, parseBinanceFundingHistory } from "./binance-funding-history.js";
export type { BinanceFundingRate, BinanceFundingPage, BinanceFundingHistoryClientOptions } from "./binance-funding-history.js";
