# SPATIUM implementation status

**Snapshot:** 2 December 2026  
**Repository:** [Flux-web3/VIE-MAVI](https://github.com/Flux-web3/VIE-MAVI)  
**Phase 6 integration commit:** `ab740a075e82b2fa780cf3effc9d438f2d73078d`  
**Integrated-main CI:** [run 46882704375](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46882704375) — success

SPATIUM is an independent crypto-only market-intelligence and informational-signal product. VIE is its Volume Intelligence Engine. Supported markets are crypto Spot and linear perpetuals only. SPATIUM is separate from FortaFlow. Repository and package identifiers containing `VIE-MAVI` remain for technical compatibility.

## Current repository state

The functional engineering stack was integrated into `main` on 2 December 2026 using normal merge commits, in dependency order:

| PR | Deliverable | Merge commit | PR CI |
|---|---|---|---|
| [#7](https://github.com/Flux-web3/VIE-MAVI/pull/7) | Read-only ingestion, continuity, aggregation and PostgreSQL persistence | `6844a46a1c551ebf21d3864ed9ab3986864c151d` | [46742542727](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46742542727) — success |
| [#10](https://github.com/Flux-web3/VIE-MAVI/pull/10) | Research engine, typed signal lifecycle, baseline foundation, S05 candidate and replay | `001e3c2a7c9ed0b76e2fa4fc0e49fecc0b20c6c2` | [46742983637](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46742983637) — success |
| [#11](https://github.com/Flux-web3/VIE-MAVI/pull/11) | Constrained portfolio, period reports and read-only publication layer | `f0ee2b273a7d913ab10bfb9492c27fee7621ea3d` | [46742991975](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46742991975) — success |
| [#14](https://github.com/Flux-web3/VIE-MAVI/pull/14) | Granular market-data rights and real-data qualification gates | `ce080bfa39219157d4cf509d583662647a31a233` | [46748073812](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46748073812) — success |
| [#15](https://github.com/Flux-web3/VIE-MAVI/pull/15) | Transactional outbox, disabled Telegram adapter, retention governance, encrypted backups and restore verification | `be1ac1e4c306f756c48a6b1b2c3057df7820d913` | [46831416491](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46831416491) — success |
| [#16](https://github.com/Flux-web3/VIE-MAVI/pull/16) | VIE-005 lifecycle integrity, complete issuance fingerprint, series identity and migration 008 enforcement | `0b42d32ba26de442e53857108196db2ae706c95f` | PR CI [46835617968](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46835617968) — success |
| [#17](https://github.com/Flux-web3/VIE-MAVI/pull/17) | VIE-001 hashed baseline policy framework and S05 research readiness; migrations 009–010 | `ab740a075e82b2fa780cf3effc9d438f2d73078d` | Integrated-main CI [46882704375](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46882704375) — success |

The integrated `main` tree passed push-triggered CI run [46882704375](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46882704375) on `ab740a075e82b2fa780cf3effc9d438f2d73078d`. The run completed successfully, including typecheck/unit verification, migrations 001–010, PostgreSQL 17 integration and restart tests, worker safe mode, Docker build, container safe mode and the disabled-publication check.

### Phase 5 and Phase 6 follow-up PRs — merged

| PR | Deliverable | Merge commit | Verification and state |
|---|---|---|---|
| [#16](https://github.com/Flux-web3/VIE-MAVI/pull/16) | VIE-005 lifecycle integrity: full issuance fingerprint, series identity, concurrency safety and migration 008 database enforcement | `0b42d32ba26de442e53857108196db2ae706c95f` | PR CI run [46835617968](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46835617968) passed; merged; not deployed |
| [#17](https://github.com/Flux-web3/VIE-MAVI/pull/17) | VIE-001 hashed baseline policy framework, S05 experiment registry/readiness and migrations 009–010 | `ab740a075e82b2fa780cf3effc9d438f2d73078d` | Integrated-main CI run [46882704375](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46882704375) passed; merged; not deployed |

Both PRs are closed as merged. Their code, migrations and tests are in `main`.

**Merged does not mean deployed or activated.** The stack is now in `main`, but it is not deployed or operationally active. No real market data has been collected, no exchange source is approved, and no Telegram message has been sent.

## Functional implementation status

| Component | Implemented in main | Automated verification | Live / operational state | Approval state |
|---|---|---|---|---|
| Read-only trade ingestion and aggregation | yes | unit, PostgreSQL integration, mocked streams and safe-mode CI | no live feed or deployment | venue mappings and data rights not approved |
| OHLCV candle storage and collector | yes | fixtures, PostgreSQL integration, mocked HTTP | no real history ingested | klines entitlements remain unapproved |
| VIE-005 typed signal lifecycle | yes | domain reducer and PostgreSQL lifecycle tests | no production operation | issue #8 remains open for lifecycle review/integrity follow-up |
| VIE-005 lifecycle integrity (fingerprint, series identity, DB enforcement; migration 008) | yes (PR #16, `0b42d32`) | unit, migration smoke 001–008, PostgreSQL 17 integration incl. direct-SQL enforcement, concurrency and restart | no production operation | owner review outstanding |
| VIE-001 seven-day volume baseline | yes, provisional policy parameters | deterministic baseline tests and PostgreSQL persistence | not evaluated against real market history | issue #1 remains open; no provisional setting is owner-approved |
| VIE-001 policy framework (hashed policies/observations, options matrix, sensitivity harness; migration 009) | yes (PR #17, `ab740a0`) | 16 unit cases, migration smoke, PostgreSQL integration/restart; integrated-main CI passed | fixtures only; no qualified real history | proposed configuration only; every unresolved choice is an owner decision |
| VIE-S05 Donchian ensemble | yes, research candidate | deterministic fixtures, replay and walk-forward tests | no real history evaluation or forward operation | not approved; no profitability claim |
| S05 research readiness (experiment matrix, diagnostics, readiness; migration 010) | yes (PR #17, `ab740a0`) | 18 unit cases, migration smoke, PostgreSQL integration/restart; integrated-main CI passed | fixtures only (labelled not evidence); no eligible real series | not approved; no performance conclusion possible |
| VIE-004 per-signal ledger, portfolio and reports | yes | unit and PostgreSQL integration tests | no production publication or live data | canonical benchmark policy and owner values remain unapproved |
| Read-only publication service/dashboard | yes | API, authorization and container-disabled checks | disabled by default; not deployed | hosting, viewer access and publication decisions remain open |
| Real-data rights/qualification framework | yes | rights-gate, migration and offline qualification tests | collection and qualification remain gated | no provider source approved |
| Transactional notification outbox | yes | PostgreSQL atomicity, concurrency, retries and restart tests | not deployed | operations thresholds remain open |
| Telegram send-only adapter | yes; disabled by default | mocked HTTP and fail-closed tests | no token/recipient configured; no real messages sent | activation and notification strategy approval outstanding |
| Retention governance | yes | plan, dry-run, hold and deletion-gate tests | no retention deletion enabled | all retention periods remain unapproved |
| Encrypted backup and restore framework | yes | local encrypted backup/restore and PostgreSQL restart tests | no managed provider, off-site destination or KMS; production backup refused | RPO/RTO and provider choices remain open |

## Research and data limitations

- All S05 results to date are generated from deterministic fixtures. They are not real-market backtest results and are not evidence of profitability.
- No qualified real exchange history is stored or evaluated.
- Binance and Bybit rights are represented by explicit source-specific gates. The framework does not infer permission from API reachability or from a small intended audience.
- Binance Vision archive terms are not equivalent to live API terms; the existing archive restrictions remain documented.
- Bybit activity restrictions and unresolved written clarification remain documented in the rights register.
- Perpetual portfolio eligibility remains constrained by missing funding and venue margin/liquidation evidence. Missing costs are not treated as zero.
- The frozen S05 protocol remains research-only. No strategy has been promoted or approved.

## VIE-001 and S05

VIE-001's primary baseline remains the arithmetic mean of eligible completed observations in the preceding seven calendar days. Slot-alignment and other calculation parameters are versioned, but minimum samples, window semantics, partial-window handling, outlier/floor choices and provenance decisions remain owner decisions in [issue #1](https://github.com/Flux-web3/VIE-MAVI/issues/1).

S05 remains a long-only, price-only Donchian ensemble candidate: 1d primary and 4h research-only. The current engineering configuration is not a validated live-market parameter set. S05 does not depend on RVOL; any future volume-enhanced variant must have a separate strategy version and experiment identity.

## Operational controls

- Worker safe mode remains the default.
- Exchange collection remains disabled unless source-specific entitlement and instrument gates are satisfied.
- No private exchange credentials, account endpoints, order-write clients or live execution paths are included.
- Telegram is send-only by design, disabled by default, and no bot token or chat ID is configured.
- Retention periods remain null/unapproved; destructive retention is not enabled.
- Backup scheduling and production backup are disabled until a provider, destination, matching PostgreSQL client image and key-management path are approved and verified.
- Publication service remains disabled by default.
- No cloud resources or production deployment are recorded.

## Open engineering and owner decisions

| Issue | Subject | Current status |
|---|---|---|
| [#1](https://github.com/Flux-web3/VIE-MAVI/issues/1) | VIE-001 baseline policy semantics | Open; policy framework and options analysis merged via PR #17; every unresolved owner decision remains open |
| [#2](https://github.com/Flux-web3/VIE-MAVI/issues/2) | Operational durability / VIE-002 | Open; provider backup, managed restore, retention and Telegram activation remain outstanding |
| [#3](https://github.com/Flux-web3/VIE-MAVI/issues/3) | Public market-data adapters | Open; real feed and release gates remain outstanding |
| [#6](https://github.com/Flux-web3/VIE-MAVI/issues/6) | VIE-004 performance and reporting | Open; benchmark/profile approval and real-data evaluation remain outstanding |
| [#8](https://github.com/Flux-web3/VIE-MAVI/issues/8) | VIE-005 lifecycle | Open for review; core typed lifecycle merged (PR #10); integrity follow-up merged via PR #16 (`0b42d32`); open for owner review |

PR [#9](https://github.com/Flux-web3/VIE-MAVI/pull/9) is a separate documentation-only PR based on an older main state. It remains open and non-mergeable; its still-useful requirements have been carried into the current documentation. Do not merge it blindly or let it overwrite the current implementation status.

## Migration state

Migrations **001–010 are present in `main**`. Migrations 008 (`008_signal_lifecycle_integrity`), 009 (`009_baseline_policy_framework`) and 010 (`010_s05_research_experiments`) were integrated via PRs #16 and #17. Migrations 003–007 and their application/repository code were integrated through PRs #7, #10, #11, #14 and #15. The integrated main commit `ab740a0` passed CI run 46882704375, including migration validation and PostgreSQL 17 integration/restart tests. Migration down scripts are destructive and are intended for disposable validation databases, not production rollback.

## Status vocabulary

- **Designed:** requirement or architecture is documented.
- **Implemented:** code exists in the repository.
- **Tested locally:** automated tests passed in a development environment.
- **Passed CI:** the named commit's GitHub Actions run passed.
- **Merged:** changes are integrated into `main`.
- **Deployed:** running in a named environment.
- **Operationally verified:** observed working against real dependencies in that environment.
- **Verified with real data:** tested against qualified, provenance-preserving real market data.
- **Statistically validated:** research conclusions survive the documented validation protocol and sufficient evidence.
- **Owner-approved:** explicit owner decision is recorded.

These statuses are independent. A merged, tested implementation is not automatically deployed, operational, statistically validated or approved.
