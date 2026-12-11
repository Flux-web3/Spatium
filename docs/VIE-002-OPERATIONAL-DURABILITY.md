# VIE-002 — Operational durability: notification outbox, Telegram, retention, backups and recovery

**Product:** SPATIUM (VIE engine), crypto Spot and linear perpetuals only. **Status:** merged into `main` via PR #15 on 2 December 2026 (`be1ac1e4c306f756c48a6b1b2c3057df7820d913`). Not deployed; no real Telegram messages, production retention deletions or managed-provider backups have been performed. **Date:** 2026-12-02.

**Status in one paragraph.** The durable notification outbox, the send-only Telegram adapter, rights-aware retention governance, encrypted backups and automated restore verification are **implemented and tested locally** (PostgreSQL 17 in Docker).
- **Telegram:** real delivery is **disabled**. No token or recipient is configured, and no message has been sent.
- **Backups:** no managed database, off-site destination or KMS exists. Backups have only been taken and restored on a local test destination with ephemeral keys.
- **Disaster recovery:** **not** production-verified.
- **Retention:** no retention period is approved, so the official policy is a draft that deletes nothing.

Status labels: designed · implemented · tested locally · passed CI · merged · deployed · operationally verified · owner-approved.

Decision records: [ADR-0011](DECISIONS/0011-transactional-outbox-and-telegram-delivery.md), [ADR-0012](DECISIONS/0012-retention-backup-encryption-and-restore-verification.md).

## 1. Gap analysis (start of this milestone)

| Area | Before | Now |
|---|---|---|
| `notification_outbox` / `notification_attempts` (migration 001) | Schema only. It had legacy states (`processing`/`failed`/`delivered`), no repository, no worker, no transition rules, and rows had to reference a signal. | Migration 007 adds a typed lifecycle with DB-enforced transitions, immutable intent, append-only state history, richer attempt evidence and system-alert/test rows. Repository, worker and CLI are implemented and tested locally. |
| Signal lifecycle | Implemented and tested (PR #10). Repository calls already accepted a transaction client. | `NotifyingSignalWriter` commits a signal issuance or event together with its intent in one transaction. |
| Health registry | Implemented (PR #7). Component health existed, but there was no durable alerting. | `operational_alert_state` + `operational_alert_events` hold durable deduplication. The outbox, Telegram and backup readiness components are added. |
| Retention | Designed only (VIE-002 issue: "retention strategy"). | Data-class catalogue, versioned policies, holds, rights-aware plan, dry run, authorised archive-then-delete, reconciliation. |
| Backups / restore | Documented target only (daily, ≥7 days, PITR where the provider supports it). | Encrypted logical backups with manifests, a durable single-running job, verification, and restore into a fresh database with full reconciliation. |
| Blocked by owner/provider | — | Telegram token and owner chat ID, hosting provider, off-site destination, KMS, retention periods, RPO/RTO acceptance, and PostgreSQL 17 client tools in the production image. |

## 2. Transactional notification outbox

- **Source of truth.** PostgreSQL. In-memory queues are never relied on.
- **Atomic creation.** `NotifyingSignalWriter.issueWithNotification` / `appendWithNotification` write the signal issuance or lifecycle event and the notification intent in **one transaction**; a failure rolls both back.

**What each intent records:**
- source signal ID and lifecycle event ID;
- strategy ID and version;
- notification type, recipient reference (e.g. `owner`, never a chat ID), immutable rendering input and rendered text with SHA-256, template version;
- idempotency key, creation time;
- data-quality state, data class, source provenance and delivery policy version.

**Eligibility and suppression.** Policy `spatium-notification-policy-v1`. Unapproved strategies are recorded as `suppressed` with their reason — S05 is not approved. The same applies to synthetic or archive data in production, to stale, invalid or incomplete data quality, and to test records in production. Suppressed intents are kept.

**Database guards:**
- a production intent cannot carry non-exchange data;
- the intent is immutable after enqueue;
- rows are never deleted outside an authorised retention run.

**Idempotency.** One intent per key. The same key with different content raises `OutboxConflictError`.

### Lifecycle

| From | Allowed to |
|---|---|
| `pending` | `claimed`, `suppressed`, `cancelled` |
| `claimed` | `claimed` (renew), `sending`, `pending` (released / lease expired unsent), `suppressed`, `permanent_failure` (refused before send) |
| `sending` | `sent`, `retryable_failure`, `permanent_failure`, `delivery_unknown` |
| `retryable_failure` | `claimed`, `dead_letter`, `cancelled` |
| `permanent_failure` | `dead_letter` |
| `delivery_unknown` | `sent` / `pending` / `cancelled` (operator resolution only), `dead_letter` |
| `dead_letter` | `pending` (operator retry), `cancelled` |
| `sent`, `suppressed`, `cancelled` | terminal |

The table lives in `vie.notification_transitions`, and a unit test asserts the TypeScript mirror is identical. Every change is written to the append-only `vie.notification_state_events`.

Every attempt is an append-only `vie.notification_attempts` row. It records:
- attempt sequence, worker and adapter;
- lease token and lease expiry;
- start and completion times;
- HTTP status and safe error class;
- `retry_after`;
- an explicit `delivery_uncertain` flag.

### Delivery semantics (honest)

Delivery is **at-least-once-capable with explicit duplicate-risk handling — not exactly-once.** The Telegram Bot API has no idempotency key for `sendMessage`.

| Outcome | Classification | Next |
|---|---|---|
| `ok:true` with a `message_id` | `sent` | Records the message ID. |
| Refused before the request (adapter disabled, unknown or unlisted recipient, test or synthetic data) | `refused_before_send` | Goes to `permanent_failure`, then `dead_letter`. |
| DNS, connection-refused or TLS failure before the request | `retryable_failure` | Bounded exponential backoff (`maxAttempts`, default 5). |
| 429 with `retry_after` | `retryable_failure` | Waits at least `retry_after`. |
| 502/503/504 | `retryable_failure` | Bounded backoff. Residual duplicate risk is documented. |
| 400 (invalid recipient or formatting), 401/404 (auth), 403 (blocked bot) | `permanent_failure` | Dead-lettered immediately. Auth failures cannot be retried until fixed. |
| Timeout, connection reset after the request, 500, unexpected success schema | `delivery_unknown` | **Never retried automatically.** |
| Lease expired while `sending` (worker crash) | `delivery_unknown` | Same. |
| Lease expired while `claimed` | back to `pending` | Nothing was sent. |

**Operator workflow for `delivery_unknown`:**
1. Check the owner's Telegram chat.
2. Run `notifications:resolve-unknown` with one of `confirmed_delivered`, `confirmed_not_delivered_resend` or `abandon_without_resend`, plus a note.
3. The resolution is audited as a state event plus an `audit_events` row.

**Claiming.**
- `FOR UPDATE SKIP LOCKED` with a lease token, owner and expiry, plus renewal before each send.
- Batches are bounded at 100 and delivered in priority, due-time, then creation order; the returned rows are explicitly re-sorted.
- Acknowledgements are lease-checked and idempotent (`duplicate_ack`).
- Graceful shutdown releases unsent claims, and expired claims are recovered on every pass.

**Isolation.** A delivery outcome touches only outbox rows. A test asserts that signal, simulation, portfolio and report tables are byte-identical before and after delivery failures.

### Operational alerts

`observeHealth` records, separately:
- current state;
- `state_transition`;
- `alert_emitted`;
- `alert_suppressed` (debounce or already alerted);
- `recovery_confirmed`.

Degraded states are debounced by default (10 min; failing 2 min), so transient reconnects are never alerted. An alert is emitted once per sustained state, with no repeats unless `repeatAfterMs` is configured, and recovery is confirmed once. The emitted alert's intent is enqueued in the same transaction as the alert state.

Inputs: worker health components, outbox backlog and dead-letter thresholds (unset until the owner approves values), backup age and failures, restore-test failure, and rights revocation (retention review flags).

## 3. Telegram (first channel; WhatsApp deferred)

**Scope.** Send-only `sendMessage` through a small typed client: no SDK, 10 s timeout, bounded 64 KB response, no redirects. Not implemented: polling, webhooks, commands, account linking, viewer registration or group broadcasting. Tests assert no `getUpdates` or `setWebhook` exists, the publication API has no path into notifications, and the paid broadcast flag is never set.

**Activation is fail-closed.** The sender builds no request unless all of the following hold:
1. `SPATIUM_TELEGRAM_ENABLED=true` (default false).
2. `SPATIUM_TELEGRAM_DRY_RUN=false` (default true).
3. A valid-format token is set.
4. The allowlist and recipient references are set.
5. Every recipient reference resolves to an allowlisted positive private-chat ID (group and channel IDs are rejected).
6. The environment is not test/demo.
7. The record is production with exchange data and is eligible.

`notifications:drain` is a dry run unless `--execute true` is passed *and* the adapter is ready.

**Configuration for later secret injection.** Set these in the hosting provider's secret store. Do not commit them, paste them into chat, or put them in Notion.

| Variable | Meaning |
|---|---|
| `SPATIUM_TELEGRAM_ENABLED` | `true` to allow delivery (default `false`). |
| `SPATIUM_TELEGRAM_DRY_RUN` | `false` to allow real requests (default `true`). |
| `SPATIUM_TELEGRAM_BOT_TOKEN` | BotFather token. **Secret**: never logged, persisted, printed or backed up. |
| `SPATIUM_TELEGRAM_ALLOWED_CHAT_IDS` | Comma-separated positive private-chat IDs. |
| `SPATIUM_TELEGRAM_RECIPIENTS` | `ref:chatId` pairs, e.g. `owner:<id>`. The database stores only `owner`. |
| `SPATIUM_TELEGRAM_MAX_ATTEMPTS` | 1–20 (default 5). |
| `SPATIUM_TELEGRAM_REQUEST_TIMEOUT_MS` | 1000–60000 (default 10000). |
| `SPATIUM_TELEGRAM_MIN_INTERVAL_MS` | Per-pass pacing, ≥1000 (default 1100). |
| `SPATIUM_ENVIRONMENT` | `production` / `staging` / `development` / `test` / `demo`. |

Check with `telegram:validate-config`. It prints readiness and reasons only, never the token or chat IDs.

**Templates (`spatium-telegram-templates-v1`).**
- **Types:** system status, feed health, developing setup (labelled *OBSERVATION — not a signal*), qualified, triggered, invalidated, expired, stop adjusted, partial exit, rule exit, stop exit, final simulated outcome, suppression notice, test message.
- **Labelling:** every signal message says **SHADOW / SIMULATED** and *Not a real trade. No order was placed.*
- **Format:** HTML parse mode. All untrusted text is escaped, and only balanced `<b>`/`<i>`/`<code>` tags are emitted.
- **Determinism:** rendering is byte-identical for identical input.
- **Length:** the 4096-character limit is handled by controlled truncation. It keeps the title, instrument, time and risk labels, drops only whole middle lines, and adds a reference to the full report.
- **Exposed data:** no internal database IDs, secrets or owner preferences.

**Evidence limitation.** core.telegram.org could not be fetched from the build environment (DNS blocked). The Bot API contract above comes from established knowledge and must be re-verified against the current documentation before activation. The text limit and pacing are configurable.

## 4. Retention governance

**Data classes (engine `spatium-retention-engine-v1`):**

| Category | Classes |
|---|---|
| Source-derived market data (rights-aware) | historical candles, forward candles, 1m aggregates, fetch logs, trade-feed captures (files), metadata snapshots |
| SPATIUM-generated analytics | coverage reports, data-quality reports; **protected:** signals and lifecycle events, simulation records, portfolio/performance, report snapshots, publication projections |
| Governance evidence (protected) | instrument mappings, provider entitlements and history, security/audit (audit, alert and endpoint-access events) |
| Operational | notification attempts and state history (outbox intent rows stay), operational logs (health samples, connectivity qualifications), backup artifacts (protected manifests) |

**Rights-aware rules.**
- **Source-derived classes.** They are actioned only if every affected entitlement has `retention_permission = permitted`. Otherwise the class is blocked and flagged for owner/provider review.
- **New collection.** Migration 007 refuses new collection when the retention basis is not established (`retention_basis_not_established`).
- **Expiry and revocation.** These stop new collection. The plan flags the stored data for review, but expiry or revocation is **never** treated as permission to delete or retain.

**Policies.**
- Each version is immutable (SHA-256 checked).
- The official policy is `spatium-retention@draft-1`, with every period `null` (no invented periods) and action `retain`.
- Test-only policies are refused in production.

**Engine steps:**
1. `retention:plan` / `retention:dry-run`: read-only, recorded; shows candidate counts, earliest and latest timestamps, blockers, rights and review flags.
2. `retention:apply`: needs an approved policy, `SPATIUM_RETENTION_APPLY_ENABLED=true`, `--authorized-by` and `--authorization-ref`. It archives the rows to JSON lines (provenance plus SHA-256, written atomically and re-verified), then deletes exactly those rows inside the authorised run (the `vie.retention_run_id` setting checked by the `reject_mutation_unless_retention` trigger), and records `archived`/`deleted`/`skipped_*` actions and an audit event.
3. **Holds** (`retention:hold`) block a class until released.
4. `retention:reconcile` detects stuck or failed runs, missing or tampered archives, and deletions without archives.

**Protected tables** keep the unconditional append-only trigger:
- signal events, portfolio events and ledger;
- entitlement history and audit;
- report snapshots and publications.

**Partitioning.** None introduced. Table sizes should be measured from `pg_stat_user_tables` once real data exists.

## 5. Encrypted backups

**Interface.**
- `BackupDestination`: only `LocalDirectoryDestination` is implemented. An approved off-site destination (versioned, immutable object storage) implements the same `promote`/`writeManifest`/`fetch`/`list` contract later.
- `KeyProvider`: `EnvironmentKeyProvider` reads `SPATIUM_BACKUP_KEY_<REF>` (32-byte base64) and stands in for an approved KMS. `EphemeralKeyProvider` is for tests and CI only and is refused in production.

**Process (`runBackup`):**
1. Durable job lease (`backup_jobs`). A unique index allows one running job, and expired leases are reclaimed.
2. Schema and migration checksum validation, plus a `pg_dump` version check (must be ≥ the server major).
3. `REPEATABLE READ` snapshot. The integrity summary (per-table row count and content MD5, views, triggers, constraints, functions) and `pg_dump --snapshot` read the **same** snapshot of `vie` and `vie_pub`.
4. Required roles and grants captured (`vie_publication_reader` NOLOGIN; grants are in the dump).
5. Custom format (internally compressed).
6. AES-256-GCM encryption with the header as associated data.
7. Verification: decrypt round-trip hash equals the plaintext hash, and `pg_restore --list` is readable.
8. Atomic promotion (never overwrites).
9. The manifest is written and recorded (`backup_manifests`, append-only).
10. The job is completed.

A failed or interrupted run never replaces the previous verified backup, and retries are bounded at 3 attempts per job.

**Manifest contents:**
- backup ID; database name, system identifier and server version; schemas;
- migrations with checksums; creation time; build commit;
- format and compression; encryption algorithm, format, key provider and key *reference* (never the key);
- artifact size, SHA-256 and plaintext SHA-256;
- required roles; integrity summary; completion; destination; restore-test status.

**What is never in the artifact or manifest:** runtime secrets, Telegram tokens, exchange credentials, database passwords or key material. Tests check this.

**Scheduling.**
- `backup:schedule` creates daily jobs (`daily:YYYY-MM-DD`, with a 3-day look-back that reports missed slots).
- It runs only when `SPATIUM_BACKUP_SCHEDULE_ENABLED=true` **and** a destination and key are configured. Production readiness is refused in this build (no approved destination or KMS; docker tool mode and ephemeral keys are refused).
- The target remains: daily backups retained for ≥7 days, plus provider PITR where supported (provider not selected).

**Production prerequisite.** The worker image does not yet contain PostgreSQL 17 client tools. The host's `pg_dump` 16 is refused by the version check. A backup job image with `pg_dump` ≥ the server major is a hosting decision.

## 6. Automated restore verification

`backup:restore-test --backup-id <id>` (`restoreTest`):
- restores into a **new** database `spatium_restore_*`;
- refuses an existing name or the source;
- creates the required NOLOGIN roles;
- runs `pg_restore --single-transaction --exit-on-error --no-owner`;
- drops the disposable database afterwards.

**Checks (all must pass):**
1. Artifact checksum.
2. Authenticated decryption.
3. Plaintext hash.
4. Archive readability.
5. Database creation and restore.
6. Schemas.
7. Migrations versus the manifest and versus the migration files.
8. Every table's row count and content hash versus the backup-time snapshot (detects missing records).
9. Views, triggers, constraints and functions.
10. Publication-reader isolation: reads `vie_pub.v_status`; is denied on `vie.signals`, `vie.notification_outbox`, and writes to `vie_pub`.
11. Append-only enforcement.
12. Signal lifecycle replay against stored projections.
13. Portfolio SQL reconciliation.
14. Report snapshot content hashes.
15. Coverage report hashes.
16. Outbox consistency (expired leases at backup time are reported as recovery gaps).
17. Rights evidence (every entitlement has history).

The report (`spatium-restore-report-v1`) contains the backup ID, environment, target, start/end, checks, recovery gaps and overall result. It is stored append-only in `vie.restore_tests`; the source data is not changed (tested).

**Measured (local Docker PostgreSQL 17.12, synthetic test-only fixture):**

| Fixture | Encrypted artifact | Backup (incl. verification) | Restore + all checks | Result |
|---|---|---|---|---|
| 64 tables, 1,640 rows | 357,939 bytes | 480 ms | 777 ms | `passed` |

The test was repeated after a PostgreSQL restart with identical check results.

**This is a local restore test of SPATIUM's logical backup. It is not verification of a managed provider's backup or PITR process.**

## 7. Recovery and disaster recovery (runbook)

**Safe sequence:**
1. Stop or isolate the worker (`VIE_MODE=safe`, or stop the service). Keep the publication service disabled.
2. Preserve evidence: worker logs, `vie.audit_events`, `notification_state_events`, `backup_jobs`, provider status.
3. Select the latest **verified** backup (`backup:list`; status `verified`) whose restore test passed most recently.
4. Restore into a **new** database (`backup:restore-test --keep true`, or the same steps manually). Never restore over a live database.
5. Validate schemas and migration checksums (`schema-status` against the new database).
6. Run integrity and reconciliation checks (the restore report must be `passed`).
7. Confirm access controls (publication reader isolation; no new LOGIN roles).
8. Point a **non-production** worker at the restored database (`VIE_MODE=safe`, then `research` with Telegram disabled).
9. Run health checks (`ops:status`, `notifications:status`, `backup:status`).
10. Reconcile notifications with `notifications:reconcile`. `sending` with an expired lease becomes `delivery_unknown`; resolve each item manually and **never blindly resend**.
11. Record unrecoverable market-data gaps (`gaps`, `candles:status`). A gap is never filled with fabricated candles.
12. Obtain owner approval before any production cutover.

| Scenario | Response |
|---|---|
| Worker or database outage | Worker readiness goes `failing`. Leases expire safely: claimed items return to `pending`, sending items become `delivery_unknown`. Restart, then `notifications:reconcile`. |
| Corrupt or lost database | Sequence above, from the latest verified backup plus provider PITR when available. |
| Failed migration | Migrations run one per transaction with checksum validation. Fix forward, or restore the pre-migration backup into a new database. Down migrations are lossy (disposable databases only). |
| Broken artifact | `backup:verify` reports a checksum or readability failure. Use the previous verified backup (never pruned before a newer one verifies). |
| Expired key or failed decryption | Authenticated decryption fails closed. Restore the key reference from the KMS or secret store (key rotation keeps old references readable until all artifacts using them expire). Without the key the artifact is unrecoverable by design. |
| Failed restore | The disposable database is dropped and the failure recorded. The source is untouched. Investigate the reported check. |
| Outbox backlog after recovery | Drain only with a ready adapter. Priority order. `delivery_unknown` items need operator resolution. |
| Uncertain Telegram delivery after a crash | `delivery_unknown`, then `resolve-unknown` after checking the chat. |
| Market-data downtime | Gaps are recorded as unrecoverable where the source cannot backfill. S05 coverage integrity fails until resolved; nothing is fabricated. |
| Rights revocation during recovery | `rights:revoke` disables collection. The retention plan flags stored data for review; nothing is auto-deleted. |

**Proposed targets (not owner-approved, not provider-verified):**
- **RPO:** ≤ 24 h with daily logical backups alone; ≤ 5 min where the chosen provider offers PITR.
- **RTO:** ≤ 4 h to a verified, owner-approved cutover, dominated by human verification and approval. The technical restore plus verification should stay under 30 min for databases below ~10 GB.

Measurement so far covers only the 1,640-row fixture (sub-second). The targets must be re-measured on production-sized data with the chosen provider and accepted by the owner.

## 8. Health and readiness

`ops:status` and the research worker's health components (`notifications:outbox`, `notifications:telegram`, `backup`) expose:
- pending, claimed and per-state counts;
- oldest pending age, expired leases, delivery-unknown and dead-letter counts, last successful delivery;
- adapter readiness and reasons;
- backup last success, age, failures, last restore result;
- retention policy readiness and recent runs;
- problems against configured thresholds (`SPATIUM_OUTBOX_BACKLOG_MAX`, `SPATIUM_DEAD_LETTER_MAX`, `SPATIUM_BACKUP_MAX_AGE_HOURS` default 26).

Process liveness (the existing health snapshot) is distinct from subsystem readiness. None of this is exposed through the public performance API.

## 9. Test traceability

**Unit tests:**
- `test/notifications/telegram-and-templates.test.mjs`: cases 9, 11–13, 16–28, eligibility, alerts, mock.
- `test/worker/scope-and-secrets.test.mjs`: scope and secrets.

**PostgreSQL integration tests:**
- `test/integration/durability.integration.mjs`:
  - outbox, cases 1–15;
  - alerts;
  - retention, cases 29–36;
  - delivery end-to-end with a real PostgreSQL restart;
  - CLI fail-closed.
- `test/integration/backup.integration.mjs`:
  - backup, cases 37–43;
  - restore, cases 44–54;
  - backup/restore end-to-end repeated after a PostgreSQL restart.
- `test/postgres/smoke_007.sql`: transitions, immutability, retention gate, single running backup.


## Historical funding retention scope (migration 041)

The retention catalogue now includes `funding_history` and covers `funding_series`, `funding_rates` and `funding_rate_conflicts`. The current retention engine treats all three tables as non-deletable. The rights-aware plan includes funding-series entitlement bindings when checking retention permission. The official policy remains an unapproved draft with no retention periods; adding the tables to the catalogue does not authorize deletion or imply provider retention permission.


## Funding interval metadata evidence (migration 043)

- The rights-aware retention catalogue includes `funding_instrument_metadata_snapshots` in the `funding_history` class alongside `funding_series`, `funding_rates` and `funding_rate_conflicts`.
- All funding and metadata source tables are non-deletable under retention engine v1. The metadata row stores its exact Y11 entitlement ID; rights review and revocation are considered by the retention planner together with funding-series bindings.
- The official retention policy remains a draft with no approved period. The catalogue does not authorize deletion or imply provider retention permission.
