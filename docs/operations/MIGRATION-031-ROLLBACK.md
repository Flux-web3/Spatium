# Migration 031 rollback is one-way

Status: known limitation, found 12 Dec 2026 while wiring migrations 029–035 into
`test/postgres/validate-migrations.sh` (they had smoke files but were never replayed).

## What happens

- `031_live_5m_baseline_series.down.sql` keeps the append-only 5m candles and **disables**
  their series (`collection_enabled=false`, `source_endpoint='disabled'`). It does not delete them.
- Re-applying `031_..._up.sql` inserts series with `ON CONFLICT DO NOTHING`, so the disabled
  series stay disabled. Its eight-day backfill from `vie.scan_bars` is then refused by
  `vie.enforce_candle_write_rights` ("collection is not enabled"), and the migration aborts.

## Why the file is not edited

031 is applied in production. Its checksum is pinned in `vie.schema_migrations`, and the runtime,
backup and readiness checks refuse checksum drift. Editing the file would break production
integrity checks without changing production state.

## If 031 must ever be rolled back and re-applied

This is an owner-approved production operation only. Do not run it as part of a normal deploy.

1. Take and verify an encrypted backup (`vie:backup`), then restore-test it.
2. After 031 down, re-enable the disabled 5m series in the same transaction as the re-apply.
   The rights gate still applies, so this succeeds only while the venue/product entitlement
   currently permits `private_forward_research` klines collection.
3. Re-apply 031 and run `test/postgres/smoke_031.sql` against the database.

The validator exercises 031 up → smoke, and 031 down only once, in the final teardown.
