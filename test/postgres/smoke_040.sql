DO $$
BEGIN
  IF to_regclass('vie.funding_instrument_metadata_snapshots') IS NULL THEN
    RAISE EXCEPTION 'funding-specific metadata snapshot table is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid='vie.funding_instrument_metadata_snapshots'::regclass
       AND tgname='funding_instrument_metadata_rights_gate' AND NOT tgisinternal
  ) THEN RAISE EXCEPTION 'funding-specific metadata rights gate is missing'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid='vie.funding_instrument_metadata_snapshots'::regclass
       AND tgname='funding_instrument_metadata_append_only' AND NOT tgisinternal
  ) THEN RAISE EXCEPTION 'funding-specific metadata append-only guard is missing'; END IF;
END $$;
