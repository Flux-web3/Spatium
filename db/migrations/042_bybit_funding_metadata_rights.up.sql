-- Migration 042: separately scope the Bybit instrument metadata used to qualify funding cadence.
-- This does not imply the underlying funding-history dataset is approved.
ALTER TABLE vie.provider_entitlements
  DROP CONSTRAINT provider_entitlements_dataset_values;
ALTER TABLE vie.provider_entitlements
  ADD CONSTRAINT provider_entitlements_dataset_values
  CHECK (dataset IN ('klines','trades','risk_limits','funding_history','fee_schedule','ticker_24h','orderbook','instrument_metadata')) NOT VALID;
ALTER TABLE vie.provider_entitlements
  VALIDATE CONSTRAINT provider_entitlements_dataset_values;
