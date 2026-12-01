ALTER TABLE vie.market_aggregates_1m
  DROP CONSTRAINT IF EXISTS market_aggregates_rpi_breakdown_consistent,
  DROP CONSTRAINT IF EXISTS market_aggregates_rpi_values_nonnegative,
  DROP COLUMN IF EXISTS rpi_unclassified_quote_turnover,
  DROP COLUMN IF EXISTS non_rpi_quote_turnover,
  DROP COLUMN IF EXISTS rpi_quote_turnover,
  DROP COLUMN IF EXISTS rpi_classification_status;
