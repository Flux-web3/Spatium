# ADR-0012: Data retention, backup encryption and restore verification

**Status:** Proposed (implemented on unmerged branch `feat/spatium-vie002-operational-durability-v1`; no retention period approved; no production backup destination or KMS)
**Date:** 2026-12-02

## Context
SPATIUM stores source-derived market data under provider terms that are not yet accepted, plus generated analytics and governance evidence that must survive. A backup is worthless until a restore has been proven.

## Decision
1. **Retention is by explicit data class**: source-derived, generated analytics, governance evidence and operational.
   - Protected classes (signal lifecycle, portfolio accounting, entitlement history, audit, reports, publications) are never deleted by the engine.
   - Source-derived classes are actioned only when every affected entitlement permits retention; otherwise they are flagged for review.
   - No period is invented: the official policy is a draft with null periods.
   - New collection requires an established retention basis.
   - Expiry or revocation never implies deletion or retention.
2. **Policies and controls.**
   - Policies are versioned and immutable.
   - Plan and dry-run are read-only.
   - Apply needs an approved policy, an enablement flag and an authorization reference.
   - Apply archives rows (with provenance and SHA-256) before deleting exactly those rows inside an authorised run, which a database trigger checks.
   - Holds block deletion, and reconciliation detects incomplete or tampered runs.
3. **Backups.**
   - Logical backups of `vie` + `vie_pub`; the integrity summary and `pg_dump` share one exported snapshot.
   - Custom-format compression, then AES-256-GCM with the header as associated data, behind a key-provider abstraction. Only a key *reference* is stored.
   - Verified before atomic promotion; the previous verified backup is never replaced by an unverified one.
   - A durable single-running job with bounded retries, and a daily schedule that is disabled by default.
4. **Restore verification is mandatory.**
   - Every restore test targets a new disposable database (existing databases and the source are refused).
   - It reconciles schemas, migration checksums, per-table content hashes, roles and isolation, signal replay, portfolio reconciliation, report and coverage hashes, outbox consistency and rights evidence.
   - It records an append-only report.

## Consequences
- Production backups need owner decisions: hosting provider, off-site immutable destination, KMS, and a backup image with PostgreSQL client tools of at least the server's major version.
- Retention deletion of market candles needs a governed migration (the append-only trigger stays).
- The proposed RPO (≤ 24 h; ≤ 5 min with provider PITR) and RTO (≤ 4 h) remain unapproved until measured on production-sized data.
