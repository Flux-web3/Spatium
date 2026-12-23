# Migration checksum reconciliation 019–025 (approval C1)

Status: **applied to production on 23 Dec 2026 at 13:47:56 UTC** (run 51343781546, `c1-apply`, after backup run 51341553346). The rest of this document describes the state before that and the reasons. C1 is not run again. Its workflow is now *SPATIUM production database* (`.github/workflows/spatium-production-database.yml`), where `c1-check` reports the state: [C1-M1-RUNBOOK.md](C1-M1-RUNBOOK.md).

## Problem

Production's `vie.schema_migrations` records checksums for 019–025 that match no repository file. Because of that:

- `applyMigrations` throws `Checksum mismatch for applied migration 019_…`, so migrations 040–050 cannot be applied.
- `validateSchema` reports `checksum_mismatch:019…025`. The schema gate of the daily database backup (its schedule was removed on 23 Dec) therefore failed, and **no scheduled production backup has succeeded since 10 Dec 2026 05:51 UTC**.
- The engine `backup:run` and the 26-check `restore.ts` refuse the drift too.

All other ledger rows (001–018 and 026–039) match the repository.

## Per-migration reconciliation

The repository checksum is the same at `main` (`8801c02`) and at PR #80's head (`ecc34eb`). "Applied SQL" is the statement text that Supabase's own migration log (`supabase_migrations.schema_migrations`) stored at the moment of application. Its `version` timestamp is the same second as the `vie.schema_migrations.applied_at` value.

| Migration | Recorded checksum (production) | Repository checksum | sha256 of applied SQL (Supabase log) | Supabase log version | Recovered historical file matching the recorded value |
|---|---|---|---|---|---|
| 019_crypto_only_market_universe | `5b7bf24c1e357b7c8add084423cb5ac3410c2f02145de9adfd6a7790097a6ac0` | `8425582edf2219693627cc45eea13859368eef9a03c05ab86e94b98f7ec39889` | `8425582edf2219693627cc45eea13859368eef9a03c05ab86e94b98f7ec39889` ✅ = repository | 20261210071116 | none |
| 020_product_market_catalogue | `b8e00a2da3286e8242cc111fbac022d2e1c28f08bbd5e6323d9e25731825776b` | `deafa25b0959dc4aeb2b84be3c03ca37ac2f6df01f4919aeb734f5ecdd9b7e5d` | `deafa25b0959dc4aeb2b84be3c03ca37ac2f6df01f4919aeb734f5ecdd9b7e5d` ✅ = repository | 20261210071129 | none |
| 021_user_volume_alert_controls | `249dc3ef4db4b7f5c01e35dfed775d71f7ced2f007565e12081ce13cf41541d0` | `e014758d8dd3649dbd28f01c6eb32879842cd938cde239f47e7c17dd45451538` | `e014758d8dd3649dbd28f01c6eb32879842cd938cde239f47e7c17dd45451538` ✅ = repository | 20261210071132 | none |
| 022_user_volume_alert_budget | `a6154aa820aab517716abb489d05e306a4d1c39d4281a8fbc2a9bdc9c7af0d80` | `ad223aab8fb63f0144f76141b149368ce66666d82ae1d6a4528a965e55f04ef0` | `ad223aab8fb63f0144f76141b149368ce66666d82ae1d6a4528a965e55f04ef0` ✅ = repository | 20261210071135 | none |
| 023_cross_exchange_alert_grouping | `abf0a03b6d2cb6568590df4f787d72bb05c124402e45ece5fa6d60f37174878e` | `96053507bba73f0e531b325df43266621471f5c858ad9b2cd6e43c585d06b73e` | `96053507bba73f0e531b325df43266621471f5c858ad9b2cd6e43c585d06b73e` ✅ = repository | 20261210071215 | none |
| 024_extended_volume_baselines_and_severity | `bcd339b15ca65cd54bbf5b0016e65524731807e69753cdd12db7348152a6aa29` | `74d5f28f2a497a6ee79c1d5d84c39f72a0e51cf4b826576e7a1f4f785b1657dc` | `74d5f28f2a497a6ee79c1d5d84c39f72a0e51cf4b826576e7a1f4f785b1657dc` ✅ = repository | 20261210071219 | none |
| 025_volume_surge_thread_history | `b0ddc64f3a53238279c8b534f3968bde3181011d19e71e656bfde9b3d67613d5` | `2f39d3cbb8c7b887121a605f97636c623434716314797b3db35d79ac2609969a` | `2f39d3cbb8c7b887121a605f97636c623434716314797b3db35d79ac2609969a` ✅ = repository | 20261210071222 | none |

## Evidence

1. **The SQL that actually ran equals the repository files byte for byte, for all seven migrations.**
   - The production query read `supabase_migrations.schema_migrations.statements` (read-only).
   - Each migration has one statement, and its sha256 equals the repository checksum.
   - The decoded text is identical to `db/migrations/<version>.up.sql` on `main` and on PR #80.
   - The text also exists in Git history (introduced in `7b0aa0b`, and in `1c54f1e` for 019, at 10 Dec 07:01 and 07:11 UTC, minutes before the 07:11–07:12 application).
2. **The live schema matches a clean build.** 26 object fingerprints were compared between production and a fresh PostgreSQL 17 database migrated from `main` through 039, and all 26 are identical. They cover every object 019–025 creates or alters:
   - the functions `scan_detect`, `scan_excluded_base`, `scan_rank_tickers`, `scan_create_surge_rule`, `scan_update_surge_rule` and `volume_alert_targets_min_30` (full definitions);
   - the view `v_market_catalogue`;
   - the column sets and constraint sets of the 8 affected tables;
   - 3 indexes.
3. **The recorded values cannot be traced to a file.** None of them matches:
   - any of 879 migration blobs across all refs, PR heads and unreachable objects (1,506 commits);
   - CRLF, LF, trailing-newline, BOM or whitespace variants;
   - the applied SQL with or without its trailing ledger `INSERT`;
   - sha3 or blake2 hashes;
   - name-prefixed or up+down concatenations.

   The local worktrees and temporary migration copies hold only repository versions.
4. **How the drift happened (inferred, not proven).**
   - Each applied statement ends with `INSERT INTO vie.schema_migrations(version) VALUES (…)`, which writes the row with `checksum = NULL`.
   - `applyMigrations` later back-fills NULL checksums from whatever files the running build contains (`UPDATE … WHERE checksum IS NULL`).
   - (Fixed: the runner now records each checksum in the migration's own transaction and refuses a ledger with missing ones.)
   - So the 019–025 values were most likely back-filled by a process whose files differed from every committed version: an uncommitted working tree, or a build artifact.
   - The 10 Dec GitHub run logs have expired, so the back-filling process cannot be identified. This uncertainty is recorded in the audit payload.

**Conclusion.** The recorded checksums describe a file nobody can produce. The repository checksums describe the SQL production demonstrably executed. Reconciling to the repository values corrects the ledger; it does not paper over a schema difference.

## Proposed change (C1)

The change rewrites the seven `checksum` cells to the repository values. It runs in **one transaction**, with `lock_timeout` 5 s and `statement_timeout` 60 s, and it **fails closed** if any check fails:

1. Each row must still hold the exact recorded value reviewed on 22 Dec, so nothing has changed since review.
2. The applied SQL in Supabase's log must still hash to the repository checksum.
3. No earlier reconciliation event may exist.

Before the update, it appends one event per version to `vie.audit_events` (`schema_migration.checksum_reconciled`). That table already exists and is append-only: trigger `audit_events_append_only` rejects UPDATE and DELETE, and it currently holds 0 rows. Each event stores:

- the original checksum and its `applied_at`;
- the new checksum and the approval ID;
- the evidence: the Supabase log version, the sha256 of the applied SQL, and the repository file;
- an explicit note that the origin of the original value is unknown.

**No DDL, no data change, and no new objects.** The originals are kept permanently.

| File | Purpose |
|---|---|
| `sql/c1-reconcile-019-025.sql` | The change |
| `sql/c1-postcheck-019-025.sql` | Read-only verification; then run `schema-status`, which must return `"status": "ok"` |
| `sql/c1-rollback-019-025.sql` | Restores the original seven values from the audit events and appends a `…_reverted` event per version. Guarded: it aborts unless exactly 7 reconciliation events exist and the ledger still holds the reconciled values. |

### Rejected alternative
Teaching `validateSchema` and `applyMigrations` to accept an "approved drift" list. That would leave a ledger that disagrees with the executed SQL forever, weaken a release gate in code, and need a deploy before migrations could run. The evidence shows the ledger is the thing that is wrong.

## Local rehearsal (PostgreSQL 17, not production evidence)

The rehearsal database was migrated from `main` through 039. It was given production's seven recorded checksums and a copy of the Supabase migration log containing the real applied SQL. The hardened scripts were rehearsed on 22 Dec, and every step behaved as designed:

| # | Step | Result |
|---|---|---|
| 0 | Before | `schema-status` → `invalid` (`checksum_mismatch:019…025`); `migrate` refuses |
| 1 | One row tampered first | Aborted: `ledger differs from the reviewed state for 022_user_volume_alert_budget`; 0 audit rows |
| 2 | Extra (valid) ledger row present | Aborted: `the ledger is not the reviewed 39-version ledger`; 0 audit rows |
| 3 | Run with psql **without** `ON_ERROR_STOP` and a failing check | Aborted; the 3 following statements were refused (`transaction is aborted`); 0 audit rows; ledger unchanged |
| 4 | Apply | Committed; `schema-status` → `ok`. Exactly the 7 rows 019–025 changed, and only their checksum (`applied_at` kept) |
| 5 | Re-run | Aborted |
| 6 | Rollback | Committed; the ledger is **byte-identical to the original**, `applied_at` included; `schema-status` → `invalid` again |
| 7 | Rollback again | Aborted: `the latest reconciliation was already reverted` |
| 8–9 | Re-apply, then roll back again | Both succeed; each rollback reverts only the latest batch, and the ledger is identical to the original |
| 10 | `UPDATE` / `DELETE` on `vie.audit_events` | Rejected (`append-only`) |
| 11 | Final apply, then post-check, then `migrate` | The new checksum equals the applied SQL for all 7; originals kept in the audit payload; `schema-status` → `ok`; `migrate` applies nothing |

## Independent SQL review (22 Dec)

- **Write surface.**
  - The only change to migration history is `UPDATE vie.schema_migrations SET checksum = … WHERE version = <one of 7> AND checksum = <reviewed value>`.
  - There is no `INSERT` into or `DELETE` from the ledger, and no DDL on any persistent object (the temporary tables are dropped at commit).
  - `supabase_migrations` is only read.
  - The table has no triggers that could cascade.
  - The other 32 rows are fingerprinted (version, checksum, `applied_at`) before the change and compared after it; any difference aborts.
- **Transaction.**
  - The script has its own `BEGIN` and `COMMIT`.
  - `lock_timeout` is 5 s and `statement_timeout` 60 s.
  - The lock is `SHARE ROW EXCLUSIVE` on the ledger: it blocks concurrent writers such as `migrate` but lets readers through.
  - Any failed check raises an exception, so the transaction aborts, even without `ON_ERROR_STOP` (step 3).
- **Preconditions.**
  - Exact recorded values for the 7 rows.
  - The applied SQL in Supabase's log hashes to the repository checksum.
  - The ledger holds exactly 39 rows ending at 039.
  - No unreverted earlier reconciliation.
- **Post-conditions.**
  - Exactly 7 rows hold the repository checksum.
  - Exactly 7 audit events were written in this transaction (`event_time = now()`).
  - The other 32 rows are unchanged.
- **Audit content.** Each event records the approval ID, the previous and new checksums, the previous `applied_at`, the Supabase log version, the sha256 of the applied SQL, the repository file, the reviewer finding, an explicit note that the original value's origin is unknown, `executed_by` (`current_user`), and the document path.
- **Rollback.**
  - It is guarded: it needs exactly 7 distinct events in the latest batch, a latest batch that has not already been reverted, and a ledger still holding the reconciled values.
  - It restores the previous values and checks them afterwards.
  - It appends a revert event per version; the audit trail is never rewritten.
- **Verdict: safe to run once approved, after a verified backup.**

## Order of operations (owner)

1. **A0′:** run and verify the one-off full backup (PR #82). Its encrypted report preserves the current ledger verbatim, drift included.
2. **C1:** database workflow, `c1-check`, then `c1-apply`. It runs `c1-reconcile-019-025.sql` unchanged after checking the backup, the typed confirmation and the state of the ledger, and verifies the result. Do not paste the SQL by hand: nothing would then check A0′.
3. Only after that, with separate approvals: migrations M1–M3 in order ([PRODUCTION-PREFLIGHT.md](PRODUCTION-PREFLIGHT.md)). The database workflow's `backup` works again after C1, but only when started by hand: PR #84 removed its schedule.

## Recovery if something goes wrong
- **C1 fails mid-way:** the transaction rolls back and nothing changes.
- **C1 committed but needs undoing:** run `c1-rollback-019-025.sql`. Only at level 039: it refuses once 040 is applied.
- **Worst case:** the A0′ backup holds the full ledger.
