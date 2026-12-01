# Exchange trade normalisation contract

**Status:** Parser implementation and deterministic fixture tests. WebSocket subscriptions and runtime connection management are not implemented yet.

## Scope

This module parses:
- Binance Spot / USDⓈ-M aggregate-trade event payloads (`<symbol>@aggTrade`).
- Bybit V5 public-trade payloads (`publicTrade.{symbol}`).

It does not open sockets, subscribe to symbols, fetch instruments, persist messages, reconcile sequence gaps, or emit signals.

## Binance aggregate trade

The parser requires `e`, `E`, `s`, `a`, `p`, `q`, `f`, `l`, `T` and `m`.

- `T` is the trade timestamp; `E` is the exchange event timestamp.
- `a` is the aggregate-trade ID and is used as the source event ID within the venue/product/instrument series.
- `q` is source quantity, not automatically assumed to be base quantity.
- `m` means buyer-is-maker. If true, buyer is passive and seller is the taker/aggressor. If false, buyer is the taker/aggressor.
- Aggregate trade data represents trades aggregated for a single taker order; it is not equivalent to a raw individual-trade stream.

The adapter records aggressor side as reconstructed from the documented buyer-is-maker flag, not as a separately named source aggressor field.

## Bybit V5 public trade

The parser requires:
- Envelope: `topic`, `type`, `ts`, `data`.
- Each trade: `T`, `s`, `S`, `v`, `p`, `i`, `seq`.

- `T` is the matched-trade timestamp; envelope `ts` is the exchange-generated message timestamp.
- `S` is the exchange-reported taker side: `Buy` or `Sell`.
- `i` is the trade ID and is the source event ID.
- `seq` is retained as metadata; it must not be used as the trade ID or a deduplication key. The documented stream can publish multiple messages sharing the same sequence.
- A message can batch multiple trades. The parser emits one normalized observation per data item and rejects more than 1,024 items.

## Quantity and turnover rules

Every instrument mapping must explicitly state whether the source quantity is:
- `base_asset`; or
- `contracts`.

If quantity is already in base-asset units, base quantity equals source quantity and quote turnover is calculated exactly as price × base quantity.

If quantity is in contracts, conversion is allowed only when a verified `contractSizeInBaseAsset` is present. Otherwise both normalized base quantity and quote turnover remain unavailable. No multiplier is inferred from the symbol.

Decimal multiplication uses BigInt coefficient/scale arithmetic. It does not use JavaScript Number. Division and arithmetic means are deliberately not implemented until the baseline precision/rounding policy is approved.

## Canonical output

Each observation preserves:
- venue/product/instrument mapping and mapping version;
- source event ID;
- trade time, exchange message time and local receive time;
- source quantity and its unit;
- normalized base quantity only when verified;
- exact quote turnover only when verified;
- aggressor side and how it was determined;
- source sequence where provided;
- adapter version.

The raw payload hash is currently null; raw-payload archival/replay policy is a separate storage and rights decision.

## Fail-closed behaviour

The parsers reject:
- wrong event type or topic;
- venue/instrument mapping mismatch;
- malformed or non-positive price/quantity;
- unsafe numeric timestamps/IDs/sequences;
- invalid side values;
- invalid aggregate-trade ID range.

An unknown contract multiplier does not invalidate the source trade; it simply leaves derived base quantity and quote turnover null. Downstream analytics must not reinterpret null as zero.

## Official references

- [Binance Spot WebSocket Streams — Aggregate Trade Streams](https://developers.binance.com/en/docs/products/spot/testnet/web-socket-streams#aggregate-trade-streams)
- [Binance USDⓈ-M Futures WebSocket Market Streams](https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams)
- [Bybit V5 Public Trade Stream](https://bybit-exchange.github.io/docs/v5/websocket/public/trade)

These parser contracts are based on the documented public event fields. Before live subscription work, verify the exact current endpoint, route, heartbeat, update cadence, subscription and rate-limit requirements for each product.
