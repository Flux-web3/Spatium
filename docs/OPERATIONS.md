# VIE worker operations runbook

**Status:** Prepared, not deployed. No cloud resources have been created and no charges incurred. The selected direction is a Render Background Worker with managed PostgreSQL, subject to cost, region and data-source qualification.

## Safety defaults

- `VIE_MODE` defaults to `safe`: no exchange connection, no database write. The Docker image also sets `VIE_MODE=safe`.
- `VIE_MODE=research` requires `DATABASE_URL`, an explicit `VIE_DATABASE_SSL_MODE` and a valid schema. It contacts a provider only for candle series that the operator has enabled with an approved `klines` entitlement (none by default). It produces **SHADOW / SIMULATED** research records only.
- `VIE_MODE=ingest` additionally requires `DATABASE_URL`, an explicit `VIE_DATABASE_SSL_MODE`, a valid schema, the ingestion lease, and at least one mapping that the operator has individually moved to `active`.
- No exchange API keys exist or are accepted. All endpoints are public GET or public WebSocket. Non-official hosts are rejected unless `VIE_ALLOW_NON_OFFICIAL_ENDPOINTS=true`, which is refused in production ingestion.

## Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `VIE_MODE` | no | `safe` | `safe`, `ingest` or `research` |
| `DATABASE_URL` | ingest/admin | — | PostgreSQL URL (**secret**; inject at runtime) |
| `VIE_DATABASE_SSL_MODE` | with `DATABASE_URL` | — (must be explicit) | `verify-full` (recommended), `require` (encrypts without verifying the certificate), `disable` (local only) |
| `VIE_DATABASE_SSL_ROOT_CERT_PATH` | no | — | CA bundle for `verify-full` |
| `VIE_DB_MAX_CONNECTIONS` | no | 5 | Pool size (the lease uses one) |
| `VIE_LOG_LEVEL` | no | `info` | `debug`/`info`/`warn`/`error` |
| `VIE_HEALTH_PORT` / `VIE_HEALTH_HOST` | no | disabled / `127.0.0.1` | Read-only health endpoint |
| `VIE_HEALTH_LOG_INTERVAL_MS` | no | 60000 | Health snapshot log cadence |
| `VIE_FEED_STALE_AFTER_MS` | no | 60000 | No trade for this long → `feed_stale` |
| `VIE_METADATA_REFRESH_INTERVAL_MS` | no | 900000 | Metadata re-confirmation cadence |
| `VIE_METADATA_CACHE_TTL_MS` | no | 300000 | Metadata cache lifetime |
| `VIE_METADATA_MAX_AGE_FOR_ACTIVATION_MS` | no | 86400000 | Metadata must be this fresh to activate |
| `VIE_FINALIZE_GRACE_MS` | no | 15000 | Wait before labelling an uncovered window |
| `VIE_RECOVERY_WAIT_MS` | no | 120000 | Wait while a recovery is pending |
| `VIE_MAX_RECOVERY_AGE_MS` | no | 1800000 | Older checkpoints are recorded as unrecoverable downtime (max 47 h; Binance USDⓈ-M REST serves 48 h) |
| `VIE_PERSISTENCE_QUEUE_CAPACITY` | no | 5000 | Bounded commit queue |
| `VIE_DB_OUTAGE_FATAL_AFTER_MS` | no | 600000 | Exit for supervisor restart after this outage |
| `VIE_OPERATOR` | no | `owner` | Actor recorded in audit events |
| `VIE_ENVIRONMENT` | no | — | Set `production` in production |
| `VIE_*_REST_URL`, `VIE_*_WS_URL` | no | official endpoints | Overrides (validated) |
| `VIE_MIGRATIONS_DIR` | no | `db/migrations` | Migration location |
| `VIE_LIVE_VERIFICATION` | verify-live only | — | Must be `1` to run the live check |
| `VIE_CANDLE_POLL_INTERVAL_MS` | research | 60000 | Research cycle cadence (10 s – 1 h) |
| `VIE_FRESHNESS_GRACE_MS` | research | 120000 | A series whose newest stored candle is older than the last closed candle by more than this is `stale` |
| `VIE_S05_FORWARD_START` | research forward shadow | — (forward shadow off) | ISO-8601 start of forward-shadow evaluation; no signals are issued before it |
| `VIE_S05_CONFIG_PATH` | no | built-in `s05-v1` | JSON file of S05 configuration overrides (validated and hashed) |
| `VIE_FILL_LATENCY_MS` | no | 60000 | Decision-to-observable latency in the fill model |
| `VIE_COST_FEE_BPS`, `VIE_COST_HALF_SPREAD_BPS`, `VIE_COST_SLIPPAGE_BPS` | no (all or none) | — | Explicit cost assumptions. Without them, ledgers are gross-only (net = null), never zero-cost |
| `VIE_COST_LABEL` | no | `operator-declared assumption` | Cost source label stored with every simulation |
| `VIE_REPORTS_ENABLED` | no | `false` | Run one durable report-scheduler pass per research cycle |
| `VIE_BENCHMARK_POLICY_ID` | no | `vie-benchmark` | Official benchmark policy id (latest approved version in force per period; otherwise the canonical draft → `not_configured`) |

## Research mode (public OHLCV, S05 research, forward shadow)

Design and definitions: [RESEARCH-ENGINE.md](RESEARCH-ENGINE.md). Everything here is research or SHADOW / SIMULATED. Nothing places orders.

### Candle series

Rights first: see [MARKET-DATA-RIGHTS-REGISTER.md](MARKET-DATA-RIGHTS-REGISTER.md) and [REAL-DATA-QUALIFICATION.md](REAL-DATA-QUALIFICATION.md). **No source is approved today, so every step that contacts a provider refuses.** Bybit native Klines are the primary Bybit OHLCV source; trade-archive-derived candles are a distinct secondary reconciliation dataset, and funding history has a separate entitlement.

1. `candles:series --venue binance --product spot --symbol BTCUSDT --timeframe 1d [--purpose historical|forward]`. This creates a disabled `exchange_rest` series; historical backfill and forward collection are **separate series**. Use `--source local_import` for archive files (historical only), or `--source fixture` for tests.
2. Record the rights decision: `rights:operating-profile`, `rights:sync-register`, `rights:record-terms-review`, optionally `rights:record-clarification`, then `rights:decide --status approved` for the **klines · public_rest · matching purpose** entitlement (the database refuses an approval without reviewer, retrieved terms, review date, storage and purpose permission). `record-entitlement` can no longer record approvals.
3. `candles:enable --series-id <id> --entitlement-id <id> [--forward true]`. The database refuses unless the entitlement is approved, current and matches venue, product, dataset, channel, the series' purpose and the operating territory. `--forward true` (forward shadow) is accepted only on a forward series.
4. `candles:plan --series-id <id> --mode historical|forward` shows exactly what would be contacted, under which entitlement, and the refusal if any (no request sent).
5. `candles:backfill --series-id <id> --from <iso> --until <iso> [--max-pages n]` runs a resumable historical backfill (re-run the same command to resume from its checkpoint). This uses native exchange klines, including Bybit V5 `/v5/market/kline` (up to 1,000 rows/page). `candles:collect --series-id <id> --mode historical|forward` runs one bounded pass. The research worker polls **forward** series only. All collectors in a process share one rate pacer (`VIE_COLLECTOR_MIN_INTERVAL_MS`, default 1000, plus the Binance used-weight budget).
5a. `candles:import --series-id <id> --file <kline.csv>` loads a Binance kline archive into a `fixture` or rights-gated `local_import` series. For CryptoDataDownload, first create a provider-scoped series, e.g. `candles:series --venue binance --product spot --symbol BTCUSDT --timeframe 1d --source local_import --provider cryptodatadownload`; then import with `candles:import --series-id <id> --file <Binance_BTCUSDT_d.csv> --format cryptodatadownload --market spot`. For USDⓈ-M UM, use `--product linear_perpetual` and `--market um`. The market flag must match the series; COIN-M is excluded. The import prints the file SHA-256 and stores it in candle source provenance. Attach a matching provider entitlement with `candles:entitle-import` only after written rights review and `rights:decide`; `rights:sync-register` records pending states and never approves them. CDD is currently blocked for commercial use under its published non-commercial terms, and upstream exchange rights also require confirmation.
5aa. Authenticated CryptoDataDownload API historical backfill (Binance Spot/UM only): create a `local_import` series with `--provider cryptodatadownload` and attach only a matching, reviewed/approved CDD `archive_download` entitlement. Set `CDD_API_TOKEN` as a protected worker/operator environment secret (never a CLI flag, URL parameter, log field or committed file). Run `candles:cdd:backfill --series-id <id> --from 2021-01-06 --until 2026-11-30 --page-limit 2000`. The command checks the exact provider/venue/product/dataset/channel/purpose/territory/retention permissions before its first request; the database re-checks rights on every insert. It uses Token header auth, bounded retries and 1 request/second pacing for normal intervals (36 seconds between 1-minute OHLCV requests to respect the 100/hour cap), pages backward using `enddate`, and stores each response's SHA-256 in candle source provenance. A 100-page safety cap stops partial acquisition without claiming full coverage. The CDD API plan advertises a 'Personal commercial license', but this is not yet accepted as proof that SPATIUM's product/company use, derived results or retention are authorized; confirm scope and upstream Binance rights first. The API only covers Binance; a separately approved Bybit OHLCV source remains necessary for S05.
5b. `candles:vision:backfill --series-id <id> --from YYYY-MM-DD --until YYYY-MM-DD` downloads Binance monthly archives, verifies SHA-256 sidecars/ZIP CRC and imports only after matching klines/archive_download/private_historical_research approval.
5c. For a Bybit trade-archive reconciliation series, create a local import with `--provider bybit-public-trades`, attach its separately approved trades/archive_download/private_historical_research entitlement using `candles:entitle-import`, then run `candles:bybit-trades:backfill --series-id <id> --from YYYY-MM-DD --until YYYY-MM-DD [--max-days 366]`. These derived candles remain isolated from native Bybit Klines.
5d1. Binance USDⓈ-M funding history (separate from Bybit): first review and approve the exact **funding_history · public_rest · private_historical_research** B10 entitlement for the current operating territory. Create a series with `funding:series --venue binance --symbol BTCUSDT`, attach the approved B10 entitlement with `funding:entitle --series-id <id> --entitlement-id <id>`, then run `funding:binance:backfill --series-id <id> --from YYYY-MM-DD --until YYYY-MM-DD [--page-limit 1000] [--max-pages 5000]`. The importer pages in ascending time order, retains one week of observations before/after the request, uses conservative 3.1-second request pacing (~97 requests per five minutes), retains each response's positive settlement `markPrice` and rechecks the exact latest B10 entitlement before and after every page. Research infers the observed settlement cadence (no default 8h), requires continuous timestamps and boundary observations, rejects conflicts/missing provenance, and refuses `rateType=Special` rows until their accounting is implemented. Funding does **not** make Binance perpetual portfolio results eligible by itself: B9 margin tiers/liquidation remain excluded.
5d. Bybit funding history: approve **instrument_metadata · public_rest · private_historical_research** for the current territory, then run `funding:metadata:fetch --symbol BTCUSDT`. This fetches and stores the current Bybit linear `fundingInterval`/`launchTime` with the exact Y11 entitlement ID, response hash and timestamp. Separately approve **funding_history · public_rest · private_historical_research**, create the funding series with `funding:series --venue bybit --symbol BTCUSDT`, attach its Y6 entitlement with `funding:entitle --series-id <id> --entitlement-id <id>`, then run `funding:bybit:backfill --series-id <id> --from YYYY-MM-DD --until YYYY-MM-DD`. Both exact-scope entitlements are checked before provider contact. Backfill stores one interval before and after the requested range. `funding:status --series-id <id>` reports observed cadence distribution; `research:s05` additionally rechecks that the latest ≤7-day metadata snapshot was fetched under the latest Y11 entitlement, that its launch date predates the window, and that stored rates have complete boundaries, exact interval continuity, no conflicts and matching page provenance. A row count alone is never a qualification.
5e. `qualify:coverage --series-id <id>` (alias `snapshot:create`) stores the deterministic coverage report and data snapshot; `s05:readiness --series-id <id> --protocol config/s05-real-data-protocol.v1.json` reports S05 eligibility.
6. `candles:status [--series-id <id>]` shows candle count, first/last candle, missing-candle gaps, conflicts and the last collection outcome.
7. `candles:disable --series-id <id>` stops collection and forward evaluation immediately (next cycle).

### Research commands

- `baseline:compute --series-id <id> --at <iso> [--persist true]`: VIE-001 baseline for the candle opening at `--at`, computed under the PROPOSED, provisional policy `vie-baseline-v2-proposed-1`. `--persist` registers the policy and stores a hashed, append-only observation. A changed result under the same identity is refused.
- VIE-001 policy commands (no exchange access; nothing is approved):
  - `baseline:policy [--file <json>] [--register true]` validates and hashes a policy.
  - `baseline:compare [--out <file>]` runs offline on synthetic fixtures.
  - `baseline:coverage` and `baseline:replay --policy-version <v> [--persist true]` take `--series-id --from --to`, with a span of at most 31 days.
  - See [VIE-001-BASELINE-POLICY.md](VIE-001-BASELINE-POLICY.md).
- S05 research-readiness commands (research only; fixture results are labelled not evidence):
  - `research:s05:plan` writes nothing.
  - `research:s05:run --experiment <id> (--fixture cycles|whipsaw | --series-id <id>) [--persist true]`
  - `research:s05:compare --experiments <ids>`
  - `research:s05:report`
  - `research:s05:readiness [--offline true]`
  - The final out-of-sample experiment is one-shot and runs only on eligible real data. See [S05-RESEARCH-READINESS.md](S05-RESEARCH-READINESS.md).
- Regenerate or verify the committed research artifacts with `node scripts/generate-research-artifacts.mjs [--check]` (deterministic; offline).
- Real-data series (`exchange_rest` with real candles, `local_import`) require `--protocol config/s05-real-data-protocol.v1.json`: the frozen protocol's configuration, grid, fold lengths and selection cost scenario are used, windows ending after the validation end are refused, and `--final-oos true` (exactly the protocol OOS window) can run once per protocol and series. See [S05-REAL-DATA-PROTOCOL.md](S05-REAL-DATA-PROTOCOL.md).
- `research:s05 --series-id <id> --from <iso> --to <iso> (--fee-bps n --half-spread-bps n --slippage-bps n [--cost-label t] | --no-costs true) [--config <json>] [--split 0.6,0.2]`: persisted replay with a manifest and per-signal ledger. With `--split`, summaries are reported for the chronological train/validation/out-of-sample windows. `--no-costs true` produces gross-only results labelled as such.
- `research:walk-forward --series-id <id> --from <iso> --to <iso> --grid '<json array of config overrides>' --train-days n --test-days n [--min-train-trades 5] --fee-bps n --half-spread-bps n --slippage-bps n`: selection on each training window only, then evaluation on the next test window. Costs are mandatory.
- `research:report --run-key <key>`: manifest, summary and reconciled ledger totals for a stored run.
- `forward:run [--series-id <id>]`: one forward-shadow evaluation pass (the worker does this every cycle).

Every result carries its sample-size label. Fewer than 30 completed trades is `statistically_insufficient`; treat it as descriptive only.

### Worker

`VIE_MODE=research` runs non-overlapping cycles: incremental collection for enabled series → baseline observation (proposed v2 policy, provisional; 1d series report `unsupported_timeframe`) → S05 forward shadow (only with `VIE_S05_FORWARD_START`). Health components `candles:*`, `baseline:*`, `strategy:*`, `signals:*`, `ledger:*` and `research_cycle` appear in `health_snapshot` and `/status`. They distinguish data unavailable, stale, invalid, not ready, no signal and signal issued.

Alert on: `candles:*` failing or stale, rising missing-candle or conflict counts, `signals:*` processing failures (e.g. a refused conflicting replay after a historical backfill), and `research_cycle` failures.

## Performance reports and publication (VIE-004)

Design: [VIE-004-PORTFOLIO-REPORTING.md](VIE-004-PORTFOLIO-REPORTING.md). All output is SHADOW / SIMULATED. Nothing is scheduled, published or served unless an operator runs it.

### Benchmark policy

- `policy:draft` prints the canonical draft; every owner value is `null`.
- To approve, the owner fills **every** value and sets `status: "approved"`, `approval: {approvedBy, approvedAtMs}` and `effectiveFromMs` under a **new** `version`. Then run `policy:register --file <json>`. Versions are immutable.
- `policy:list` shows every version.
- Until an approved version is in force for a period, that period's portfolio is `not_configured` (no monetary figures).
- Test-only policies (`purpose: "test_only"`, `status: "test_fixture"`) are refused in production (`VIE_ENVIRONMENT=production`). They are accepted only through `--test-policy-file` outside production.

### Reports

- `reports:generate --kind month --label 2026-11 [--as-of <iso>] [--reason <text>]`: one period. Identical inputs return the existing snapshot; changed inputs create a new revision with the reason.
- `reports:schedule [--as-of <iso>] [--kinds month,year]`: one durable pass that creates jobs for every completed period since the first forward-shadow signal and runs them. It is safe to run repeatedly and concurrently (advisory lock + leases); failed jobs are retried on later passes up to 3 attempts.
- `reports:status [--status failed]`: job state and last errors.
- `reports:history --kind month --label 2026-11 [--policy id@version]`: revision lineage.
- `portfolio:reconcile --run-key <key>`: SQL reconciliation checks.
- `VIE_REPORTS_ENABLED=true` makes `VIE_MODE=research` run one scheduler pass per cycle (health component `reports`).

Alert on `reports` degraded, any `failed` job, or reconciliation failures.

### Publication

1. `publication:build --mode production|test_demo [--as-of <iso>]` writes a sanitized publication and makes it current; identical content is a no-op.
   - **Production refuses synthetic or imported data and test-only policies.** Data counts as exchange data only if every candle came from an official kline endpoint.
   - `test_demo` labels every record TEST / SYNTHETIC DATA.
2. Viewer access:
   - `viewer:grant --label <who> --days <1-365>` prints the token **once**; only its SHA-256 is stored.
   - `viewer:revoke --grant-id <id> --reason <text>` revokes it permanently.
   - `viewer:list` never shows tokens.
3. Reader database role, if the migration user lacked CREATEROLE (an administrator runs this once):
   ```sql
   CREATE ROLE vie_publication_reader NOLOGIN;
   GRANT USAGE ON SCHEMA vie_pub TO vie_publication_reader;
   GRANT SELECT ON vie_pub.v_signals, vie_pub.v_snapshots, vie_pub.v_methodology, vie_pub.v_status TO vie_publication_reader;
   GRANT EXECUTE ON FUNCTION vie_pub.viewer_token_valid(TEXT) TO vie_publication_reader;
   CREATE ROLE vie_publication_login LOGIN PASSWORD '<secret from the secret store>' IN ROLE vie_publication_reader;
   ```
4. Publication service (`node apps/publication/dist/main.js`). **Not deployed; enable only after the ADR-0009 decisions.**

| Variable | Default | Purpose |
|---|---|---|
| `VIE_PUBLICATION_ENABLED` | — (refuses to start) | Must be `true` |
| `VIE_PUBLICATION_DATABASE_URL` | — | Connection as the **reader login role** (secret) |
| `VIE_DATABASE_SSL_MODE` | — | `verify-full` required in production |
| `VIE_PUBLICATION_ENVIRONMENT` | `production` | `production`, `development` or `test` |
| `VIE_PUBLICATION_AUTH` | `database_viewer_grants` | `static_test_token` only outside production, with `VIE_PUBLICATION_TEST_TOKEN` (≥ 32 chars) |
| `VIE_PUBLICATION_HOST` / `VIE_PUBLICATION_PORT` | `127.0.0.1` / `8088` | Bind address |
| `VIE_PUBLICATION_RATE_LIMIT_PER_MINUTE` | 120 | Per client address |

The service exposes only GET/HEAD `/`, `/assets/*` and `/api/v1/*`. Put TLS termination in front of it.

### Database reset (disposable databases only)

`DROP SCHEMA vie_pub CASCADE; DROP SCHEMA vie CASCADE;`. Both schemas must go; migration 005's down script is lossy.

## Database provisioning (when approved)

1. Provision managed PostgreSQL 17 in the same region as the worker. Enable automated daily backups and point-in-time recovery if the plan offers it.
2. Create a dedicated application role (no superuser). Grant `CREATE` on the database for the first migration, or pre-create schema `vie` owned by the role. `gen_random_uuid()` is built into PostgreSQL 13+.
3. Store `DATABASE_URL` as a secret environment variable, never in the repository.
4. Run migrations explicitly, for example as Render's pre-deploy command: `node apps/worker/dist/admin.js migrate`. The worker **never** migrates implicitly. At startup it validates that the applied migrations exactly match the build (versions and SHA-256 checksums) and refuses to ingest otherwise.
5. Verify: `node apps/worker/dist/admin.js schema-status` returns `{"status":"ok"}`.

Down migrations are lossy and intended for disposable databases only.

## Backup and restoration requirements

Implemented framework and local restore evidence: see [VIE-002-OPERATIONAL-DURABILITY.md](VIE-002-OPERATIONAL-DURABILITY.md) §5–7. The requirements below remain the provider-side target.


- **Performance records:** `benchmark_policies`, `portfolio_*`, `report_snapshots`, `publication_runs` and `vie_pub.*` are append-only evidence; `report_jobs` and `viewer_access_grants` are operational state that must be backed up with them.
- **Research records:** `market_candles`, `candle_conflicts`, `research_runs`, `strategy_evaluations`, `signals`/`signal_events` and `signal_simulation_*` are append-only evidence. Losing forward-shadow records loses the forward track record, which cannot be regenerated after the fact without look-ahead.
- **What matters:** `vie.venue_instrument_mappings`, `provider_entitlements`, `instrument_metadata_snapshots` and `audit_events` (governance evidence); `market_aggregates_1m`, `ingestion_gaps` and `ingestion_checkpoints` (market history and its coverage). Losing aggregates loses history that public REST can only partially rebuild: Binance USDⓈ-M aggTrades covers 48 h, and Bybit recent-trade only the latest trades.
- **Minimum:** daily automated backups retained ≥ 7 days; point-in-time recovery where available.
- **Restore procedure:** stop the worker (or scale to 0). Restore into a new database and run `schema-status`. Point `DATABASE_URL` at it and start the worker. Windows after the restored checkpoint are re-derived where the source allows (Binance within `VIE_MAX_RECOVERY_AGE_MS`); the rest are recorded as unrecoverable downtime gaps, never as zero activity.
- **Restore test:** perform and record one test restore before declaring the system operational.

## Enabling ingestion for one instrument

All commands are `node apps/worker/dist/admin.js <command>` (or `npm run admin -- <command>`). Each step is transactional and audited.

1. `discover --venue binance --product spot --symbol BTCUSDT --mapping-version binance-spot-btcusdt-v1`. This fetches live public metadata and records a snapshot. It moves to `metadata_validated` only if the instrument is trading.
2. Collect quantity-unit evidence:
   - Binance Spot: official documentation (base-asset quantity) is accepted by the gate.
   - Binance USDⓈ-M, Bybit Spot, Bybit linear: run `VIE_LIVE_VERIFICATION=1 npm run verify:live -- --venue … --product … --symbol … --duration-seconds 600 --out report.json`. Review the trade-vs-kline reconciliation and store the report somewhere durable.
3. `verify-unit --mapping-id <id> --unit base_asset --evidence-kind trade_kline_reconciliation --evidence-uri <where the report is stored>`. Contract units require `--contract-size`; it is never inferred from the symbol.
4. Review the provider's data terms for the intended private research purpose and territory, then `record-entitlement --venue … --product … --terms-version … --status approved --territory <CC> --evidence-uri <rights record>`. API reachability is not evidence of rights.
5. `review-rights --mapping-id <id> --entitlement-id <id>`. The database rejects entitlements that are not approved, are expired, or are for another venue or product.
6. `approve --mapping-id <id>`
7. `refresh-metadata --mapping-id <id>`, if the last metadata check is older than 24 h.
8. `activate --mapping-id <id>`, then restart the worker with `VIE_MODE=ingest`. Activation takes effect at worker start.

## Disabling ingestion

- One instrument: `deactivate --mapping-id <id>`, then restart the worker.
- Emergency: `suspend --mapping-id <id> --reason "<text>"`. This is terminal for that mapping version; re-enabling requires a new version through discovery.
- Everything: set `VIE_MODE=safe`, or stop or scale the worker to 0. The worker drains queued commits on SIGTERM (up to 10 s).
- Automatic: the metadata refresh suspends a mapping when its contract changes, it stops trading or it is delisted. Its remaining windows are labelled `unverified_mapping`.

## Monitoring

- `health_snapshot` log lines (default every 60 s) and the optional `/status` endpoint.
- Alert on: `status=failing`, `database_unavailable`, `feed_unrecoverable`, `feed_stale` sustained, `persistence_backlog_high`, a rising `unrecoverableGaps` count, `metadata_*` problems, and the `fatal_condition` log event.

## Opt-in live verification (non-production)

`VIE_LIVE_VERIFICATION=1 npm run verify:live -- --venue binance --product spot --symbol BTCUSDT --duration-seconds 180 [--out file.json]`

**Rights-gated:** it needs `DATABASE_URL` and refuses before opening any connection unless the register holds a current approved `trades` · `private_forward_research` entitlement for the venue/product and (for Bybit) the API-terms written permission for data-integrity observation. Today it refuses for every source.

The command connects to the real public endpoints and runs the production pipeline with an in-memory sink. It performs **no database writes**, then compares fully covered windows with the exchange's own 1m klines. The output is evidence for owner review and does not approve or enable anything.

## Real-data qualification commands (non-production)

- `qualify:connectivity --venue <v> --product <p>`: refuses unless the register permits connectivity testing for that source (Bybit: written permission under API Terms §6.6). When permitted, run `scripts/qualify-region.sh --venue ... --product ... --location-label ... --location-kind owner_local|cloud_region --permitted-check <saved qualify:connectivity output>` **from the location being qualified** (owner machine, or a host in the proposed region). One GET of the public server-time endpoint; no retries; 403/418/429/451 stop and are recorded; never rerouted through VPNs, proxies, other regions or rotating IPs; no paid resource is created by SPATIUM.
- `qualify:benchmark`: API service benchmarking — refused without written permission and not implemented.
- `qualify:trades --file capture.jsonl [--klines-series-id <id> --capture-start <iso> --capture-end <iso>]`: offline trade-feed report and trade-to-kline reconciliation (differences reported, not forced to zero).
- `quality:daily --date YYYY-MM-DD`: stored, hashed daily data-quality report of SPATIUM's own pipeline (no approved thresholds; Bybit mappings not observed without written permission).
- `rights:revoke --entitlement-id <id> --reason <text>`: source disable — revokes and disables every series using it.

## VIE-002 operations (outbox, Telegram, retention, backups)

Full design and runbook: [VIE-002-OPERATIONAL-DURABILITY.md](VIE-002-OPERATIONAL-DURABILITY.md). Real Telegram delivery is **disabled**; nothing here sends a message unless the adapter is fully configured and `--execute true` is given.

- Outbox: `notifications:status`, `notifications:preview`, `notifications:drain` (dry run by default), `notifications:inspect --id`, `notifications:dead-letter`, `notifications:retry --id --note`, `notifications:resolve-unknown --id --resolution --note`, `notifications:reconcile`.
- Telegram: `telegram:status`, `telegram:validate-config` (never prints the token or chat IDs), `telegram:preview --type ...`, `telegram:test-adapter` (mock only).
- Retention: `retention:status`, `retention:register-draft`, `retention:register-policy --file`, `retention:approve --policy id@v --approver`, `retention:hold` / `retention:release-hold`, `retention:plan` / `retention:dry-run --policy id@v` (read-only), `retention:apply --policy --authorized-by --authorization-ref --archive-dir` (needs `SPATIUM_RETENTION_APPLY_ENABLED=true` and an approved policy), `retention:reconcile`.
- Backups: `backup:status`, `backup:list`, `backup:run`, `backup:schedule`, `backup:verify --backup-id`, `backup:restore-test --backup-id [--keep true]` (new disposable database only; needs `SPATIUM_RESTORE_ADMIN_DATABASE_URL`), `backup:reconcile`.
- Readiness: `ops:status`.

Backup configuration (all unset by default): `SPATIUM_BACKUP_DESTINATION_DIR`, `SPATIUM_BACKUP_KEY_REFERENCE` + `SPATIUM_BACKUP_KEY_<REF>` (32-byte base64, from the secret store), `SPATIUM_BACKUP_KEY_PROVIDER` (`environment`), `SPATIUM_BACKUP_PG_BIN_DIR` (client tools ≥ server major), `SPATIUM_BACKUP_SCHEDULE_ENABLED`, `SPATIUM_BACKUP_RETENTION_DAYS` (≥7), `SPATIUM_BACKUP_MAX_AGE_HOURS` (26). Production backups are refused in this build until a destination, KMS and backup image are approved. Thresholds: `SPATIUM_OUTBOX_BACKLOG_MAX`, `SPATIUM_DEAD_LETTER_MAX` (unset = not evaluated; no invented values).

## Release readiness (VIE-007)

`npm run admin -- vie:release:readiness` evaluates the nine release gates (rights, instruments, feed, research policy, historical/statistical validation, operations, bot and Mini App, security and entitlements, authorization).
- **Modes:** database mode uses one READ ONLY transaction; `--offline true` uses tracked config and the environment; `--fixture <partial|qualified>` uses labelled synthetic evidence that never passes.
- **Output:** use `--at <ISO UTC>` for reproducible output and `--output <file>` to write the JSON report (mode 0600).
- **Exit codes:** 0 = ready, 3 = evaluated but not ready, 1 = evaluation error.

The command never contacts exchanges or Telegram, publishes, enables payments or records an approval. See [VIE-007-RELEASE-READINESS.md](VIE-007-RELEASE-READINESS.md).

## Historical qualification (VIE-008)

`npm run admin -- vie:history:qualify --fixture <name>`, or `--price-manifest/--price-rows` with optional `--volume-manifest/--volume-rows` (VIE-001, 1h candles) and `--trades-manifest/--trades-rows` (VIE-006, trade-derived one-minute aggregates), assesses the datasets and the S05, VIE-001 and VIE-006 research on them against the proposed acceptance thresholds. Each manifest and rows file must be given as a pair; an absent volume or trades input is reported `missing`.
- **Validation:** manifests, rows, registers and thresholds are validated at runtime; malformed inputs are rejected or exit 1, never evaluated.
- **Acceptance:** `--acceptance <file>` is assessed against the report's `evidenceHash` and reported; it never qualifies a report (no trusted verifier exists).
- **Offline:** runs before configuration loading; reads tracked config and owner-supplied local files only; no network, database, Telegram or payments. It never collects data, and the one-shot final OOS is disabled in code (`finalOosExecutionEnabled: false`).
- **Output:** `--at <ISO UTC>` for reproducible output, `--format text|json|both`, `--output <file>` (mode 0600). A full fixture run takes about 20 seconds (the S05 matrix runs twice).
- **Exit codes:** 0 = qualified (unreachable in this build), 3 = not qualified, 1 = error.

See [VIE-008-HISTORICAL-QUALIFICATION.md](VIE-008-HISTORICAL-QUALIFICATION.md).

## SPATIUM product runtime (VIE-009)

Production is the only environment for now, on free hosting only: one Render Free web service (`render.yaml`) plus the Supabase Free project `spatium-prod`. Telegram updates arrive through the Supabase Edge Function `telegram-webhook`; the web service sleeps when idle and is woken by the database ([FREE-TIER-DEPLOYMENT.md](FREE-TIER-DEPLOYMENT.md)). Setup, owner registration and the runbook are in [TELEGRAM-SETUP.md](TELEGRAM-SETUP.md); database connections, secrets, migrations and backups are in [deploy/supabase/README.md](../deploy/supabase/README.md).

- **Database identities.** Migrations and backups run as the database owner from `.github/workflows/spatium-database.yml`. The runtime logs in as `spatium_app`, created by `node apps/worker/dist/admin.js product:login-role` (SCRAM verifier only). That role is a member of `vie_product_app`, with no access to `vie`. Startup refuses any other kind of role (`product_role_refused`, exit 3).
- **Release locks.** In production, payments, trials and billing are forced off until `SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED=true`. Publication flags are forced off until `SPATIUM_PUBLICATION_RIGHTS_APPROVED=true`. Only production-mode (exchange) publications are ever displayed.
- **Retention.** Runs in the database every hour (pg_cron `spatium-retention`), and also in the runtime sweep while awake. Processed Telegram updates: 14 days. Revoked or idle sessions: 7 days. Sent, skipped or dead outbox messages: 30 days. Personal data is removed on request with `erase-user`.
- **Single instance.** A session advisory lock guards the loops and the in-process rate limiter. Keep `numInstances: 1`.
- **Sleep and wake.** The Edge Function stores each update, then `vie_app.request_wake` asks pg_net to request the health URL (debounced 30 s). The pg_cron backstop `spatium-wake-backstop` repeats the request every minute only while `vie_app.due_work()` reports due updates or messages. Expired leases are reclaimed after a restart. `queue` shows the due work.
- **Operator CLI** (`node apps/product/dist/admin.js`). In production it runs only from the GitHub Actions workflow **SPATIUM admin** (`.github/workflows/spatium-admin.yml`, operator `gh-<GitHub user>`), because Render Free has no Shell. Writes need `SPATIUM_OPERATOR` and are audited:
  - `flags`;
  - `flag <id> on|off --reason`;
  - `user --telegram-id`;
  - `bootstrap-owner --telegram-id --reason`;
  - `role <userId> support|admin on|off --owner-telegram-id --reason`;
  - `erase-user --telegram-id --reason`;
  - `refund <orderId> --reason`;
  - `delivery`, `queue`, `sweep`, `fanout`;
  - `telegram status|preflight|webhook-set --confirm <bot>|webhook-remove --confirm <bot>`. With `SPATIUM_WEBHOOK_INTAKE=edge`, `webhook-set` registers the Edge Function URL, generates a new secret and stores only its hash, plus the wake URL.

  Exit codes: 0 done, 1 error, 2 usage, 3 refused or a failed check.

## Render notes for the VIE worker (not executed; not part of the SPATIUM free deployment)

- Service type: Background Worker. Docker image from this repository. Start command: default `CMD`.
- Pre-deploy command: `node apps/worker/dist/admin.js migrate`.
- Overlapping deploys are safe: the second instance waits on the ingestion lease.
- Region must be chosen after confirming that Binance and Bybit public endpoints are reachable and permitted from it. The exchanges block some jurisdictions (HTTP 403/451); the worker reports these as `unrecoverable`.
