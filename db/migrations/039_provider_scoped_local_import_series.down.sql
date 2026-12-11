DROP TRIGGER IF EXISTS candle_series_import_provider_identity ON vie.candle_series;
DROP FUNCTION IF EXISTS vie.enforce_candle_import_provider_identity();

ALTER TABLE vie.candle_series DROP CONSTRAINT candle_series_identity;
-- This downgrade fails when provider-distinct series with an otherwise
-- identical identity exist; silently merging independent archives is unsafe.
ALTER TABLE vie.candle_series
  ADD CONSTRAINT candle_series_identity
  UNIQUE (venue, product_type, symbol, timeframe, source_kind, purpose);
