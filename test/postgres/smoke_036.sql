DO $$
DECLARE
  definition TEXT;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO definition
    FROM pg_constraint
    WHERE conrelid = 'vie.candle_series'::regclass AND conname = 'candle_series_identity';
  IF definition IS DISTINCT FROM 'UNIQUE (venue, product_type, symbol, timeframe, source_kind, purpose, provider)' THEN
    RAISE EXCEPTION 'provider-scoped candle series identity is missing: %', definition;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'vie.candle_series'::regclass
      AND tgname = 'candle_series_import_provider_identity'
      AND NOT tgisinternal
  ) THEN RAISE EXCEPTION 'archive provider/entitlement identity trigger is missing'; END IF;
END $$;
