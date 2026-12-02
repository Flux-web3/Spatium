import { PublicRestError } from "./public-rest-error.js";

/**
 * Defence in depth for SPATIUM's no-credentials rule. Every REST request goes
 * through this guard: signed, USER_DATA, account, order, position and wallet
 * endpoints are refused before any network call, as are signature/API-key
 * parameters. Notably Binance USDⓈ-M `GET /fapi/v1/leverageBracket` is a
 * signed USER_DATA endpoint and is never called.
 */
export const PRIVATE_ENDPOINT_PATTERNS: readonly RegExp[] = [
  /^\/fapi\/v1\/leverageBracket$/iu,
  /^\/(api|fapi|dapi|papi)\/v\d+\/(account|balance|positionRisk|positionSide|order|openOrders|allOrders|myTrades|userTrades|income|commissionRate|apiTradingStatus|listenKey|leverage|marginType|positionMargin|rateLimit\/order)/iu,
  /^\/sapi\//iu,
  /^\/wapi\//iu,
  /^\/v5\/(account|asset|order|position|execution|user|spot-margin-trade|spot-cross-margin-trade|broker|lending|ins-loan|crypto-loan)\//iu,
  /^\/v5\/market\/risk-limit$/iu
];

const FORBIDDEN_QUERY_KEYS = ["signature", "apikey", "api_key", "timestamp", "recvwindow", "sign"];

export function assertPublicMarketDataRequest(url: URL): void {
  for (const pattern of PRIVATE_ENDPOINT_PATTERNS) {
    if (pattern.test(url.pathname)) {
      throw new PublicRestError({
        kind: "invalid_base_url",
        url: url.toString(),
        message: "Refused: " + url.pathname + " is a private, signed or rights-pending endpoint; SPATIUM calls public market-data endpoints only."
      });
    }
  }
  for (const key of url.searchParams.keys()) {
    if (FORBIDDEN_QUERY_KEYS.includes(key.toLowerCase())) {
      throw new PublicRestError({ kind: "invalid_base_url", url: url.origin + url.pathname, message: "Refused: credential/signature parameter '" + key + "' is never sent." });
    }
  }
}
