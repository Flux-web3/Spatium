-- Migration 050 rollback smoke: objects gone, 045 guard semantics and 046 diagnostics restored.
\set ON_ERROR_STOP on
DO $test$
DECLARE v JSONB;
BEGIN
  IF to_regclass('vie.storage_samples') IS NOT NULL OR to_regclass('vie.storage_cleanup_runs') IS NOT NULL THEN RAISE EXCEPTION '050 tables remain'; END IF;
  IF to_regprocedure('vie.retire_redundant_mirror_candles(integer, boolean)') IS NOT NULL THEN RAISE EXCEPTION 'cleanup function remains'; END IF;
  IF pg_get_functiondef('vie.guard_market_candle_mutation()'::regprocedure) LIKE '%mirror_dedup%' THEN RAISE EXCEPTION 'guard still admits 050 deletes'; END IF;
  v := vie.storage_diagnostics();
  IF v ? 'forecast' OR NOT (v ? 'storedMirrorRowsDuplicatingScanBars') THEN RAISE EXCEPTION 'diagnostics not restored to 046: %', v; END IF;
  IF EXISTS (SELECT 1 FROM vie.schema_migrations WHERE version = '050_storage_growth_control') THEN RAISE EXCEPTION 'version row remains'; END IF;
END
$test$;
