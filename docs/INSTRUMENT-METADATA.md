# SPATIUM — Exchange Instrument Metadata & Mapping Approval

**Product:** SPATIUM is an independent crypto-only market-intelligence and signal product. VIE is its Volume Intelligence Engine. The only supported asset classes are crypto Spot and linear perpetual markets; FX, metals, commodities, equities and other non-crypto markets are out of scope. SPATIUM is separate from FortaFlow.

**Status:** Deterministic metadata parsers and approval gate implemented on feature branch. No REST fetch loop or live exchange connection is active.

## Supported metadata payloads

- Binance Spot `GET /api/v3/exchangeInfo?symbol={symbol}`
- Binance USDⓈ-M Futures `GET /fapi/v1/exchangeInfo?symbol={symbol}`
- Bybit V5 `GET /v5/market/instruments-info?category={spot|linear}&symbol={symbol}`

The parsers accept one explicitly requested symbol. They do not silently choose the first symbol from a large exchange response.

## Fields retained

For each candidate:
- Venue, product type, venue symbol and canonical base/quote identifier.
- Base asset, quote asset and settlement/margin asset.
- Raw exchange status and a boolean indicating whether it is in the expected active/trading state.
- Contract type for derivatives.
- Price tick size.
- Source-quantity step, minimum and optional maximum.
- Quantity-unit assessment and the evidence needed before approval.

Decimals remain exact strings. The metadata parser does not convert exchange values to JavaScript Number.

## Venue-specific rules

### Binance Spot

- Requires a matching symbol, `baseAsset`, `quoteAsset`, `status`, `PRICE_FILTER.tickSize` and `LOT_SIZE.minQty/maxQty/stepSize`.
- Only `TRADING` is eligible for mapping approval.
- The official Spot glossary defines quantity as base-asset quantity; candidate assessment is `documented_base_asset`.
- Approval still requires a recorded evidence URI, review timestamp and mapping version.

### Binance USDⓈ-M

- Requires a matching symbol, `baseAsset`, `quoteAsset`, `marginAsset`, `status`, `contractType` and the price/lot filters.
- Only `PERPETUAL` is accepted by the VIE linear-perpetual parser; dated futures are not silently mapped as perpetuals.
- The settlement asset is taken from `marginAsset`.
- Quantity-unit assessment remains `cross_check_required`. A venue listing and LOT_SIZE step alone do not promote the source to an approved quantity mapping.

### Bybit V5

- Requires `retCode=0`, an exact `result.category` match and exactly one requested symbol.
- Spot and linear are parsed separately.
- Linear parser accepts `contractType=LinearPerpetual` only; inverse products are excluded.
- Settlement asset is `settleCoin` for linear; Spot has no settlement asset.
- Linear tick/quantity constraints are read from `priceFilter.tickSize` and `lotSizeFilter.qtyStep/minOrderQty/maxOrderQty/maxMktOrderQty`; `minNotionalValue` is retained as a notional constraint.
- Spot uses a different schema: `lotSizeFilter.basePrecision`, `quotePrecision`, `minOrderAmt`, `maxLimitOrderQty` and `maxMarketOrderQty`. Its `minOrderQty/maxOrderQty` fields are deprecated. The Spot candidate records precision and minimum quote amount, leaves a discrete `quantityStep` and quantity minimum null, and does not pretend Spot follows the linear lot-size schema.
- Quantity-unit assessment remains `cross_check_required`. The trade stream calls `v` “trade size”; before promotion, compare same-product trade-derived quantity against closed kline volume and quote turnover with complete time-window coverage.

## Mapping approval gate

Metadata discovery creates an `InstrumentMetadataCandidate`, not a `VenueInstrumentIdentity`. The candidate cannot be used by the trade parser until `approveInstrumentMapping` accepts explicit owner-reviewed evidence.

Approval requires:
- Active/trading instrument status.
- Non-empty evidence URI.
- Positive review timestamp.
- Non-empty, versioned mapping ID.
- Explicit source quantity unit.
- If source quantity is contracts, a strictly positive `contractSizeInBaseAsset`.
- If source quantity is already base-asset units, multiplier must be null.
- Candidates marked `cross_check_required` require evidence kind `trade_kline_reconciliation`.

A metadata update or contract change should produce a new mapping version. Do not mutate the meaning of an existing mapping ID after it has been used to create aggregates or signals.

## Current limitations

- This is parser/approval logic only; no REST client, paging scheduler, refresh cadence or persistence is implemented.
- Starting symbols and product availability must be confirmed from live metadata before they are placed in the allowlist.
- Bybit and Binance linear quantity semantics remain explicitly gated pending reconciliation fixtures from a representative live observation window.
- A currently active instrument may change status later; runtime refresh and invalidation are still to be implemented.
- No API keys are required for these public metadata endpoints. No order/account endpoints are used.

## Official references

- [Binance Spot glossary — baseAsset and quantity](https://developers.binance.com/en/docs/products/spot/faqs/spot_glossary)
- [Binance derivatives common definitions — PRICE_FILTER and LOT_SIZE](https://developers.binance.com/en/docs/products/derivatives-trading-options/common-definition)
- [Binance Spot REST API general information](https://developers.binance.com/en/docs/products/spot/rest-api)
- [Bybit V5 instrument information](https://bybit-exchange.github.io/docs/v5/market/instrument)
- [Bybit V5 kline units](https://bybit-exchange.github.io/docs/v5/market/kline)

The product mapping gate intentionally remains stricter than “the symbol exists on the exchange”.
