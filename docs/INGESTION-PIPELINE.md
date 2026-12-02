# VIE read-only ingestion pipeline

**Status (2 December 2026):** Implemented, tested with mocked exchange feeds and PostgreSQL 17 integration tests, and merged into `main` via PR #7. **Not verified against live exchange connectivity, not deployed and not operationally active.** See [Implementation status](IMPLEMENTATION-STATUS.md).

```
public REST metadata ─▶ registry & approval gate ─▶ active mapping
                                                        │
public WebSocket ─▶ protocol classifier ─▶ trade parser ─▶ continuity model ─▶ 1m aggregator
        ▲                                                       │                  │
        └── reconnect / heartbeat / generation guard            ▼                  ▼
public REST trade history ─▶ bounded gap recovery ─────▶ coverage set     in-order finalization
                                                                                   │
                                              bounded persistence queue ◀──────────┘
                                                        │
                             one PostgreSQL transaction: aggregate + gaps + checkpoint
```

## Packages

| Package | Responsibility |
|---|---|
| `packages/domain` | Exact decimal arithmetic (add/subtract/multiply/compare), coverage states, one-minute aggregate contract, mapping lifecycle state machine |
| `packages/exchange-adapters` | Public HTTP client, metadata/trade-history/kline REST clients, trade/metadata/kline parsers, WebSocket protocol descriptors (pure) |
| `packages/ingestion` | Continuity models, aggregation engine, connection manager, metadata cache/refresh, runtime, health registry |
| `packages/persistence` | PostgreSQL pool, migration runner, schema validation, registry repository, transactional aggregate sink, ingestion lease |
| `apps/worker` | Config validation, structured logging, `ws` adapter, health endpoint, worker entry point, operator CLI, opt-in live verification |

One persistent worker process (modular monolith). No Kafka, Redis, ClickHouse or extra services.

## Exchange facts used (and their sources)

The documentation sites `developers.binance.com` and `bybit-exchange.github.io` were not reachable from the build environment. Facts were taken from official repositories instead and must be re-confirmed by the opt-in live verification command before activation.

| Fact | Value used | Source |
|---|---|---|
| Binance Spot stream base | `wss://stream.binance.com:9443`, combined `/stream?streams=<symbol>@aggTrade/...`, wrapper `{"stream","data"}` | `binance/binance-spot-api-docs` web-socket-streams.md |
| Binance Spot heartbeat/lifetime | Server ping every 20 s; client must pong (the `ws` library auto-replies); 24 h connection limit; `serverShutdown` event; 1024 streams/connection | same |
| Binance USDⓈ-M stream | `wss://fstream.binance.com`, aggTrade routed on the `market` URL path, 100 ms aggregation; insurance-fund and ADL trades are not aggregated; `st` field after CM migration | `binance/binance-connector-js` (generated from Binance's OpenAPI spec) |
| Binance aggTrades REST | Spot `GET /api/v3/aggTrades` (weight 4), USDⓈ-M `GET /fapi/v1/aggTrades` (weight 20, past 48 h only, use `fromId` alone); `fromId` inclusive; limit ≤ 1000 | spot rest-api.md; connector-js market-data-api |
| Binance rate limits | 429 → back off; 418 → IP ban; `Retry-After`; `X-MBX-USED-WEIGHT-1M` header | spot rest-api.md |
| Bybit public streams | `wss://stream.bybit.com/v5/public/{spot,linear}`; `{"op":"ping"}` every 20 s; pong as `op:"pong"` or `ret_msg:"pong"`; subscribe ack `{"op":"subscribe","success":bool,"req_id"}` | `bybit-exchange/pybit` |
| Bybit publicTrade | Topic `publicTrade.{symbol}`; up to 1024 trades/message; several messages may share one `seq`; optional `RPI`, `BT` | `bybit-exchange/docs` (master) |
| Bybit recent-trade REST | `GET /v5/market/recent-trade`; Spot limit ≤ 60, linear ≤ 1000; no cursor/time range; optional `isRPITrade`, `seq` | same |
| Bybit IP limits | 403 = IP ban (≈30 min); 600 requests / 5 s per IP | same, rate-limit page |

## Connection manager (`StreamConnection`)

- One connection per stream kind (`binance_spot`, `binance_usdm`, `bybit_spot`, `bybit_linear`) with the active symbols of that kind.
- **Exactly one socket at a time.** Every socket is bound to a generation; events from a superseded or torn-down socket are ignored. A failing socket typically emits both `error` and `close`: only the first is acted upon.
- Binance subscriptions are encoded in the URL, so a reconnect restores them exactly with no SUBSCRIBE messages (none of the 5 msg/s budget is used). Bybit subscriptions are sent in chunks of ≤ 10 topics and the connection is live only after every chunk is acknowledged.
- Heartbeat: Bybit application ping every 20 s, reconnect if no pong within 10 s. Binance protocol pings are auto-answered and count as liveness. An idle watchdog (Binance 240 s, Bybit 60 s; configurable) reconnects silent connections.
- Reconnect: exponential backoff with full jitter (base 1 s, cap 60 s); failure count resets after a connection stays live 60 s. `serverShutdown` reconnects immediately; Binance connections rotate proactively at 23 h 50 m.
- **Unrecoverable:** handshake HTTP 401/403/451 (region/IP block) or a rejected subscription. The connection stops retrying and health reports `unrecoverable`.
- A PostgreSQL advisory-lock **ingestion lease** ensures only one worker process consumes feeds; a second instance stays in standby. Losing the lease connection stops the worker.

## Continuity and gap recovery

Coverage is a set of event-time intervals inside which every public trade is known to have been observed. A window is `complete` only if it lies entirely inside the coverage.

### Binance: aggregate-ID chain (strong)

- Aggregate IDs increase with trade time per symbol. A live ID equal to previous + 1 proves adjacency and extends coverage up to that trade's time.
- An ID jump is **not assumed to be data loss** (USDⓈ-M excludes insurance-fund/ADL trades from aggTrade) and **not assumed to be harmless**: it opens a gap and triggers REST reconciliation `aggTrades?fromId=<last+1>` (pages of 1000, ≤ 20 pages by default). If REST returns the public sequence up to exactly the first post-gap live ID, the gap is proven filled/empty and the segments merge. Missing trades from REST are added to the aggregator; duplicates are ignored.
- REST that skips a live ID, errors, or exceeds the page budget → gap abandoned → affected windows finalize as `sequence_gap` and an `unrecoverable` gap record is written.
- Restart: the checkpoint stores the last aggregate ID durably accounted for; catch-up resumes from `lastId + 1` and is recorded as a `restart_catch_up` gap record.

### Bybit: connection liveness (weaker, documented)

Bybit trade IDs are UUIDs on linear and `seq` is a cross sequence shared by multiple messages, so missed trades cannot be detected from IDs. Coverage is derived from liveness on one ordered connection:

- After a confirmed subscription at local time S, coverage starts at `S + clockSkewTolerance` (1 s).
- Each frame/pong received at local time L extends coverage to `L − clockSkewTolerance − deliveryGrace` (1 s + 2 s).
- A disconnect ends coverage at the last proven point; resubscription opens a gap.
- Recovery: `recent-trade` is requested after the safety margin. Because it returns the latest N trades, it proves every trade later than its oldest trade. The gap is recovered only for the part after that oldest trade; any remainder is `unrecoverable` (Spot returns ≤ 60 trades, so most Spot gaps will not be recoverable).
- An unparseable trade frame or a local clock behind the exchange by more than the tolerance **withdraws** coverage around the event.
- This model depends on a synchronised host clock and on the delivery-grace assumption. These assumptions must be validated with live verification before Bybit mappings are activated.

## Aggregation (`MappingAggregator`, `WindowAccumulator`)

- Event-time one-minute windows `[start, start+60 s)` per mapping. A trade whose venue, product, symbol, quote asset or mapping version differs is rejected: series can never be merged.
- Deterministic: OHLC uses a total trade order (event time, then numeric ID, then `seq`, then lexical ID). The result is independent of arrival order (tested over all permutations of a fixture).
- Exact decimal sums; no JavaScript `Number` arithmetic on prices or quantities.
- Duplicates (same source ID) are ignored in open windows and recognised for the 10 most recent finalized windows.
- Late trades for a finalized window are queued as `late_event` markers: a stored `complete` row is downgraded to `incomplete` with `late_event_after_finalization`.
- RPI: Binance USDⓈ-M `q`/`nq` breakdown and Bybit per-trade `RPI` flag; buckets RPI / non-RPI / unclassified always sum exactly to total quote turnover; status `complete`, `partial` or `not_reported` (buckets NULL, never zero). Block trades (`BT`) use the same scheme.
- Taker-buy + taker-sell quote turnover reconciles exactly with total quote turnover (also a database constraint).
- Base quantity / quote turnover are null when the mapping cannot convert source quantity; such mappings cannot be approved anyway.

### Finalization and coverage states

Windows finalize strictly in order. A fully covered window finalizes immediately after coverage passes its end. Otherwise it waits `finalizeGraceMs` (15 s), or `recoveryWaitMs` (120 s) while an overlapping recovery is pending, and is then labelled:

| State | Meaning | DB quality |
|---|---|---|
| `complete` | Full proven coverage, no quality reason | `valid` |
| `degraded` | Full coverage but a quality reason (e.g. unconverted quantity) | `degraded` |
| `incomplete` | Partial coverage (started mid-window, feed disconnected, late event) | `degraded` |
| `stale` | Feed connected but continuity not proven before the deadline (no subsequent trade) | `degraded`, `is_fresh=false` |
| `sequence_gap` | A detected discontinuity was not recovered | `degraded`, `has_sequence_gap=true` |
| `unverified_mapping` | Mapping no longer active (e.g. suspended by metadata refresh) | `invalid` |
| `unavailable` | No coverage and no observed trade | `invalid`; trade count and all measurements **NULL** |

A measured zero (`trade_count = 0`, turnover `0`) exists only for a `complete` window. `unavailable` rows can never hold zeros (database constraint).

## Durability strategy

- Every finalized window is committed in **one transaction** with its gap records and the checkpoint (`last_finalized_window_end`, last source ID). The checkpoint can never advance past persisted work, and only monotonically.
- Health separates `lastMessageAtMs` (received) from `persistedThroughMs` (durably committed). Nothing in volatile memory is reported as processed.
- Replay is deterministic: an identical row is a no-op (`identical_replay`, exact NUMERIC comparison); an incomplete row may be upgraded by a complete reconstruction; any other difference raises `AggregateConflictError` and writes nothing. A new window behind the checkpoint raises `CheckpointRegressionError`.
- Restart: Binance resumes exactly from the checkpoint ID (REST catch-up). Bybit recovers only what `recent-trade` proves. A checkpoint older than `maxRecoveryAgeMs` (30 min) is recorded as an unrecoverable `worker_downtime_beyond_recovery_age` gap and aggregation restarts at the current minute.
- Open (unfinalized) windows are not persisted. This is safe: for Binance they are rebuilt from REST; for Bybit they become `incomplete`/`sequence_gap` unless recoverable.

### Why raw trades are not retained

Raw-trade retention is **not required for correctness** under this design. Binance replay comes from the exchange's own `fromId` history, and Bybit gaps are labelled honestly rather than reconstructed. The extra durability raw retention would buy is limited to Bybit windows open at crash time.

Illustrative cost (arithmetic, not measured exchange rates): at an assumed 200 bytes per row including index, every 1,000 trades/minute retained costs about 288 MB/day for one mapping. Twelve mappings at that rate would be about 3.5 GB/day, plus write amplification and vacuum load. Actual trade rates must be measured, for example with `verify:live`, before revisiting this decision ([ADR-0005](DECISIONS/0005-ingestion-runtime-and-durability.md)).

### Backpressure and database failure

- Finalized windows enter a bounded FIFO (default 5,000). At 90 % the runtime pauses ingestion: it closes exchange connections but keeps queued commits. It resumes at 50 % once the database is healthy. The pause is a normal gap and is recovered or labelled after resume.
- Commit failures retry with exponential backoff (cap 30 s). If the database stays unavailable for `VIE_DB_OUTAGE_FATAL_AFTER_MS` (10 min), the worker exits non-zero for supervisor restart and recovers from the durable checkpoint.
- An exception while processing a trade never escapes into the socket loop; it is logged and treated as an invalid message.

## Health and diagnostics

`HealthRegistry` reports process uptime, database status, ingestion enabled/paused, approved and active mappings, live connections, persistence backlog/failures and committed windows. Per mapping it reports subscription state, last message, last persisted watermark, stale flag, reconnects, recovered and unrecoverable gaps, invalid/duplicate/late counts, open windows, last window coverage and metadata status. Problems are listed explicitly (`feed_stale`, `database_unavailable`, `coverage_sequence_gap`, …).

Logs are JSON lines with correlation fields (`connectionId`, `generation`, `mappingId`, `commitId`). Credential-like keys and connection-string passwords are redacted.

The optional health endpoint (`VIE_HEALTH_PORT`) is **read-only** (GET `/healthz`, `/readyz`, `/status`), binds to 127.0.0.1 by default and exposes no write operation.

## Rights and real-data qualification (migration 006)

Trade mappings are **forward ingestion**: `rights_reviewed`/`approved`/`active` require a current approved `trades` · `public_websocket_and_rest` · `private_forward_research` entitlement matching venue, product and the operating territory (a historical-research approval is refused with `purpose_mismatch`). `verify:live` checks the register (and, for Bybit, the API-terms §6.6 written permission) before opening any connection. Every REST request passes `assertPublicMarketDataRequest`, which refuses signed/account/order endpoints (including Binance `GET /fapi/v1/leverageBracket`) and credential parameters before the network call. `qualify:trades` produces an offline per-instrument trade-feed report (Binance ID-chain gaps, Bybit shared sequences counted per trade, lag, aggressor/RPI/block provenance) and a trade-to-kline reconciliation that reports, not forces, differences. See [REAL-DATA-QUALIFICATION.md](REAL-DATA-QUALIFICATION.md) and [MARKET-DATA-RIGHTS-REGISTER.md](MARKET-DATA-RIGHTS-REGISTER.md).

## Tests

| Area | Tests |
|---|---|
| Aggregation | Exact fixture values, permutation independence, duplicates, RPI/block/aggressor reconciliation, missing ≠ zero, cross-series rejection, late events, strict order, bounded windows |
| Continuity | Interval arithmetic, Binance adjacency/gap/merge/inconsistent/paging/catch-up, Bybit liveness/margin/snapshot/taint |
| Connections | URL encoding, Bybit acks and chunking, heartbeat timeout, generation isolation, double error+close, 401/403/451/429 handling, idle/server shutdown/24 h rotation, stop |
| Runtime | Complete window path, REST gap recovery, unrecoverable gap, Bybit recovery and non-recovery, DB outage pause/resume, fatal escalation, restart reproducing identical aggregates, old checkpoint, duplicates/invalid/late |
| Metadata | Single catalogue fetch, Spot batching, TTL cache, error classification, change detection, weight governor |
| PostgreSQL 17 | Migration runner/checksums, full registry lifecycle and DB-level gates, exact NUMERIC round trip, idempotent replay, conflict, upgrade, rollback, checkpoint regression, unavailable-not-zero, late-event downgrade, restart/replay through the real sink, database unavailability, ingestion lease |

All of these use mocked exchange data. They do not prove live connectivity, real message rates, regional reachability or the Bybit liveness assumptions.
