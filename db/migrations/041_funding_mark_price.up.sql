-- Migration 041: preserve exchange mark price at each funding settlement.
-- Binance supplies the markPrice used for the funding payment. Without this field,
-- the research ledger may have to approximate the notional price from a candle.
ALTER TABLE vie.funding_rates
  ADD COLUMN mark_price NUMERIC(50,30),
  ADD CONSTRAINT funding_rates_mark_price_positive CHECK (mark_price IS NULL OR mark_price > 0);

ALTER TABLE vie.funding_rate_conflicts
  ADD COLUMN existing_mark_price NUMERIC(50,30),
  ADD COLUMN observed_mark_price NUMERIC(50,30),
  ADD CONSTRAINT funding_rate_conflicts_existing_mark_price_positive
    CHECK (existing_mark_price IS NULL OR existing_mark_price > 0),
  ADD CONSTRAINT funding_rate_conflicts_observed_mark_price_positive
    CHECK (observed_mark_price IS NULL OR observed_mark_price > 0);

ALTER TABLE vie.funding_rate_conflicts
  DROP CONSTRAINT funding_rate_conflict_identity;
ALTER TABLE vie.funding_rate_conflicts
  ADD CONSTRAINT funding_rate_conflict_identity
  UNIQUE NULLS NOT DISTINCT (
    series_id, funding_time, existing_rate, observed_rate,
    existing_mark_price, observed_mark_price, page_sha256
  );
