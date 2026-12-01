# ADR-0005: Read-only ingestion runtime, source-aware continuity and window-level durability

**Status:** Accepted for implementation; live verification pending
**Date:** 2026-12-01

## Context

VIE needs reliable one-minute aggregates from Binance and Bybit public trade streams without claiming completeness it cannot prove. Binance aggregate IDs form a reconstructable chain, with REST `fromId` history (USDⓈ-M: 48 h). Bybit public trades have no contiguous counter and REST offers only the most recent trades. The system runs as one worker with managed PostgreSQL.

## Decision

1. **Modular monolith** with new `ingestion` and `persistence` packages. No message broker or extra services.
2. **Coverage-based completeness.** A window is valid only when it lies inside proven coverage:
   - Binance: aggregate-ID adjacency, with REST reconciliation of every ID jump.
   - Bybit: connection liveness with explicit clock-skew and delivery-grace margins, plus best-effort `recent-trade` recovery.
   Everything else is labelled (`incomplete`, `stale`, `sequence_gap`, `unavailable`, …) and gap records are persisted.
3. **Window-level durability.** Aggregates, gap records and the checkpoint commit in one transaction; windows finalize strictly in order; open windows stay in memory. Raw trades are not retained.
4. **Fail closed.** Missing data is never zero; unknown units stay NULL until verified; aggregates require an approved mapping version (trigger). Lifecycle gates are enforced by the application and again by database constraints and triggers.
5. **Single consumer.** A PostgreSQL advisory-lock lease allows only one ingesting process; within a process one socket per stream kind is guarded by generations.
6. **Explicit migrations.** A migration runner with checksums runs as an explicit step; the worker validates the schema and never migrates implicitly.
7. **Safe default.** `VIE_MODE=safe`; ingestion needs explicit mode, database, lease and individually active mappings.

## Alternatives considered

- **Persist every raw trade** before aggregation. This gives full replay for Bybit crash windows, but at roughly 288 MB/day per 1,000 trades/min per mapping (illustrative, not measured), plus write amplification and retention/rights questions. It is rejected until measured rates and a data-rights decision justify it.
- **Persist partial open-window state.** This needs per-window trade-ID sets to stay idempotent for Bybit, which is effectively raw retention. Rejected for the same reason.
- **Assume Bybit `seq` or Binance ID +1 contiguity.** Rejected. Bybit documents shared `seq` values, and Binance USDⓈ-M excludes ADL/insurance trades from aggTrade, so a jump is reconciled rather than assumed.

## Consequences

- Bybit windows that were open during a crash, and Bybit gaps longer than the `recent-trade` depth (Spot ≤ 60 trades), are permanently `incomplete`/`sequence_gap`. This is reported, not hidden.
- The Bybit liveness model depends on host clock synchronisation and on the 2 s delivery-grace assumption; live verification must confirm both before activation.
- Baseline and strategy code must consume only `coverage_state = 'complete'` rows and treat absent rows as missing, consistent with issue #1.
