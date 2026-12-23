# Integrated recovery rehearsal (disposable PostgreSQL 17)

**This is local evidence, not production evidence.** Two throwaway containers stand in for production and for
the isolated restore server. No production system, Render service or GitHub environment was contacted.

Script: `scripts/ops/rehearse-recovery.sh <evidence-dir> [<built release tree>]`. It needs Docker, a built
repository (`npm run build`) and the PostgreSQL 17 client. It uses the real production scripts and SQL:
`scripts/ops/full-backup-oneoff.mjs`, `scripts/ops/decrypt-backup-artifact.mjs`,
`docs/release/sql/c1-*.sql`, and `admin.js migrate` / `schema-status`. For step J it uses the release
candidate's `admin.js migrate --plan true`.

## How the production state is reproduced
- **Server.** PostgreSQL 17 with real **pg_cron** (`postgresql-17-cron`), so migrations 026–028 schedule their real
  job (`spatium-liquidity-qualification`, 30 s).
- **Ledger.** Migrations 001–039 from `main`. The seven 019–025 ledger checksums are set to the values production
  recorded on 22 Dec, read from the C1 SQL itself.
- **Supabase apply log.** `supabase_migrations.schema_migrations` is rebuilt from the repository files, because the
  SQL production executed hashes to those files.
- **Data.** `scripts/ops/rehearsal/seed.sql` adds domain rows: 3 scanner markets on entitled venues, 864
  five-minute `scan_bars` and 2 `scan_requests`. A catalogue-driven pass then adds up to 3 rows to every other
  table whose constraints it can satisfy. **24 of 114 tables hold rows.** The rest are empty but are still compared
  table by table (row count and fingerprint).

- **Mirror rows (added 23 Dec 2026).** The seed also fills `market_candles`. Before that the table was empty here, which hid a
  defect: with rows present, the append-only check queried again after the refused `DELETE` had aborted the transaction
  (`25P02`), so the backup failed. Production has rows. The script is fixed, and step D now requires
  `vie.market_candles refused` in the report. **Steps A–K passed again with the fix, 26/26 restore checks.** The log below
  is the 22 Dec run.

## Result (22 Dec 2026, repository `b8bd195`, release tree `ecc34eb`)

```
SPATIUM recovery rehearsal — 2026-12-22T18:16:13Z — repository b8bd195
PASS A — ledger 001–039, schema-status invalid with checksum_mismatch on exactly 7 versions (019–025); data in 24/114 tables (scan_bars 864, scan_requests 2); pg_cron jobs: spatium-liquidity-qualification 30 seconds
PASS B — complete backup — tables: 114; cron jobs: 1; migration ledger rows: 39; checksum drift entries: 7
PASS C — 4 files, all AES-256-GCM artifacts; sha256sum -c OK before decryption
PASS D — result: passed (26/26 checks) (schema, data, policies, grants, functions, triggers, indexes, sequences, cron); decrypted dump sha256 equals the recorded plaintext hash; restored ledger byte-identical to the original (drift preserved)
PASS E — C1 committed
PASS F — exactly 7 checksum cells changed (019–025); versions and applied_at unchanged; the other 32 rows byte-identical
PASS G — post-check: 7/7 ledger checksums equal the applied SQL, originals preserved in the audit trail; schema-status ok
PASS H — ledger byte-identical to the original and to the backup copy (incl. applied_at); second rollback refused; drift back (status invalid)
PASS I — re-applied (ledger equals the first reconciliation); third apply refused; migrate applied 0; schema-status ok; audit: schema_migration.checksum_reconciled=14, schema_migration.checksum_reconciliation_reverted=7
PASS J — release tree ecc34eb: pending 040_strategy_neutral_evaluations,041_harden_function_search_path,042_fundamental_intelligence_foundation,043_fundamental_surge_context,044_fundamental_forecast_research,045_bound_baseline_mirror_retention,046_derive_baseline_5m_from_scan_bars,047_operational_health,048_surge_market_scope,049_public_surge_feed,050_storage_growth_control (appliesNothing=true; ledger unchanged)
PASS K — no deployment, cleanup, retention change or VACUUM was needed: table set, cron jobs and scan_bars rows unchanged; no Render or production call was made
REHEARSAL PASSED
```

## C1 and M1 through the release tools (added 23 Dec 2026)

The script now also runs C1 with `scripts/release/c1.mjs` and continues to level 044. All steps A–N passed locally on 23 Dec:

- **I:** `c1.mjs` applies C1 after the rollback; a second apply is refused.
- **L:** a transaction holding `vie.scan_markets` stops M1 at 043. 040–042 are complete, `schema-status` is ok, the same command
  resumes, and the postcheck is clean.
- **N:** a second full backup at level 044 (134 tables, 44 ledger rows, no drift) restores with 26 of 26 checks.
- **M:** the down files lead back to the reconciled 039 ledger and the exact 039 schema.
- **O** (added later on 23 Dec): `roles.mjs` at level 044 with real pg_cron and all of `platform.sql`: the check writes nothing, a wrong and a used code are refused, both login roles and the jobs are as planned, the schema is unchanged. `pg_net` is an empty stand-in, because the test image has no package for it.

## Negative control
One repository checksum in the C1 SQL was corrupted on purpose. A through D passed, and then C1 aborted inside its
transaction: `C1 aborted: applied SQL does not hash to the repository checksum for 025_volume_surge_thread_history`.
The rehearsal reported `FAIL E`. The SQL was then restored, so the rehearsal does detect a wrong reconciliation.

## Regression tests (run in CI; no Docker needed)
- `test/product/c1-sql-safety.test.mjs` (7 tests) pins C1's safety properties:
  - exactly 019–025, each new value equal to the sha256 of its repository file;
  - one transaction, timeouts, the ledger lock;
  - the only `UPDATE` is checksum-only and guarded by the recorded value; no DDL, delete or ledger insert;
  - every precondition and post-condition, and the audit fields;
  - a guarded, append-only rollback; a read-only post-check.

  Removing the recorded-value guard, also changing `applied_at`, removing the lock or deleting audit rows each
  fails the test.
- `test/product/full-backup-workflow.test.mjs` (7 tests) pins the workflow's gates:
  - manual dispatch only, from `main` only, with the exact confirmation string;
  - the `spatium-production` environment, a read-only token, pinned actions;
  - secrets only in the two steps that need them;
  - an upload of encrypted files only, after verification, never after a failure, kept for 30 days;
  - a read-only snapshot in the script, and coverage of `vie`, `vie_app`, `vie_pub`, `scan_bars`, `scan_requests`
    and `cron.job`.

  Adding a push trigger, removing the environment, or making the upload `always()` each fails the test.
- `test/product/full-backup-target.test.mjs` (9 tests): port 5432 only (session pooler or direct connection);
  both transaction poolers and any other project or host are refused; the password is never logged.

## What the rehearsal cannot show
- **Production data volume.** About 0.7 GB in production, against a few MB here. Duration and size on the GitHub
  runner are measured only by the real run.
- **Production roles and grants.** Supabase-managed roles are recreated as NOLOGIN stubs on restore.
- **Environment protection.** Whether `spatium-production` requires a reviewer cannot be checked from here.
- **The production secret.** That `SPATIUM_DATABASE_URL` uses port 5432 is enforced when the script runs, not
  checked in advance.
