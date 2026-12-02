# SPATIUM — Exchange Trade Normalisation Contract

**Product:** SPATIUM is an independent crypto-only market-intelligence and signal product. VIE is its Volume Intelligence Engine. The only supported asset classes are crypto Spot and linear perpetual markets; FX, metals, commodities, equities and other non-crypto markets are out of scope. SPATIUM is separate from FortaFlow.

**Status:** Parsers are integrated into the ingestion runtime ([pipeline](INGESTION-PIPELINE.md)). REST parsers for gap recovery (`parseBinanceRestAggregateTrades`, `parseBybitRecentTrades`) share the same field semantics and carry distinct adapter versions (`binance-aggtrade-rest-v1`, `bybit-v5-recenttrade-rest-v1`). Live-feed behaviour is not yet verified.

## Scope

This module parses:
- Binance Spot / USDⓈ-M aggregate-trade event payloads (`<symbol>@aggTrade`).
- Bybit V5 public-trade payloads (`publicTrade.{symbol}`).

The parsers themselves do not open sockets or persist data; connection management, continuity, aggregation and persistence live in `packages/ingestion` and `packages/persistence`. No signals are emitted.

## Binance aggregate trade

The parser requires `e`, `E`, `s`, `a`, `p`, `q`, `f`, `l`, `T` and `m`.

- `T` is the trade timestamp; `E` is the exchange event timestamp.
- `a` is the aggregate-trade ID and is used as the source event ID within the venue/product/instrument series.
- `q` is source quantity, not automatically assumed to be base quantity.
- `m` means buyer-is-maker. If true, buyer is passive and seller is the taker/aggressor. If false, buyer is the taker/aggressor.
- Aggregate trade data represents trades aggregated for a single taker order; it is not equivalent to a raw individual-trade stream.
- The USDⓈ-M futures schema includes `nq`, the quantity excluding trades involving RPI orders. Futures `q` includes RPI activity; when `nq` is present, RPI source quantity is calculated exactly as `q - nq`. Spot does not document this field.
- On the USDⓈ-M stream, `st=1` identifies UM symbols and `st=2` identifies CM symbols after the documented migration. This adapter accepts only the UM value when `st` is present; CM remains outside scope.

The adapter records aggressor side as reconstructed from the documented buyer-is-maker flag, not as a separately named source aggressor field. A missing `nq` is not interpreted as zero RPI activity.

## Bybit V5 public trade

The parser requires:
- Envelope: `topic`, `type`, `ts`, `data`.
- Each trade: `T`, `s`, `S`, `v`, `p`, `i`, `seq`.

- `T` is the matched-trade timestamp; envelope `ts` is the exchange-generated message timestamp.
- `S` is the exchange-reported taker side: `Buy` or `Sell`.
- `i` is the trade ID and is the source event ID.
- `seq` is retained as metadata; it must not be used as the trade ID or a deduplication key. Multiple messages may share the same sequence.
- A message can batch multiple trades (up to 1,024); the parser emits one normalized observation per data item.
- `RPI` is an optional per-trade retail-price-improvement flag. `BT` is an optional block-trade flag. If either field is absent, its value remains unknown (`null)/not reported; it is never coerced to `false`.

The public-trade documentation describes `v` as trade size but does not explicitly state its unit there. VIE must verify the product-specific source quantity unit from the exact instrument mapping and reconcile trade-derived volume with Bybit's kline volume/turnover definitions before approving the mapping. Bybit documents USDT/USDC linear kline volume in base coin and turnover in quote coin; inverse contracts use different units and remain excluded.

## Quantity and turnover rules

Every instrument mapping must explicitly state whether the source quantity is:
- `base_asset`; or
- `contracts`.

If quantity is already in base-asset units, base quantity equals source quantity and quote turnover is calculated exactly as price × base quantity.

If quantity is in contracts, conversion is allowed only when a verified `contractSizeInBaseAsset` is present. Otherwise both normalized base quantity and quote turnover remain unavailable. No multiplier is inferred from the symbol.

Decimal multiplication and subtraction use BigInt coefficient/scale arithmetic. They do not use JavaScript Number. Division and arithmetic means are deliberately not implemented until the baseline precision/rounding policy is approved.

## RPI aggregation contract

An eventual one-minute trade aggregate must preserve three disjoint quote-turnover buckets:
- RPI-classified quote turnover.
- Non-RPI-classified quote turnover.
- Unclassified quote turnover when the source did not provide the flag/breakdown.

When classification is complete, the first two buckets sum exactly to total quote turnover. When classification is partial, all three buckets sum exactly to total quote turnover. When the source does not report RPI information, the three buckets remain `NULL` and status is `not_reported`; they must not be written as zero.

For Binance USDⓈ-M, `q` and `nq` provide an aggregate breakdown. For Bybit, each trade's `RPI` flag allows the aggregator to classify each trade; missing flags remain unclassified. The `BT` field is separately retained for block-trade analysis and must not be confused with aggressor side or RPI classification.

## Canonical output

Each observation preserves:
- venue/product/instrument mapping and mapping version;
- source event ID;
- trade time, exchange message time and local receive time;
- source quantity and its unit;
- normalized base quantity only when verified;
- exact quote turnover only when verified;
- aggressor side and how it was determined;
- RPI classification and optional block-trade flag;
- source sequence where provided;
- adapter version.

The raw payload hash is currently null; raw-payload archival/replay policy is a separate storage and rights decision.

## Fail-closed behaviour

The parsers reject:
- wrong event type or topic;
- venue/instrument mapping mismatch;
- malformed or non-positive price/quantity;
- unsafe numeric timestamps/IDs/sequences;
- invalid side values or malformed optional boolean flags;
- Binance `nq` greater than `q`;
- USDⓈ-M symbol type indicating CM.

An unknown contract multiplier does not invalidate the source trade; it simply leaves derived base quantity and quote turnover null. Downstream analytics must not reinterpret null as zero.

## Official references

- [Binance Spot WebSocket Streams — Aggregate Trade Streams](https://developers.binance.com/en/docs/products/spot/testnet/web-socket-streams#aggregate-trade-streams)
- [Binance USDⓈ-M Futures WebSocket Market Streams](https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams)
- [Binance USDⓈ-M changelog: nq field availability](https://developers.binance.me/en/docs/products/derivatives-trading-portfolio-margin/change-log)
- [Bybit V5 Public Trade Stream](https://bybit-exchange.github.io/docs/v5/websocket/public/trade)
- [Bybit V5 Kline API](https://bybit-exchange.github.io/docs/v5/market/kline)

Endpoint, heartbeat and subscription facts used by the runtime, with their sources, are listed in [INGESTION-PIPELINE.md](INGESTION-PIPELINE.md#exchange-facts-used-and-their-sources); they must be re-confirmed with the opt-in live verification command.

Bybit `recent-trade` REST rows expose `isRPITrade` (optional) and `isBlockTrade`; when absent they remain unclassified, exactly like the WebSocket `RPI`/`BT` fields.
