-- Rollback smoke for 045: market_candles is unconditionally append-only again.
\set ON_ERROR_STOP on
DO $test$
BEGIN
  IF to_regprocedure('vie.guard_market_candle_mutation()') IS NOT NULL OR to_regprocedure('vie.scan_mirror_retention_days()') IS NOT NULL THEN
    RAISE EXCEPTION 'migration 045 rollback left its functions behind';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                  WHERE t.tgrelid = 'vie.market_candles'::regclass AND t.tgname = 'market_candles_append_only'
                    AND p.proname = 'reject_mutation' AND NOT t.tgisinternal) THEN
    RAISE EXCEPTION 'market_candles_append_only does not use vie.reject_mutation after rollback';
  END IF;
  IF vie.scan_prune() ? 'mirrorCandles' THEN RAISE EXCEPTION 'scan_prune still prunes the mirror after rollback'; END IF;
END
$test$;
