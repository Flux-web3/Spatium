# Migration checksum reconciliation 019–025 (approval C1)

Status: **proposed. Nothing in production has been changed.** The SQL in `docs/release/sql/` was rehearsed locally only. Running it needs separate owner approval (C1). Run it after a verified full backup exists (PR #82).

## Problem

Production's `vie.schema_migrations` records checksums for 019–025 that match no repository file. Because of that:

- `applyMigrations` throws `Checksum mismatch for applied migration 019_…`, so migrations 040–050 cannot be applied.
- `validateSchema` reports `checksum_mismatch:019…025`. The daily database workflow's schema gate therefore fails, and **no scheduled production backup has succeeded since 10 Dec 2026 05:51 UTC**.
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

The rehearsal database was migrated from `main` through 039. It was given production's seven recorded checksums and a copy of the Supabase migration log containing the real applied SQL.

| Step | Result |
|---|---|
| Before | `schema-status` → `checksum_mismatch:019…025`; `migrate` → `Checksum mismatch for applied migration 019_crypto_only_market_universe` |
| Tamper guard (one row altered first) | Aborted: `ledger differs from the reviewed state for 022_user_volume_alert_budget`; nothing written |
| Apply | Committed; `schema-status` → `"status": "ok"`; `migrate` → nothing pending, no error |
| Re-run | Aborted (guarded) |
| `UPDATE vie.audit_events` | Rejected (`append-only`) |
| Post-check | 7 rows; the new checksum equals the applied SQL; the original is preserved in the audit event |
| Rollback | All 7 original values restored (verified); 7 `checksum_reconciliation_reverted` events appended; `schema-status` back to `checksum_mismatch` (as expected) |

## Order of operations (owner)

1. **A0′:** run and verify the one-off full backup (PR #82). Its encrypted report preserves the current ledger verbatim, drift included.
2. **C1:** run `c1-reconcile-019-025.sql` (SQL editor or `psql`), then `c1-postcheck-019-025.sql`, then the database workflow's `status` operation.
3. Only after that, with separate approvals: re-enable the daily backup (after fixing its clear-text manifest upload), then migrations M1–M4, then deploy.

## Recovery if something goes wrong
- **C1 fails mid-way:** the transaction rolls back and nothing changes.
- **C1 committed but needs undoing:** run `c1-rollback-019-025.sql`.
- **Worst case:** the A0′ backup holds the full ledger.
