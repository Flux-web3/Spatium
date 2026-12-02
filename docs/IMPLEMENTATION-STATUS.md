# SPATIUM implementation status

**Product:** SPATIUM is an independent crypto-only market-intelligence and signal product. VIE is its Volume Intelligence Engine. The only supported asset classes are crypto Spot and linear perpetual markets; FX, metals, commodities, equities and other non-crypto markets are out of scope. SPATIUM is separate from FortaFlow. The repository name and technical identifiers (`VIE-MAVI`, `@vie-mavi/*`, schema `vie`) are kept for compatibility only.

**Merged vs unmerged:** only documentation, instrument-metadata parsers (PR #4) and the public metadata REST client (PR #5) are on `main` (`65d56e599aeeebf5c36510dfeb5ab26af681fe45`). **Every engine feature below lives on unmerged, stacked PR branches** and is not on `main`, not deployed and not operationally active.

## Branch stack (reconciled with main on 2026-12-01)

| PR | Branch → base | Content | Reconciled head | CI on reconciled head |
|---|---|---|---|---|
| #7 | `ccr-ede86787-r7nszy` → `main` | Read-only ingestion pipeline | `dae146e` (merge of main `65d56e5`) | run [46742542727](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46742542727) success — 94 unit, 8 integration |
| #10 | `feat/vie-core-research-engine-v1` → #7 | Core research engine | `8054769` | run [46742983637](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46742983637) success — 135 unit, 19 integration |
| #11 | `feat/vie-v004-portfolio-reporting-v1` → #10 | Constrained portfolio, reports, publication | `363a98f` | run [46742991975](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46742991975) success — 178 unit, 27 integration |
| #14 | `feat/spatium-real-data-qualification-v1` → #11 | Market-data rights, real-data qualification framework | `0127be4` | run [46748073812](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46748073812) success — 196 unit, 27 integration |
| new | `feat/spatium-vie002-operational-durability-v1` → #14 | VIE-002 outbox, Telegram (disabled), retention, backups, restore verification | see its PR | see its PR |
| #9 | docs → `main` | Older documentation audit | not reconciled (stale; see below) | — |

Reconciliation used normal merge commits only (no force-push, no history rewrite, `main` untouched). Decision records were renumbered because `main` added ADR-0004 (crypto-only boundary): ingestion runtime → ADR-0005, typed lifecycle → ADR-0006, slot baseline → ADR-0007, benchmark portfolio → ADR-0008, publication layer → ADR-0009; real-data qualification is ADR-0010.

**PR #9** (documentation-only) predates the stack and still describes MAVI gating and "not implemented" states that the stack supersedes. Its unique, still-current content is ported here: the [extended strategy-candidate evidence register](https://app.notion.com/p/4291ae148ede81b89563ddadf337f3ca) (research only; nothing approved), the [signal monitoring, simulation and performance-analytics design](https://app.notion.com/p/4291ae148ede815a9bdad22311eb8a02), the principle that bot-generated shadow results stay separate from any user paper activity and any future live results, and the PR #4 CI evidence (run [46622716604](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46622716604) success on the PR #4 merge). PR #9 is left open for the owner to close or update.

## VIE-002 operational durability (branch `feat/spatium-vie002-operational-durability-v1`)

Details: [VIE-002-OPERATIONAL-DURABILITY.md](VIE-002-OPERATIONAL-DURABILITY.md), [ADR-0011](DECISIONS/0011-transactional-outbox-and-telegram-delivery.md), [ADR-0012](DECISIONS/0012-retention-backup-encryption-and-restore-verification.md).

| Area | Implemented | Tested locally | Owner-approved / configured | Operationally verified |
|---|---|---|---|---|
| Transactional outbox (atomic with signal events), typed lifecycle, leases, retries, dead-letter, `delivery_unknown` resolution | yes | yes (PG 17; concurrency, restart, mock delivery) | n/a | **no** (not deployed) |
| Telegram send-only adapter + templates | yes | yes (mocked HTTP; no network) | **no** — no token/recipient; real delivery disabled | **no** (no message sent) |
| Durable alert deduplication + subsystem readiness | yes | yes | thresholds not approved | no |
| Rights-aware retention (classes, policies, holds, plan, dry-run, authorised archive-then-delete, reconcile) | yes | yes | **no** — every period is an open decision (draft policy) | no |
| Encrypted backups (AES-256-GCM, manifests, durable single job, schedule disabled by default) | yes | yes (local destination, ephemeral keys) | **no** — no destination/KMS/provider; production refused | **no** |
| Restore verification into a fresh database (full reconciliation) | yes | yes (local; 1,640-row fixture: backup 480 ms, restore+verify 777 ms; repeated after restart) | RPO/RTO proposed only | **no** managed-provider verification |

## Real-data qualification (branch `feat/spatium-real-data-qualification-v1`)

Details: [REAL-DATA-QUALIFICATION.md](REAL-DATA-QUALIFICATION.md), [MARKET-DATA-RIGHTS-REGISTER.md](MARKET-DATA-RIGHTS-REGISTER.md), [S05-REAL-DATA-PROTOCOL.md](S05-REAL-DATA-PROTOCOL.md), [ADR-0010](DECISIONS/0010-market-data-rights-and-real-data-qualification.md).

| Area | Implemented | Tested locally | Rights-approved | Real-data verified | Active |
|---|---|---|---|---|---|
| Endpoint-level rights register (16 sources) + granular DB rights gate (migration 006) | yes | yes (PG 17 smoke + integration) | **no source approved** | n/a | no |
| Provider activity policy (Bybit §6.6 monitoring/benchmark refusal) | yes | yes | n/a | n/a | n/a |
| Resumable, paced, checkpointed historical backfill with fetch evidence | yes | yes (offline) | **no** | **no** | no |
| Deterministic coverage reports and data snapshots | yes | yes | n/a | **no** (no real series) | no |
| Trade-feed qualification report + trade-to-kline reconciliation | yes (offline) | yes | **no** | **no** | no |
| Connectivity qualification (CLI gate + `scripts/qualify-region.sh`) | yes | gate tested; script syntax-checked | **no** | **unverified** at owner location and cloud region | no |
| Daily forward data-quality report | yes | built; observation needs approved sources | **no** | **no** | no |
| Bybit risk-limit validator; semantics-gated margin tables | yes (offline) | yes | **no** | **no** | no |
| Frozen S05 real-data protocol and gates | yes | yes | n/a | **no eligible series** | no |


## Documentation boundary on main

The product boundary is crypto Spot and linear perpetual markets only ([ADR-0004](DECISIONS/0004-spatium-crypto-only-boundary.md)). PR [#12](https://github.com/Flux-web3/VIE-MAVI/pull/12) established it (merged at `72c164130549de5493b8d980f6aad7ddb5d8a94b`, Actions run [46695660811](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46695660811) passed); PR #13 removed stale multi-asset status (`65d56e5`).

**Snapshot:** 1 December 2026
**Repository:** [Flux-web3/VIE-MAVI](https://github.com/Flux-web3/VIE-MAVI)
**Main before this build:** `9d3933cd050576a3575516637165d213bcf750d5` (PR #5 merged; CI run [46623498931](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46623498931) success)

Status labels used: **designed** · **implemented** (code exists) · **tested locally** (automated tests passed in the development environment) · **passed CI** · **merged** · **verified live** (checked against real exchange endpoints or real history) · **deployed** · **operationally active** · **approved** (owner decision recorded).

## VIE core research engine v1 (branch `feat/vie-core-research-engine-v1`, stacked on PR #7)

Not merged, not deployed, not run on real exchange data, not operationally verified, not approved. Details: [RESEARCH-ENGINE.md](RESEARCH-ENGINE.md), [ADR-0006](DECISIONS/0006-typed-signal-lifecycle.md), [ADR-0007](DECISIONS/0007-slot-aligned-volume-baseline.md).

| Area | Designed | Implemented | Tested locally | Passed CI | Merged | Verified live / real data | Approved |
|---|---|---|---|---|---|---|---|
| VIE-005 typed append-only lifecycle (immutable issuance, stop adjustments, typed exits, `exited`, replay, DB triggers/CHECKs) | yes | yes | yes (domain + PG 17) | yes | no | n/a | no (owner review) |
| Public OHLCV candle store (validation, idempotency, conflicts, gaps, provenance) | yes | yes | yes (PG 17) | yes | no | **no** | n/a |
| Rights-gated REST candle collector (Binance/Bybit), archive CSV import | yes | yes | yes (mocked HTTP) | yes | no | **no** (exchange hosts blocked; no klines entitlement) | **no** (no rights recorded) |
| VIE-001 slot-aligned baseline + RVOL observability | yes | yes (provisional parameters) | yes | yes | no | **no** | **no** (issue #1 open) |
| VIE-S05 Donchian ensemble (1d primary, 4h variant; BTC/ETH/SOL; long-only) | yes | yes (engineering defaults) | yes (fixtures) | yes | no | **no** (no real history evaluated) | **no** (research candidate) |
| Deterministic replay, next-open fill model, explicit costs, funding/leverage handling | yes | yes | yes | yes | no | **no** | no |
| Chronological split and walk-forward (train-only selection) | yes | yes | yes (fixtures + PG 17) | yes | no | **no** | no |
| VIE-004 per-signal shadow ledger + metrics (gross/net, realized/unrealized, MFE/MAE, sample labels) | yes | yes (foundation) | yes | yes | no | **no** | no |
| Constrained benchmark portfolio, period report snapshots, published dashboard | yes | yes — on PR #11 (stacked), see [VIE-004-PORTFOLIO-REPORTING.md](VIE-004-PORTFOLIO-REPORTING.md) | yes | yes (PR #11 CI) | no | no | open owner decisions |
| Research worker mode, forward shadow, component health, operator CLI | yes | yes | yes (PG 17, fixture series) | yes | no | **no** | no |
| S01 matched-ablation benchmark | yes (design only) | **no** | no | no | no | no | no |

### Local verification evidence (research engine)

Environment: Node.js 26.14.0, TypeScript 7.0.2, PostgreSQL 17 (Docker), Docker 29.9.3.

- `npm run verify`: typecheck/build of all six workspaces; **135 unit tests passed, 0 failed**.
- `bash test/postgres/validate-migrations.sh`: 001 up, 002 up, fixtures, 003 up over data, 003 fixtures, **004 up over data → down → up → down**, 003 down/up/down, 002 down, 001 down — passed.
- `bash test/postgres/run-integration.sh`: **19 PostgreSQL integration tests passed, 0 failed** (ingestion, research persistence, forward shadow, research CLI).
- Docker image built locally (with the proxy CA as a build secret); safe-mode smoke passed; the research package loads; `VIE_MODE=research` refuses to start without `DATABASE_URL`.
- Defects found and fixed during this build's audit: the replay's per-signal data reference changed when later candles were appended; the ledger cutoff used the last candle instead of the run window; daily baselines were rejected; candle-page requests were not paced by the shared governor; walk-forward had no CLI; and the Dockerfile omitted the new research workspace (the image could not build). Each fix has a regression test or build check.
- All research results come from **synthetic fixtures**. No statement in this repository about S05 performance on real markets exists or should be inferred.

### CI evidence (research engine)

GitHub Actions run [46681617430](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46681617430) on PR #10 head `d9e2c4295c1d8d75d78ad22a0711afb00c0c5af4` completed with **success**:
- typecheck/build;
- **135 unit tests passed, 0 failed**;
- PostgreSQL migration smoke, including 004 up/down/up/down over data;
- **19 PostgreSQL 17.12 integration tests passed, 0 failed**;
- worker safe-mode smoke;
- Docker image build and container safe-mode smoke.

Later commits on the branch are documentation-only unless the PR says otherwise; check the PR's latest run.

### Open decisions blocking further verification

1. A klines data-rights review and entitlement for each venue/product (required before any exchange collection).
2. VIE-001 baseline parameters (minimum sample count, outlier, floor, staleness), currently provisional.
3. S05 threshold, stop and exit choices, to be selected on training data only once real history is available.
4. Benchmark capital, sizing profile and publication policy for the VIE-004 portfolio and reports.
5. Cost assumptions per venue/product (fee tier, spread and slippage evidence).
6. A source and rights for perpetual funding history, and venue margin tiers for a liquidation check.

## Read-only ingestion build (unmerged PR #7, branch `ccr-ede86787-r7nszy`)

| Area | Implemented | Tested locally | Passed CI | Verified live | Deployed / active |
|---|---|---|---|---|---|
| PR #5 REST client review fixes (size cap, typed body errors, jitter, 418/403 cooldown, weight headers) | yes | yes | yes | **no** | no |
| Metadata cache, batching, single-flight, refresh, change detection | yes | yes | yes | **no** | no |
| Instrument registry lifecycle + DB gates + audit | yes | yes (PG 17) | yes | n/a | no |
| Binance Spot / USDⓈ-M aggTrade WebSocket clients | yes | yes (mocked sockets) | yes | **no** | no |
| Bybit Spot / linear publicTrade WebSocket clients | yes | yes (mocked sockets) | yes | **no** | no |
| Reconnect, heartbeat, generation guard, single-consumer lease | yes | yes (+ real `ws` against blocked hosts; 2-process lease check) | yes | **no** | no |
| Binance ID-chain continuity + REST `fromId` recovery | yes | yes (mocked REST) | yes | **no** | no |
| Bybit liveness continuity + `recent-trade` recovery | yes | yes (mocked REST) | yes | **no** (clock/grace assumptions unvalidated) | no |
| Deterministic 1m aggregation with coverage states | yes | yes (fixtures, permutations) | yes | **no** | no |
| PostgreSQL persistence: migration runner, schema validation, sink, checkpoints, gaps | yes | yes (PG 17 integration) | yes | n/a | no |
| Health registry, read-only health endpoint, structured redacted logs | yes | yes | yes | n/a | no |
| Operator CLI (migrate, discover, verify-unit, entitlements, approve, activate, suspend…) | yes | partially (migrate/schema-status/error paths run against PG 17; discover blocked by network) | yes | **no** | no |
| Opt-in live verification command (`npm run verify:live`) | yes | compiles; not run (exchanges unreachable from this environment) | no | **no** | no |
| Docker image (safe mode default, migrations included, non-root) | yes | yes (built locally with proxy CA secret; safe-mode smoke) | yes | n/a | no |

## Local verification evidence (this build)

Environment: Node.js 26.14.0, TypeScript 7.0.2, PostgreSQL 17.12 (Docker), Docker 29.9.3.

- `npm run verify`: typecheck/build of all five workspaces; **94 unit tests passed, 0 failed**.
- `bash test/postgres/validate-migrations.sh`: 001 up, 002 up, fixtures, **003 up over existing data**, 003 fixtures, 003 down/up/down, 002 down, 001 down — passed.
- `bash test/postgres/run-integration.sh`: **8 PostgreSQL integration tests passed, 0 failed**.
- `node apps/worker/dist/main.js --once`: safe-mode start and health snapshot.
- Worker in `ingest` mode against local PostgreSQL with one locally seeded **fixture** mapping (not live evidence): schema validated, lease acquired, metadata refresh failed explicitly (network blocked), WebSocket connections failed and reconnected with backoff, `feed_stale` reported, graceful SIGTERM shutdown. A second worker stayed in standby on the lease.
- Two defects were found by these runs and fixed with regression tests: double failure handling when a socket emits both `error` and `close`; a missing gap record for completed restart catch-ups.

## CI evidence

GitHub Actions run [46633089933](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46633089933) on PR #7 head `8a289c24f7d429007467c2ff2f3516f14bc8d207` completed with **success**:
- install, TypeScript 7.0.2 typecheck/build;
- unit tests: **94 passed, 0 failed**;
- PostgreSQL migration smoke (001, 002, fixtures, 003 over existing data, 003 fixtures, 003 down/up/down, 002 down, 001 down);
- PostgreSQL 17.12 integration tests: **8 passed, 0 failed**;
- worker safe-mode smoke, Docker image build and container safe-mode smoke.

CI uses mocked exchange data only; it does not contact Binance or Bybit.

## What remains blocked or unverified

- **Live exchange connectivity is unverified.** The build environment's network policy blocks `api.binance.com`, `fapi.binance.com`, `api.bybit.com`, their WebSocket hosts and their documentation sites. Exchange facts were taken from official GitHub repositories (see [INGESTION-PIPELINE.md](INGESTION-PIPELINE.md#exchange-facts-used-and-their-sources)).
- **No mapping is approved.** Quantity-unit evidence for Binance USDⓈ-M and both Bybit products requires live trade-to-kline reconciliation (`npm run verify:live`). Data-rights review for the intended purpose and territory has not been recorded.
- **Not deployed.** No Render service or managed database exists; no charges were incurred.
- Bybit continuity relies on host clock synchronisation and a 2 s delivery-grace assumption that must be validated live.
- Message rates, memory use and database write volume under real load are unmeasured.

## Previously completed foundation (unchanged)

Domain contracts and exact decimals; Binance/Bybit trade parsers including RPI and block-trade metadata; PostgreSQL migrations 001/002 with smoke fixtures; instrument metadata parsers and approval gate (PR #4); public metadata REST client (PR #5); CI with pinned actions and Docker build.

## Not implemented (by design at this stage)

| Area | Status |
|---|---|
| Seven-day baseline / RVOL | Slot-aligned implementation with provisional parameters (research engine above); owner policy decisions still open ([issue #1](https://github.com/Flux-web3/VIE-MAVI/issues/1)) |
| Strategy candidates S01–S04, M01 | Not implemented; S05 is implemented as a research candidate only |
| S08, R01, C01 and other deferred candidates | Not implemented; kept in the research register |
| Telegram delivery / outbox worker | Not implemented |
| Live order execution, private APIs, keys | Excluded |

## Release controls

- Do not activate a mapping until exact data-use rights, product eligibility, regional reachability, quantity-unit evidence and live data-quality behaviour are accepted.
- Do not enable directional signals until strategy rules and thresholds are versioned and pass cost-aware out-of-sample and forward-shadow evaluation.
- Keep SPATIUM crypto-only: do not add FX, metals, commodities, equities, broker-CFD or other non-crypto market adapters or asset classes.
- Do not add live execution.
