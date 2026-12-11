DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vie.provider_entitlements WHERE dataset='instrument_metadata') THEN
    RAISE EXCEPTION 'Cannot downgrade migration 042 while instrument_metadata entitlement evidence exists; preserve the rights register and restore the migration instead.';
  END IF;
END $$;
ALTER TABLE vie.provider_entitlements
  DROP CONSTRAINT provider_entitlements_dataset_values;
ALTER TABLE vie.provider_entitlements
  ADD CONSTRAINT provider_entitlements_dataset_values
  CHECK (dataset IN ('klines','trades','risk_limits','funding_history','fee_schedule','ticker_24h','orderbook')) NOT VALID;
ALTER TABLE vie.provider_entitlements
  VALIDATE CONSTRAINT provider_entitlements_dataset_values;
