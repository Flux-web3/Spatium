DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vie.funding_rates WHERE mark_price IS NOT NULL) OR
     EXISTS (SELECT 1 FROM vie.funding_rate_conflicts
              WHERE existing_mark_price IS NOT NULL OR observed_mark_price IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot downgrade migration 041 while funding mark-price evidence exists; preserve this settlement evidence and restore the migration instead.';
  END IF;
END $$;

ALTER TABLE vie.funding_rate_conflicts
  DROP CONSTRAINT funding_rate_conflict_identity;
ALTER TABLE vie.funding_rate_conflicts
  ADD CONSTRAINT funding_rate_conflict_identity
  UNIQUE (series_id, funding_time, existing_rate, observed_rate, page_sha256);
ALTER TABLE vie.funding_rate_conflicts
  DROP CONSTRAINT funding_rate_conflicts_existing_mark_price_positive,
  DROP CONSTRAINT funding_rate_conflicts_observed_mark_price_positive,
  DROP COLUMN existing_mark_price,
  DROP COLUMN observed_mark_price;
ALTER TABLE vie.funding_rates
  DROP CONSTRAINT funding_rates_mark_price_positive,
  DROP COLUMN mark_price;
