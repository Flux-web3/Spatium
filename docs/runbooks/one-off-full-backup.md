# One-off full production backup (workflow `spatium-full-backup.yml`)

Status: **proposed, not run.** Merging and dispatching are separate owner approvals. The earlier A0 approval does not cover this workflow.

## What it does

1. **Checks the target and connection mode.** The source must use **port 5432**: the shared session pooler (`<region>.pooler.supabase.com`, user `postgres.<ref>`) or a direct connection (`db.<ref>.supabase.co`). Port 6543 is refused on either host, because the shared Supavisor and the dedicated PgBouncer both run in transaction mode there and cannot share a snapshot with `pg_dump` (`test/product/full-backup-target.test.mjs`). The log states `session pooler` or `direct connection`.
    The source URL must name Supabase project `xvlahjereqrwamjhnqhc`, as session-pooler user `postgres.<ref>` on `*.pooler.supabase.com`, port 5432. Port 6543 is refused. The direct host `db.<ref>.supabase.co` passes the name check, but it has no IPv4 address without Supabase's paid add-on, and GitHub-hosted runners are IPv4-only, so the script refuses it before connecting. Anything else is refused. Error output in the (public) log is reduced to error lines with values removed. TLS is `verify-full` against the committed Supabase root CA.
2. **Opens a read-only source session.**
   - It sets `default_transaction_read_only = on` and `statement_timeout = 0`.
   - It reads everything inside one `REPEATABLE READ, READ ONLY` transaction and exports that transaction's snapshot.
   - Before and after the run it records the row counts of `vie.backup_jobs`, `vie.backup_manifests`, `vie.restore_tests` and `vie.schema_migrations`, plus the newest `backup_jobs.updated_at`. Check `source_not_written` fails if any of them changed.
3. **Dumps, sharing that snapshot:**
   - `pg_dump --format=custom --schema=vie --schema=vie_app --schema=vie_pub`. No table is excluded, so `vie.scan_bars` and `vie.scan_requests` are included in full, with all DDL, indexes, constraints, triggers, policies, row-level security (RLS) settings and grants.
   - `pg_dump --data-only --table=cron.job`, which holds every pg_cron job definition.
   - A configuration snapshot (JSON):
     - server version, extensions, publications;
     - roles and their attributes, and role memberships (no passwords);
     - role settings and non-default `pg_settings`, with names matching password, secret, key, token or ssl_ removed;
     - the cron jobs (name, schedule, active flag, SHA-256 of the command);
     - the migration ledger with its **recorded** checksums, and the 019–025 checksum drift against the repository.
4. **Fingerprints every table** with the row count plus a 120-bit order-independent sum of per-row md5 values. Nothing is sorted, so the query cannot spill sort files onto production's nearly full disk. That is why this is used instead of the daily engine's ordered `string_agg` md5.
5. **Encrypts on the runner** with AES-256-GCM, using the existing `spatium-backup-encryption-v1` format and the owner's `SPATIUM_BACKUP_KEY_PRODUCTION`, before anything is uploaded. Plaintext files are deleted, and the upload directory is checked to hold only encrypted files plus `SHA256SUMS`.
6. **Restores into an isolated PostgreSQL 17** service container on localhost. Remote restore targets are refused. The steps are:
   - verify the SHA-256 of each artifact;
   - decrypt with authentication and check the plaintext SHA-256;
   - create the roles named in the grants and policies, as `NOLOGIN` without passwords;
   - run `pg_restore --single-transaction --exit-on-error`;
   - compare the restored copy with the source capture:
     - every table: row count and fingerprint;
     - the lists of views, materialized views, functions with arguments, triggers with their enabled state, constraints, indexes, policies, RLS flags and sequence positions;
     - the migration ledger, kept verbatim, drift included;
   - run every view (read paths);
   - check the append-only guards still refuse a DELETE (inside a rolled-back transaction, on the restored copy);
   - restore the cron definitions into a scratch table and compare them;
   - decrypt and parse the configuration snapshot.
7. **Uploads** the encrypted artifacts, the encrypted report (manifest, per-table results, write evidence, drift) and `SHA256SUMS` as artifact `spatium-full-backup-<run id>`, with `retention-days: 30`.

## Security review

| Topic | Assessment |
|---|---|
| **Production writes** | None. The session is read-only and the dump runs in a read-only transaction. Unlike `backup:run`, no job or manifest row is written. The `source_not_written` check enforces this, and the script contains no INSERT/UPDATE/DELETE/DDL aimed at the source. All DDL in it (CREATE DATABASE/ROLE/SCHEMA/TABLE/SEQUENCE) runs against the local restore container. |
| **Migrations, cleanup, VACUUM** | None in the workflow or the script. |
| **Target** | The project ref is checked on the URL itself, and TLS is `verify-full` with the committed CA, so a wrong host or project fails closed. |
| **Credentials** | Taken only from `spatium-production` environment secrets. Nothing prints them: GitHub masks secret values, and the script strips the password from any tool error. The key is never written to disk; the local test confirmed it appears in no log or artifact. |
| **Encryption** | AES-256-GCM with a random 12-byte IV per file. The header is authenticated as associated data, so a modified header, ciphertext or tag fails to decrypt. The key stays with the owner; GitHub holds only ciphertext. |
| **Public repository** ⚠ | Workflow logs and artifacts in a public repository can be read and downloaded by others; GitHub cannot restrict artifact access per user. Mitigations: everything is encrypted, including the manifest and the restore report, and logs show only pass/fail lines, table and job counts, sizes and SHA-256 values. Retention is 30 days. Optionally, delete the artifact once it is copied to your offsite store (Actions → run → Artifacts → delete). |
| **Who can run it** | `workflow_dispatch` only, only from `main`, only with the exact confirmation string, and only with access to the `spatium-production` environment. The run itself checks the settings of that environment and its approval, and refuses if they are wrong ([production access](../release/PRODUCTION-ACCESS.md)). |
| **Supply chain** | Actions are pinned to the same commit SHAs as the existing workflows. `persist-credentials: false`. `permissions: contents: read, actions: read`. |
| **Load on production** | One full sequential read of the three schemas for the fingerprints, plus one for `pg_dump`: roughly 2 × 0.75 GB of reads, no sorts and no temp files. Run it away from the cron minutes (:23, :37) for comfort. |
| **Concurrency** | Shares the `spatium-database` concurrency group, so it never overlaps the existing database workflow. |
| **Not covered** | Supabase platform schemas (`auth` with 59 rows, `storage`, `realtime`, `vault`, ...), role passwords, and point-in-time recovery. This is a logical backup. |

### The database workflow's own `backup` (fixed by PR #84)
Until PR #84, the database workflow (then `spatium-database.yml`) uploaded its manifest **unencrypted** and restored onto the production cluster. It now encrypts every file before upload, restores only into a throwaway PostgreSQL 17 on the runner, and has no schedule. It is an operational backup without the 5-minute scan data; it does not replace this one-off full backup.

## How to run it (owner)

1. Merge this PR, which is a separate approval.
2. Actions → *SPATIUM one-off full production backup* → Run workflow (branch `main`) → type `full-backup xvlahjereqrwamjhnqhc`.
3. Download artifact `spatium-full-backup-<run id>` and check it with `sha256sum -c SHA256SUMS`.
4. Decrypt on your own machine:
   ```sh
   SPATIUM_BACKUP_KEY_PRODUCTION="$(cat key.b64)" node scripts/ops/decrypt-backup-artifact.mjs <artifact> <output>
   ```
   Start with the `.report.` artifact. It holds every check, every table's row count and fingerprint, the write evidence and the checksum drift.
5. Copy the four artifacts to your offsite store, and keep the key separately.

To restore Supabase from it, follow [supabase-restore.md](supabase-restore.md). The restore in the workflow proves the file, not that procedure.

## Local evidence (not CI or production evidence)

Two disposable PostgreSQL 17 containers were used, with the source migrated through 039. The source was seeded with 20,000 `scan_bars` rows, 1 `scan_requests` row, a `cron.job` table holding 2 jobs, and a deliberate checksum change on migration 019.

| Test | Result |
|---|---|
| Full run | **26/26 checks passed**; `sha256sum -c` OK on every artifact |
| Decrypted report | `scan_bars` 20,000 and `scan_requests` 1 match; `writeEvidence` before = after; drift recorded as `019_crypto_only_market_universe` |
| Production mode with a non-Supabase URL | Refused |
| Remote restore target | Refused |
| Wrong key | Decryption fails and leaves no partial output |
| `pg_dump` older than the server (16 against 17) | Refused |
| Key leakage | The key appears in no log line or artifact |
