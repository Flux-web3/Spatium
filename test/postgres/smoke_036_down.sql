DO $$
DECLARE
  definition TEXT;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO definition
    FROM pg_constraint
    WHERE conrelid = 'vie.candle_series'::regclass AND conname = 'candle_series_identity';
  IF definition IS DISTINCT FROM 'UNIQUE (venue, product_type, symbol, timeframe, source_kind, purpose)' THEN
    RAISE EXCEPTION 'migration 036 rollback did not restore the legacy series identity: %', definition;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'vie.candle_series'::regclass
      AND tgname = 'candle_series_import_provider_identity'
      AND NOT tgisinternal
  ) THEN RAISE EXCEPTION 'migration 036 provider identity trigger remains after rollback'; END IF;
  IF to_regprocedure('vie.enforce_candle_import_provider_identity()') IS NOT NULL THEN
    RAISE EXCEPTION 'migration 036 provider identity function remains after rollback';
  END IF;
END $$;
