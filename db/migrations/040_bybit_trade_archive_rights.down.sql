-- Restore the provider-neutral archive rule from migration 006.
CREATE OR REPLACE FUNCTION vie.enforce_candle_series_rights() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE refusal TEXT;
BEGIN
  IF NEW.collection_enabled THEN
    refusal := vie.entitlement_refusal(NEW.entitlement_id, NEW.venue, NEW.product_type, 'klines', 'public_rest', NEW.purpose, now());
    IF refusal IS NOT NULL THEN
      RAISE EXCEPTION 'Candle collection for %/%/% refused: % (requires an approved, current klines public_rest entitlement for this venue, product, purpose and territory)',
        NEW.venue, NEW.product_type, NEW.symbol, refusal USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.source_kind = 'local_import' AND NEW.entitlement_id IS NOT NULL THEN
    refusal := vie.entitlement_refusal(NEW.entitlement_id, NEW.venue, NEW.product_type, 'klines', 'archive_download', NEW.purpose, now());
    IF refusal IS NOT NULL THEN RAISE EXCEPTION 'Archive import entitlement for %/%/% refused: %', NEW.venue, NEW.product_type, NEW.symbol, refusal USING ERRCODE = '23514'; END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION vie.enforce_candle_write_rights() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE s RECORD; refusal TEXT;
BEGIN
  SELECT * INTO s FROM vie.candle_series WHERE series_id = NEW.series_id;
  IF s.source_kind = 'fixture' THEN RETURN NEW;
  ELSIF s.source_kind = 'exchange_rest' THEN
    IF NOT s.collection_enabled THEN RAISE EXCEPTION 'Exchange candles refused: collection is not enabled for series %', s.series_id USING ERRCODE = '23514'; END IF;
    refusal := vie.entitlement_refusal(s.entitlement_id, s.venue, s.product_type, 'klines', 'public_rest', s.purpose, now());
  ELSE
    refusal := vie.entitlement_refusal(s.entitlement_id, s.venue, s.product_type, 'klines', 'archive_download', s.purpose, now());
  END IF;
  IF refusal IS NOT NULL THEN RAISE EXCEPTION 'Candle write refused for series %: %', s.series_id, refusal USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$$;
