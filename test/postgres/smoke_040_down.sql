DO $$
DECLARE function_body TEXT;
BEGIN
  SELECT pg_get_functiondef('vie.enforce_candle_write_rights()'::regprocedure) INTO function_body;
  IF function_body LIKE '%bybit-public-trades%' OR function_body LIKE '%archive_dataset%' THEN
    RAISE EXCEPTION 'migration 040 provider-specific archive dataset logic was not rolled back';
  END IF;
END $$;
