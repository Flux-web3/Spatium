DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    REVOKE SELECT ON vie.funding_series, vie.funding_rates, vie.funding_rate_conflicts FROM vie_engine;
  END IF;
END $$;
DROP TRIGGER IF EXISTS funding_rate_conflicts_append_only ON vie.funding_rate_conflicts;
DROP TRIGGER IF EXISTS funding_rate_conflicts_rights_gate ON vie.funding_rate_conflicts;
DROP TRIGGER IF EXISTS funding_rates_append_only ON vie.funding_rates;
DROP TRIGGER IF EXISTS funding_rates_rights_gate ON vie.funding_rates;
DROP FUNCTION IF EXISTS vie.enforce_funding_rate_write_rights();
DROP TABLE IF EXISTS vie.funding_rate_conflicts;
DROP TABLE IF EXISTS vie.funding_rates;
DROP TRIGGER IF EXISTS funding_series_rights_gate ON vie.funding_series;
DROP TRIGGER IF EXISTS funding_series_identity_guard ON vie.funding_series;
DROP FUNCTION IF EXISTS vie.guard_funding_series_identity();
DROP FUNCTION IF EXISTS vie.enforce_funding_series_rights();
DROP TABLE IF EXISTS vie.funding_series;
