-- Migration 041: normalized historical funding series and immutable funding observations.
CREATE TABLE vie.funding_series (
  series_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  venue TEXT NOT NULL CHECK (venue IN ('binance','bybit')),
  product_type TEXT NOT NULL DEFAULT 'linear_perpetual' CHECK (product_type = 'linear_perpetual'),
  symbol TEXT NOT NULL CHECK (symbol ~ '^[A-Z0-9]{2,30}$'),
  provider TEXT NOT NULL CHECK (provider IN ('binance','bybit')),
  source_endpoint TEXT NOT NULL,
  entitlement_id UUID REFERENCES vie.provider_entitlements(entitlement_id),
  purpose TEXT NOT NULL DEFAULT 'private_historical_research' CHECK (purpose = 'private_historical_research'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT funding_series_provider_venue_match CHECK (provider = venue),
  CONSTRAINT funding_series_identity UNIQUE (venue, product_type, symbol, provider)
);
CREATE INDEX funding_series_entitlement_idx ON vie.funding_series(entitlement_id);

CREATE FUNCTION vie.enforce_funding_series_rights() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE refusal TEXT; entitlement_provider TEXT; latest_entitlement UUID;
BEGIN
  IF NEW.entitlement_id IS NOT NULL THEN
    SELECT provider INTO entitlement_provider FROM vie.provider_entitlements WHERE entitlement_id = NEW.entitlement_id;
    IF entitlement_provider IS NULL THEN RAISE EXCEPTION 'Unknown funding entitlement %', NEW.entitlement_id USING ERRCODE = '23514'; END IF;
    IF entitlement_provider <> NEW.provider THEN
      RAISE EXCEPTION 'Funding provider mismatch: series % vs entitlement %', NEW.provider, entitlement_provider USING ERRCODE = '23514';
    END IF;
    refusal := vie.entitlement_refusal(NEW.entitlement_id, NEW.venue, NEW.product_type, 'funding_history', 'public_rest', NEW.purpose, now());
    IF refusal IS NOT NULL THEN RAISE EXCEPTION 'Funding-series entitlement refused: %', refusal USING ERRCODE = '23514'; END IF;
    SELECT entitlement_id INTO latest_entitlement
      FROM vie.provider_entitlements
     WHERE provider = NEW.provider AND venue = NEW.venue AND product_type = NEW.product_type
       AND dataset = 'funding_history' AND access_channel = 'public_rest'
       AND purpose = NEW.purpose AND territory_code = vie.current_territory()
     ORDER BY created_at DESC, entitlement_id DESC LIMIT 1;
    IF latest_entitlement IS DISTINCT FROM NEW.entitlement_id THEN
      RAISE EXCEPTION 'Funding-series entitlement is not the latest exact-scope entitlement' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER funding_series_rights_gate BEFORE INSERT OR UPDATE OF entitlement_id, provider, venue, product_type, purpose
  ON vie.funding_series FOR EACH ROW EXECUTE FUNCTION vie.enforce_funding_series_rights();

CREATE FUNCTION vie.guard_funding_series_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Funding series are never deleted' USING ERRCODE = '55000'; END IF;
  IF (NEW.venue, NEW.product_type, NEW.symbol, NEW.provider, NEW.source_endpoint, NEW.purpose)
     IS DISTINCT FROM
     (OLD.venue, OLD.product_type, OLD.symbol, OLD.provider, OLD.source_endpoint, OLD.purpose) THEN
    RAISE EXCEPTION 'Funding series identity and source endpoint are immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.entitlement_id IS NOT NULL AND NEW.entitlement_id IS DISTINCT FROM OLD.entitlement_id THEN
    RAISE EXCEPTION 'Funding-series entitlement binding is immutable once attached' USING ERRCODE = '55000';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER funding_series_identity_guard BEFORE UPDATE OR DELETE ON vie.funding_series
  FOR EACH ROW EXECUTE FUNCTION vie.guard_funding_series_identity();

CREATE TABLE vie.funding_rates (
  series_id UUID NOT NULL REFERENCES vie.funding_series(series_id),
  funding_time TIMESTAMPTZ NOT NULL,
  rate NUMERIC(50,30) NOT NULL,
  source_ref TEXT NOT NULL,
  page_sha256 TEXT NOT NULL CHECK (page_sha256 ~ '^[0-9a-f]{64}$'),
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (series_id, funding_time)
);
CREATE INDEX funding_rates_time_idx ON vie.funding_rates(funding_time);

CREATE TABLE vie.funding_rate_conflicts (
  conflict_id BIGSERIAL PRIMARY KEY,
  series_id UUID NOT NULL REFERENCES vie.funding_series(series_id),
  funding_time TIMESTAMPTZ NOT NULL,
  existing_rate NUMERIC(50,30) NOT NULL,
  observed_rate NUMERIC(50,30) NOT NULL,
  source_ref TEXT NOT NULL,
  page_sha256 TEXT NOT NULL CHECK (page_sha256 ~ '^[0-9a-f]{64}$'),
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (existing_rate <> observed_rate),
  CONSTRAINT funding_rate_conflict_identity UNIQUE (series_id, funding_time, existing_rate, observed_rate, page_sha256)
);

CREATE FUNCTION vie.enforce_funding_rate_write_rights() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE s RECORD; refusal TEXT; latest_entitlement UUID;
BEGIN
  SELECT * INTO s FROM vie.funding_series WHERE series_id = NEW.series_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown funding series %', NEW.series_id USING ERRCODE = '23503'; END IF;
  SELECT entitlement_id INTO latest_entitlement
    FROM vie.provider_entitlements
   WHERE provider = s.provider AND venue = s.venue AND product_type = s.product_type
     AND dataset = 'funding_history' AND access_channel = 'public_rest'
     AND purpose = s.purpose AND territory_code = vie.current_territory()
   ORDER BY created_at DESC, entitlement_id DESC LIMIT 1;
  IF latest_entitlement IS DISTINCT FROM s.entitlement_id THEN
    RAISE EXCEPTION 'Funding-rate write refused: series entitlement is not the latest exact-scope entitlement' USING ERRCODE = '23514';
  END IF;
  refusal := vie.entitlement_refusal(s.entitlement_id, s.venue, s.product_type, 'funding_history', 'public_rest', s.purpose, now());
  IF refusal IS NOT NULL THEN RAISE EXCEPTION 'Funding-rate write refused for series %: %', s.series_id, refusal USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER funding_rates_rights_gate BEFORE INSERT ON vie.funding_rates FOR EACH ROW EXECUTE FUNCTION vie.enforce_funding_rate_write_rights();

CREATE TRIGGER funding_rates_append_only BEFORE UPDATE OR DELETE ON vie.funding_rates FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
CREATE TRIGGER funding_rate_conflicts_rights_gate BEFORE INSERT ON vie.funding_rate_conflicts FOR EACH ROW EXECUTE FUNCTION vie.enforce_funding_rate_write_rights();
CREATE TRIGGER funding_rate_conflicts_append_only BEFORE UPDATE OR DELETE ON vie.funding_rate_conflicts FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();


-- The research engine reads the qualified funding inputs, but it cannot collect,
-- alter or delete source funding data or provider rights.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT SELECT ON vie.funding_series, vie.funding_rates, vie.funding_rate_conflicts TO vie_engine;
  END IF;
END $$;
