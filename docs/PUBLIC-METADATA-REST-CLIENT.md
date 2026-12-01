# SPATIUM — Public Exchange Instrument Metadata REST Client

**Product:** SPATIUM is an independent crypto-only market-intelligence and signal product. VIE is its Volume Intelligence Engine. The only supported asset classes are crypto Spot and linear perpetual markets; FX, metals, commodities, equities and other non-crypto markets are out of scope. SPATIUM is separate from FortaFlow.

**Status:** Merged in PR #5 and extended in the ingestion build: response-size cap, typed body-read failures, full-jitter backoff, ban/access-block cooldown, rate-limit header observation, catalogue caching, trade-history and kline endpoints. Not verified against live exchange endpoints (unreachable from the build environment).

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

Additional safeguards added after review of PR #5:

- Response bodies are streamed with a hard cap (default 16 MiB; declared `content-length` above the cap is rejected without reading).
- A failure while reading the body (including a timeout after headers) is a typed `network` error and is retried within budget; previously it escaped as an untyped exception.
- Backoff uses full jitter (`uniform[0, min(cap, base·2^(n-1))]`).
- HTTP 418 (Binance IP ban) and 403 (Bybit IP ban / access denied) are `access_blocked`, are never retried, and place the origin in a cooldown (max of `Retry-After` and 30 min) during which requests fail fast with `circuit_open` without contacting the venue.
- An `onResponse` hook exposes status and headers so the worker can track `X-MBX-USED-WEIGHT-1M`.

Refresh cadence, caching and bounded concurrency are implemented by `InstrumentMetadataService` (see [INSTRUMENT-METADATA.md](INSTRUMENT-METADATA.md#metadata-refresh-implemented)).

## Endpoint-specific details

### Binance Spot

The official endpoint supports `symbol` and `symbols` (JSON array) parameters; weight is 20. The metadata service requests all Spot symbols of a refresh in one `symbols=[...]` call and caches the results.

### Binance USDⓈ-M

The official exchange information endpoint has no symbol parameter in its documented request shape. The client fetches the public catalogue once per method call and the parser selects exactly one requested symbol. The endpoint weight is 1 (connector documentation); the catalogue is still fetched once per refresh and cached, then parsed per symbol.

The parser accepts `contractType=PERPETUAL` only for VIE's initial linear-perpetual mapping. Dated futures and CM contracts remain outside scope.

### Bybit V5

The client passes both `category` and `symbol`. This avoids retrieving a large catalogue unnecessarily. Spot and linear categories remain distinct. The metadata API's linear catalogue supports pagination for broad listing queries, but this implementation uses a single-symbol query and does not implement catalogue pagination.

Bybit periodically adjusts certain order size limits. The candidate stores the observed values and does not assume they are permanent. A future mapping refresh must compare new metadata and require a new mapping version where semantically relevant fields change.

## Failure behaviour

- Network/timeout failures retry only within the configured attempt budget.
- Rate-limit responses respect Retry-After where it fits the safety cap.
- 418/403 bans and permanent 4xx failures surface immediately; bans open a cooldown.
- Non-JSON success payloads fail explicitly.
- A successful HTTP response with an exchange error body is still passed to the venue-specific parser, which validates the exchange-level return code.
- No candidate becomes approved automatically after a successful fetch.

## Verification

Unit tests use injected fetch/sleep/clock functions; they do not call live exchange endpoints. They validate URL paths/query parameters, returned candidate types, bounded jittered retry, Retry-After, non-retry and cooldown for 418/403, size caps, body-read failures, HTTPS/credential/cross-origin rejection, and invalid JSON errors.

Trade-history endpoints (gap recovery): Binance `GET /api/v3/aggTrades` and `GET /fapi/v1/aggTrades` with `fromId` only (USDⓈ-M serves 48 h; combining `fromId` with a time range may time out per connector docs), and Bybit `GET /v5/market/recent-trade` (Spot ≤ 60, linear ≤ 1000, no cursor). Kline endpoints (`/api/v3/klines`, `/fapi/v1/klines`, `/v5/market/kline`) are used only by the opt-in verification command.

## Official references

- [Binance Spot Exchange Information](https://developers.binance.com/en/docs/catalog/core-trading-spot-trading/api/rest-api/general#exchange-information)
- [Binance USDⓈ-M Exchange Information](https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/market-data#exchange-information)
- [Bybit V5 Get Instruments Info](https://bybit-exchange.github.io/docs/v5/market/instrument)
- [Node.js 26 global objects and AbortSignal.timeout](https://nodejs.org/api/globals.html)

Live regional reachability and current exchange terms remain release gates; an HTTP parser test cannot establish either.
