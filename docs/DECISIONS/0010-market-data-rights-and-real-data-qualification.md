# ADR-0010: Granular market-data rights and real-data qualification

**Status:** Proposed (implemented on unmerged branch `feat/spatium-real-data-qualification-v1`; no source approved)
**Date:** 2026-12-01

## Context

SPATIUM's engine was tested only on synthetic data. Moving to real data requires source-specific rights: Binance's live APIs, Binance Vision archives and Bybit's APIs have different terms. Vision permits personal, non-production backtesting only. Bybit's API Terms restrict monitoring/benchmarking (§6.6), repackaging (§6.7) and commercial exploitation (§6.9) (owner excerpt). The previous gate approved a venue/product/dataset without purpose, channel-specific scope or evidence requirements.

## Decision

1. **One entitlement row = provider × venue × product × dataset × access channel × purpose × territory × terms version**, valid within effective/expiry/review dates. Scope is immutable; history is append-only; deletes are refused.
2. **Purposes are separate approvals:** private historical research, private forward research, internal derivation, internal display, third-party display, commercial use. Historical approval never covers forward ingestion; private approvals never cover publication.
3. **Approval needs evidence in the database:** reviewer, retrieved terms document, review date, storage permission and the purpose-specific permission. An HTTP 200 is never evidence.
4. **Historical and forward candle collection are separate series**; archive imports are historical-only series.
5. **Binance Vision is constrained in SQL** to `archive_download` + `private_historical_research` and is never publishable.
6. **Provider activity policy** (`activityRefusal`) gates connectivity probes, benchmarks, trade-stream validation and feed observation; Bybit requires a recorded written clarification for any monitoring-like activity.
7. **Defence in depth against credentials:** the HTTP client refuses signed/account/order endpoints (incl. Binance `leverageBracket`) and credential parameters before any request.
8. **Real-data S05 runs follow a frozen protocol** with coverage integrity, history minimums and a one-shot OOS.

## Consequences

- Nothing collects real data until the owner reviews current terms and records decisions; the deliverable is a tested, disabled framework.
- Migration 006 is additive; its down migration is lossy (drops evidence tables and new columns) and fails loudly rather than deleting candles.
- Legacy `record-entitlement` can no longer record approvals; approvals go through `rights:decide`.
