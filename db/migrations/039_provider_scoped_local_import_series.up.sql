-- Keep historical archives from different providers in distinct immutable series.
-- Provider is part of local_import identity; the same symbol/timeframe may
-- legitimately have separate Binance Vision and CryptoDataDownload snapshots.
ALTER TABLE vie.candle_series DROP CONSTRAINT candle_series_identity;
ALTER TABLE vie.candle_series
  ADD CONSTRAINT candle_series_identity
  UNIQUE (venue, product_type, symbol, timeframe, source_kind, purpose, provider);

-- Bind legacy imported series to the provider of their already-recorded
-- entitlement before enforcing exact provider matching going forward.
UPDATE vie.candle_series AS series
   SET provider = entitlement.provider
  FROM vie.provider_entitlements AS entitlement
 WHERE series.source_kind = 'local_import'
   AND series.provider = 'local_import'
   AND series.entitlement_id = entitlement.entitlement_id;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM vie.candle_series AS series
      JOIN vie.provider_entitlements AS entitlement
        ON entitlement.entitlement_id = series.entitlement_id
     WHERE series.source_kind = 'local_import'
       AND series.entitlement_id IS NOT NULL
       AND series.provider <> entitlement.provider
  ) THEN
    RAISE EXCEPTION 'Existing local_import series have provider/entitlement mismatches; reconcile before applying migration 039';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION vie.enforce_candle_import_provider_identity() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  entitlement_provider TEXT;
BEGIN
  IF NEW.source_kind <> 'local_import' OR NEW.entitlement_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT provider INTO entitlement_provider
    FROM vie.provider_entitlements
    WHERE entitlement_id = NEW.entitlement_id;
  IF entitlement_provider IS NULL THEN
    RAISE EXCEPTION 'Unknown archive import entitlement %', NEW.entitlement_id USING ERRCODE = '23514';
  END IF;
  IF NEW.provider <> entitlement_provider THEN
    RAISE EXCEPTION 'Archive import provider mismatch: series provider % does not match entitlement provider %',
      NEW.provider, entitlement_provider USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER candle_series_import_provider_identity
  BEFORE INSERT OR UPDATE OF source_kind, provider, entitlement_id ON vie.candle_series
  FOR EACH ROW EXECUTE FUNCTION vie.enforce_candle_import_provider_identity();
