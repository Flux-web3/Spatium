DO $$
BEGIN
  IF to_regclass('vie.funding_series') IS NOT NULL OR to_regclass('vie.funding_rates') IS NOT NULL OR to_regclass('vie.funding_rate_conflicts') IS NOT NULL THEN
    RAISE EXCEPTION 'migration 038 funding tables were not rolled back';
  END IF;
END $$;
