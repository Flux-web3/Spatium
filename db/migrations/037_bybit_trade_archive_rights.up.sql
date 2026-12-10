-- Migration 037: Bybit trade archives produce historical candles through the trades dataset.
-- Binance Vision/CDD candle archives continue to use klines/archive_download.
CREATE OR REPLACE FUNCTION vie.enforce_candle_series_rights() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  refusal TEXT;
  archive_dataset TEXT;
BEGIN
  IF NEW.collection_enabled THEN
    refusal := vie.entitlement_refusal(NEW.entitlement_id, NEW.venue, NEW.product_type, 'klines', 'public_rest', NEW.purpose, now());
    IF refusal IS NOT NULL THEN
      RAISE EXCEPTION 'Candle collection for %/%/% refused: %', NEW.venue, NEW.product_type, NEW.symbol, refusal USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.source_kind = 'local_import' AND NEW.entitlement_id IS NOT NULL THEN
    archive_dataset := CASE WHEN NEW.provider = 'bybit-public-trades' THEN 'trades' ELSE 'klines' END;
    refusal := vie.entitlement_refusal(NEW.entitlement_id, NEW.venue, NEW.product_type, archive_dataset, 'archive_download', NEW.purpose, now());
    IF refusal IS NOT NULL THEN
      RAISE EXCEPTION 'Archive import entitlement for %/%/% (% dataset) refused: %',
        NEW.venue, NEW.product_type, NEW.symbol, archive_dataset, refusal USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION vie.enforce_candle_write_rights() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  s RECORD;
  refusal TEXT;
  archive_dataset TEXT;
BEGIN
  SELECT * INTO s FROM vie.candle_series WHERE series_id = NEW.series_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown candle series %', NEW.series_id USING ERRCODE = '23503'; END IF;
  IF s.source_kind = 'fixture' THEN
    RETURN NEW;
  ELSIF s.source_kind = 'exchange_rest' THEN
    IF NOT s.collection_enabled THEN
      RAISE EXCEPTION 'Exchange candles refused: collection is not enabled for series %', s.series_id USING ERRCODE = '23514';
    END IF;
    refusal := vie.entitlement_refusal(s.entitlement_id, s.venue, s.product_type, 'klines', 'public_rest', s.purpose, now());
  ELSE
    archive_dataset := CASE WHEN s.provider = 'bybit-public-trades' THEN 'trades' ELSE 'klines' END;
    refusal := vie.entitlement_refusal(s.entitlement_id, s.venue, s.product_type, archive_dataset, 'archive_download', s.purpose, now());
  END IF;
  IF refusal IS NOT NULL THEN
    RAISE EXCEPTION 'Candle write refused for series % (% dataset): %', s.series_id,
      CASE WHEN s.source_kind = 'local_import' THEN archive_dataset ELSE 'klines' END, refusal USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
