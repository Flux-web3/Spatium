# Implementation status

**Snapshot:** 1 December 2026  
**Repository:** [Flux-web3/VIE-MAVI](https://github.com/Flux-web3/VIE-MAVI)  
**Current main HEAD at audit:** [9d3933cd050576a3575516637165d213bcf750d5](https://github.com/Flux-web3/VIE-MAVI/commit/9d3933cd050576a3575516637165d213bcf750d5) (merge commit for PR #5).

This page separates code merged to main, CI evidence, implemented capabilities and operational state. A merged commit is not automatically a CI pass, an exchange-connected system or an active VIE release.

## Merged foundation

- Private repository, main branch, README and engineering conventions.
- npm workspaces for worker, domain and exchange-adapters packages.
- Node.js 26.13.1 and strict TypeScript configuration.
- Exact decimal-string validation, BigInt multiplication and exact non-negative subtraction.
- Typed venue/product/instrument identity with explicit source quantity unit and optional verified contract-size conversion.
- Fail-closed data-quality eligibility contract.
- Seven-calendar-day baseline policy contract; minimum sample/alignment/partial-window choices remain open.
- Binance aggregate-trade parser, including buyer-is-maker semantics, USDⓈ-M `q`/`nq` RPI breakdown and UM/CM symbol-type guard.
- Bybit V5 public-trade parser, including taker side, optional RPI and block-trade flags, trade IDs and sequence metadata.
- Instrument metadata parsers and candidate mapping approval gate (PR #4).
- Bounded GET-only public exchange metadata REST client for Binance Spot, Binance USDⓈ-M and Bybit V5 Spot/linear (PR #5). It enforces HTTPS/origin constraints, rejects redirects and applies bounded timeout/retry handling.
- PostgreSQL migrations 001 and 002, including RPI turnover classification and down migrations.
- SQL schema for rights/entitlements, mappings, checkpoints, 1m aggregates, baseline snapshots, strategy versions, evidence, signals/events, notification outbox/attempts, watchlists/preferences and audit.
- SQL fixtures for rights gates, contract conversion, duplicate aggregates, quality coverage, baseline sufficiency/zero, RPI accounting, immutability and rollback.
- GitHub Actions CI with pinned action revisions and Docker multi-stage worker image.

## Merge and CI evidence

### PR #4 — metadata candidate parsers and approval gate

- [PR #4](https://github.com/Flux-web3/VIE-MAVI/pull/4) merged to main at commit [f750005d1ec48039bc745a01b15bec0c05d7fdd5](https://github.com/Flux-web3/VIE-MAVI/commit/f750005d1ec48039bc745a01b15bec0c05d7fdd5).
- GitHub Actions run [#39](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46622716604) completed successfully.
- Recorded checks: parser/type/build, PostgreSQL migration smoke and Docker build. The PR reported 26/26 parser tests passing.
- This evidence applies to the PR #4 merge and its tested code, not to later PR #5 changes.

### PR #5 — bounded public metadata REST client

- [PR #5](https://github.com/Flux-web3/VIE-MAVI/pull/5) merged to main at commit [9d3933cd050576a3575516637165d213bcf750d5](https://github.com/Flux-web3/VIE-MAVI/commit/9d3933cd050576a3575516637165d213bcf750d5).
- The GitHub workflow-run lookup for this merge commit returned no workflow-run records during this audit. Therefore this status page does **not** claim that PR #5 CI passed. Confirm or rerun CI on the current main HEAD before treating the current branch as fully CI-verified.

### Earlier baseline CI

- GitHub Actions run [#35](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46620463692) for commit `873e12c2be07c62bea5926d21bbba3c70a1fb951` completed successfully with 17 tests passed and no failures, PostgreSQL 17 migration up/down smoke checks and Docker image build.
- This is earlier evidence for that commit, not the latest main HEAD.

## Current implementation status

| Area | Status |
|---|---|
| Domain contracts and exact decimal operations | Implemented and tested in earlier CI |
| Binance aggregate-trade parser | Implemented and fixture-tested |
| Bybit V5 public-trade parser | Implemented and fixture-tested |
| RPI and block-trade source metadata | Parser support implemented; RPI aggregate storage migration present |
| Instrument metadata parsers/candidate approval gate | Merged in PR #4 |
| Bounded public metadata REST client | Merged in PR #5; current merge commit CI result not evidenced in this audit |
| Automatic metadata refresh/cache scheduling and persisted mapping approval workflow | Not implemented |
| TypeScript PostgreSQL repository/client | Not implemented |
| Service migration runner/startup checks | Not implemented |
| Production database, backups and restore workflow | Not implemented |
| Exchange WebSocket connection manager | Not implemented |
| Source-specific sequence-gap detection/recovery and REST reconciliation | Not implemented |
| Trade ingestion, canonical persistence and one-minute aggregate worker | Not implemented |
| Seven-day baseline calculator | Not implemented; policy decisions remain open |
| VIE-S01 through S11 strategy rules and signal generation | Not implemented; all candidates remain research only |
| Historical replay/backtesting and cost-aware validation | Not implemented |
| Shadow signal outcome ledger and constrained benchmark portfolio | Not implemented |
| Daily/weekly/monthly/quarterly/yearly performance report scheduler | Not implemented |
| Sanitized read-only performance API/dashboard | Not implemented |
| Telegram bot and durable outbox worker | Not implemented |
| Render resources, production secrets, backups and deployment | Not implemented |
| MAVI | Deferred; blocked by VIE active-confirmation gate |
| Live order execution/private account integration | Excluded |

## Verified signal-lifecycle design gap

The current `packages/domain/src/signal.ts` contract and `db/migrations/001_initial.up.sql` signal-state constraint do not include a rule-based `exited` terminal state. The typed signal contract has no typed stop-adjustment event/current-stop projection, `signal_events.event_type` is generic text, and the issuance `stop_price` is not protected by a database immutability trigger. Partial-exit events are also not defined.

This is tracked in [VIE-005 — typed trailing-stop, rule-exit and partial-exit lifecycle](https://github.com/Flux-web3/VIE-MAVI/issues/8). Do not implement trailing-stop or rule-based-exit strategies until the contract, migration and replay tests are accepted.

## Product scope and research gates

- The extended candidate register is [VIE Additional Strategy & Signal Candidates — Extended Evidence Review](https://app.notion.com/p/4291ae148ede81b89563ddadf337f3ca). It is a research register only; S05/S08 are research-priority candidates, not approved, implemented, backtested or active.
- [VIE-004](https://github.com/Flux-web3/VIE-MAVI/issues/6) tracks per-signal shadow performance, a constrained benchmark portfolio, daily-to-yearly reports and the privacy-safe read-only performance surface. It is open and unimplemented.
- [VIE-001](https://github.com/Flux-web3/VIE-MAVI/issues/1), [VIE-002](https://github.com/Flux-web3/VIE-MAVI/issues/2) and [VIE-003](https://github.com/Flux-web3/VIE-MAVI/issues/3) remain prerequisites for baseline, persistence and live public-feed qualification.
- MAVI remains deferred until VIE is validated, operationally active and explicitly confirmed working.
- Live trading execution is excluded.

## Safe-mode behaviour

The worker only logs that it has started in safe mode and exits. It does not subscribe to market data, connect to PostgreSQL, generate signals, run shadow simulations or send notifications. It is not yet a continuous production worker.

## Release controls

- Do not activate a market-data feed until exact data-use rights, product/instrument eligibility, regional reachability, rate limits and source-quality behaviour are accepted.
- Do not mark metadata as approved from a successful REST response alone.
- Do not enable directional signals until rules and thresholds are versioned and pass cost-aware out-of-sample and forward-shadow evaluation.
- Do not implement trailing/rule-based exits until VIE-005 is accepted.
- Do not call signal-performance analytics or the public/shared viewer surface operational until VIE-004 is implemented, tested, deployed and privacy-checked.
- Do not add MAVI until the owner confirms VIE passed the documented operational-active gate.
- Do not add live execution or private exchange account credentials.
