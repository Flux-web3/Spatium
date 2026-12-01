# SPATIUM — Public Exchange Instrument Metadata REST Client

**Product:** SPATIUM, the independent trading-intelligence bot/platform. **Initial engine:** VIE (crypto Spot and linear perpetuals). **MAVI:** deferred until VIE passes its documented validation and operational-active gate. SPATIUM is separate from FortaFlow; future integration requires a separately approved, versioned interface.

**Status:** Implemented as a read-only public REST client on a feature branch. No live market-data subscriptions or automatic mapping approval are enabled.

## Scope

The client retrieves instrument information only:
- Binance Spot: `GET /api/v3/exchangeInfo?symbol={symbol}`
- Binance USDⓈ-M: `GET /fapi/v1/exchangeInfo` (full symbol catalogue; filter locally for the requested symbol)
- Bybit Spot: `GET /v5/market/instruments-info?category=spot&symbol={symbol}`
- Bybit linear: `GET /v5/market/instruments-info?category=linear&symbol={symbol}`

The client returns `InstrumentMetadataCandidate` objects only. The owner-reviewed `approveInstrumentMapping` gate remains a separate step.

## HTTP safety

- HTTPS origins only; URLs containing embedded credentials, path, query or fragment are rejected.
- The resolved request path must remain on the configured origin.
- Redirects are rejected.
- Only GET requests are exposed.
- No API-key, signature, account, order or withdrawal headers/methods are present.
- Request timeout defaults to 8 seconds.
- Maximum attempts defaults to 3, with bounded exponential delay.
- HTTP 408, 425, 429, 500, 502, 503 and 504 are retryable while budget remains.
- `Retry-After` is honored up to a configured safety cap.
- HTTP 418 is not retried; the client does not repeatedly hit a venue IP-ban response.
- Invalid JSON, permanent HTTP failures and exhausted network retries are surfaced as typed errors.

This is bounded retry behaviour, not a replacement for a shared venue rate limiter. Automatic refresh cadence, concurrency limits and caching remain future work.

## Endpoint-specific details

### Binance Spot

The official endpoint supports the `symbol` parameter and returns current symbol rules. The REST client requests only the named symbol. Exchange-info weight is relatively high, so a future refresh scheduler should cache results and refresh only when the mapping version/status needs to be revalidated.

### Binance USDⓈ-M

The official exchange information endpoint has no symbol parameter in its documented request shape. The client fetches the public catalogue once per method call and the parser selects exactly one requested symbol. The endpoint has a low documented request weight, but the full catalogue should still be cached by a future scheduler rather than fetched repeatedly per tick.

The parser accepts `contractType=PERPETUAL` only for VIE's initial linear-perpetual mapping. Dated futures and CM contracts remain outside scope.

### Bybit V5

The client passes both `category` and `symbol`. This avoids retrieving a large catalogue unnecessarily. Spot and linear categories remain distinct. The metadata API's linear catalogue supports pagination for broad listing queries, but this implementation uses a single-symbol query and does not implement catalogue pagination.

Bybit periodically adjusts certain order size limits. The candidate stores the observed values and does not assume they are permanent. A future mapping refresh must compare new metadata and require a new mapping version where semantically relevant fields change.

## Failure behaviour

- Network/timeout failures retry only within the configured attempt budget.
- Rate-limit responses respect Retry-After where it fits the safety cap.
- 418/IP-ban and permanent 4xx failures surface immediately.
- Non-JSON success payloads fail explicitly.
- A successful HTTP response with an exchange error body is still passed to the venue-specific parser, which validates the exchange-level return code.
- No candidate becomes approved automatically after a successful fetch.

## Verification

Unit tests use injected fetch/sleep functions; they do not call live exchange endpoints. They validate URL paths/query parameters, returned candidate types, bounded retry, Retry-After, non-retry of 418, HTTPS/credential/cross-origin rejection, and invalid JSON errors.

## Official references

- [Binance Spot Exchange Information](https://developers.binance.com/en/docs/catalog/core-trading-spot-trading/api/rest-api/general#exchange-information)
- [Binance USDⓈ-M Exchange Information](https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/market-data#exchange-information)
- [Bybit V5 Get Instruments Info](https://bybit-exchange.github.io/docs/v5/market/instrument)
- [Node.js 26 global objects and AbortSignal.timeout](https://nodejs.org/api/globals.html)

Live regional reachability and current exchange terms remain release gates; an HTTP parser test cannot establish either.
