-- Migration 040: funding interval metadata snapshots bound to the exact Y11 entitlement used at fetch time.
-- Generic instrument_metadata_snapshots remain mapping/discovery evidence and are not sufficient
-- to authorize their reuse as historical funding-cadence evidence.
CREATE TABLE vie.funding_instrument_metadata_snapshots (
  snapshot_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  venue TEXT NOT NULL DEFAULT 'bybit' CHECK (venue = 'bybit'),
  product_type TEXT NOT NULL DEFAULT 'linear_perpetual' CHECK (product_type = 'linear_perpetual'),
  symbol TEXT NOT NULL CHECK (symbol ~ '^[A-Z0-9]{2,30}$'),
  funding_interval_minutes INTEGER NOT NULL CHECK (funding_interval_minutes BETWEEN 1 AND 1440),
  launch_time_ms BIGINT NOT NULL CHECK (launch_time_ms >= 0),
  source_endpoint TEXT NOT NULL CHECK (source_endpoint = 'https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=' || symbol),
  payload_sha256 TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  entitlement_id UUID NOT NULL REFERENCES vie.provider_entitlements(entitlement_id),
  fetched_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX funding_instrument_metadata_latest_idx
  ON vie.funding_instrument_metadata_snapshots(symbol, created_at DESC, fetched_at DESC, snapshot_id DESC);

CREATE FUNCTION vie.enforce_funding_instrument_metadata_rights() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  refusal TEXT;
  entitlement_provider TEXT;
  latest_entitlement UUID;
BEGIN
  SELECT provider INTO entitlement_provider
    FROM vie.provider_entitlements
   WHERE entitlement_id = NEW.entitlement_id;
  IF entitlement_provider IS DISTINCT FROM 'bybit' THEN
    RAISE EXCEPTION 'Funding interval metadata requires a Bybit entitlement' USING ERRCODE = '23514';
  END IF;
  IF NEW.fetched_at > now() THEN
    RAISE EXCEPTION 'Funding interval metadata cannot be future-dated' USING ERRCODE = '23514';
  END IF;
  IF NEW.source_endpoint <> 'https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=' || NEW.symbol THEN
    RAISE EXCEPTION 'Funding interval metadata source endpoint does not match its Bybit symbol' USING ERRCODE = '23514';
  END IF;
  refusal := vie.entitlement_refusal(
    NEW.entitlement_id, NEW.venue, NEW.product_type, 'instrument_metadata',
    'public_rest', 'private_historical_research', now()
  );
  IF refusal IS NOT NULL THEN
    RAISE EXCEPTION 'Bybit funding metadata write refused: %', refusal USING ERRCODE = '23514';
  END IF;
  SELECT entitlement_id INTO latest_entitlement
    FROM vie.provider_entitlements
   WHERE provider = 'bybit' AND venue = NEW.venue AND product_type = NEW.product_type
     AND dataset = 'instrument_metadata' AND access_channel = 'public_rest'
     AND purpose = 'private_historical_research' AND territory_code = vie.current_territory()
   ORDER BY created_at DESC, entitlement_id DESC LIMIT 1;
  IF latest_entitlement IS DISTINCT FROM NEW.entitlement_id THEN
    RAISE EXCEPTION 'Funding metadata entitlement is not the latest exact-scope entitlement' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER funding_instrument_metadata_rights_gate
  BEFORE INSERT ON vie.funding_instrument_metadata_snapshots
  FOR EACH ROW EXECUTE FUNCTION vie.enforce_funding_instrument_metadata_rights();
CREATE TRIGGER funding_instrument_metadata_append_only
  BEFORE UPDATE OR DELETE ON vie.funding_instrument_metadata_snapshots
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();


-- Historical replay reads this evidence; the engine receives no metadata write path.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT SELECT ON vie.funding_instrument_metadata_snapshots TO vie_engine;
  END IF;
END $$;
