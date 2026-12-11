DO $$
BEGIN
  IF to_regclass('vie.funding_instrument_metadata_snapshots') IS NOT NULL THEN
    RAISE EXCEPTION 'funding-specific metadata table was not rolled back';
  END IF;
END $$;
