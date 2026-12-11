DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vie.funding_instrument_metadata_snapshots) THEN
    RAISE EXCEPTION 'Cannot downgrade migration 040 while funding metadata snapshots exist; preserve this source evidence and restore the migration instead.';
  END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    REVOKE SELECT ON vie.funding_instrument_metadata_snapshots FROM vie_engine;
  END IF;
END $$;
DROP TRIGGER IF EXISTS funding_instrument_metadata_append_only ON vie.funding_instrument_metadata_snapshots;
DROP TRIGGER IF EXISTS funding_instrument_metadata_rights_gate ON vie.funding_instrument_metadata_snapshots;
DROP FUNCTION IF EXISTS vie.enforce_funding_instrument_metadata_rights();
DROP TABLE IF EXISTS vie.funding_instrument_metadata_snapshots;
