-- Reverse migration 006. WARNING: lossy — drops the entitlement decision
-- history, endpoint qualification/block evidence, candle fetch logs, coverage
-- reports, health samples, daily feed-quality reports, OOS evaluation records
-- and the granular entitlement columns. Restores the 003/004 rights gates.
-- Disposable databases only, or with an approved backup and rollback plan.

DROP TABLE vie.protocol_oos_evaluations;
DROP TABLE vie.feed_quality_daily;
DROP TABLE vie.runtime_health_samples;
DROP TABLE vie.candle_coverage_reports;
DROP TABLE vie.candle_fetch_log;
DROP TABLE vie.endpoint_qualifications;
DROP FUNCTION vie.endpoint_block_reason(TEXT);
DROP TABLE vie.endpoint_access_events;
DROP FUNCTION vie.series_publication_refusal(UUID);

DROP TRIGGER market_candles_rights_gate ON vie.market_candles;
DROP FUNCTION vie.enforce_candle_write_rights();

CREATE OR REPLACE FUNCTION vie.enforce_candle_series_rights() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  ent RECORD;
BEGIN
  IF NEW.collection_enabled THEN
    SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = NEW.entitlement_id;
    IF NOT FOUND OR ent.rights_status <> 'approved' OR ent.venue <> NEW.venue OR ent.product_type <> NEW.product_type
       OR ent.dataset <> 'klines'
       OR (ent.expires_at IS NOT NULL AND ent.expires_at <= now())
       OR (ent.effective_at IS NOT NULL AND ent.effective_at > now()) THEN
      RAISE EXCEPTION 'Candle collection for %/%/% requires an approved, current klines entitlement for that venue/product',
        NEW.venue, NEW.product_type, NEW.symbol USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION vie.enforce_mapping_entitlement() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  ent RECORD;
BEGIN
  IF NEW.lifecycle_state IN ('rights_reviewed', 'approved', 'active') THEN
    SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = NEW.entitlement_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Mapping % requires an existing provider entitlement', NEW.mapping_id
        USING ERRCODE = '23514';
    END IF;
    IF ent.rights_status <> 'approved'
       OR ent.venue <> NEW.venue
       OR ent.product_type <> NEW.product_type
       OR (ent.expires_at IS NOT NULL AND ent.expires_at <= now())
       OR (ent.effective_at IS NOT NULL AND ent.effective_at > now()) THEN
      RAISE EXCEPTION 'Mapping % entitlement % is not approved and current for %/%',
        NEW.mapping_id, NEW.entitlement_id, NEW.venue, NEW.product_type
        USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP FUNCTION vie.series_collection_refusal(UUID, TEXT, TIMESTAMPTZ);
DROP TABLE vie.candle_backfill_checkpoints;
-- A forward series that duplicates a historical one cannot survive the old identity. Empty forward
-- duplicates are removed; if one holds candles (or other references), restoring the identity below fails
-- loudly instead of deleting data.
DELETE FROM vie.candle_series f WHERE f.purpose = 'private_forward_research'
  AND NOT EXISTS (SELECT 1 FROM vie.market_candles c WHERE c.series_id = f.series_id)
  AND EXISTS (SELECT 1 FROM vie.candle_series h WHERE h.venue = f.venue AND h.product_type = f.product_type AND h.symbol = f.symbol
                AND h.timeframe = f.timeframe AND h.source_kind = f.source_kind AND h.purpose <> f.purpose);
ALTER TABLE vie.candle_series DROP CONSTRAINT candle_series_archive_historical, DROP CONSTRAINT candle_series_forward_evaluation_purpose, DROP CONSTRAINT candle_series_identity;
ALTER TABLE vie.candle_series DROP COLUMN purpose;
ALTER TABLE vie.candle_series ADD UNIQUE (venue, product_type, symbol, timeframe, source_kind);

DROP FUNCTION vie.entitlement_refusal(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ);
DROP VIEW vie.entitlement_register;
DROP TRIGGER provider_entitlements_history ON vie.provider_entitlements;
DROP FUNCTION vie.record_entitlement_history();
DROP TRIGGER provider_entitlements_guard ON vie.provider_entitlements;
DROP FUNCTION vie.guard_entitlement_change();
DROP TABLE vie.entitlement_history;

-- Rows recorded with the new statuses cannot satisfy the 001 constraint; map them to the nearest 001 status.
UPDATE vie.provider_entitlements SET rights_status = 'pending' WHERE rights_status IN ('unknown', 'pending_terms_review', 'pending_written_clarification', 'owner_acceptance_required');
UPDATE vie.provider_entitlements SET rights_status = 'suspended' WHERE rights_status = 'restricted';
UPDATE vie.provider_entitlements SET rights_status = 'suspended' WHERE rights_status = 'revoked';
ALTER TABLE vie.provider_entitlements
  DROP CONSTRAINT provider_entitlements_approval_evidence,
  DROP CONSTRAINT provider_entitlements_vision_scope,
  DROP CONSTRAINT provider_entitlements_dataset_values,
  DROP CONSTRAINT provider_entitlements_purpose_values,
  DROP CONSTRAINT provider_entitlements_channel_values,
  DROP CONSTRAINT provider_entitlements_permission_values,
  DROP CONSTRAINT provider_entitlements_rights_status_check,
  DROP COLUMN review_due_at,
  DROP COLUMN reviewer,
  DROP COLUMN territorial_constraints,
  DROP COLUMN commercial_use_permission,
  DROP COLUMN third_party_display_permission,
  DROP COLUMN legal_entity,
  DROP COLUMN document_hash,
  DROP COLUMN relevant_clauses,
  DROP COLUMN historical_backtesting_permission,
  DROP COLUMN forward_research_permission,
  DROP COLUMN internal_signal_permission,
  DROP COLUMN internal_display_permission,
  DROP COLUMN redistribution_permission,
  DROP COLUMN service_monitoring_permission,
  DROP COLUMN attribution_obligations,
  DROP COLUMN clarification_required,
  DROP COLUMN written_clarification_ref,
  DROP COLUMN written_clarification_at,
  DROP COLUMN derived_data_permission,
  DROP COLUMN retention_permission,
  DROP COLUMN storage_permission,
  DROP COLUMN terms_retrieved_at,
  DROP COLUMN terms_effective_at,
  DROP COLUMN terms_document,
  DROP COLUMN register_source_id,
  DROP COLUMN endpoint,
  DROP COLUMN data_type;
DROP FUNCTION vie.is_permission_value(TEXT);
ALTER TABLE vie.provider_entitlements
  ADD CONSTRAINT provider_entitlements_rights_status_check CHECK (rights_status IN ('pending', 'approved', 'rejected', 'suspended', 'expired'));

DROP FUNCTION vie.current_territory();
DROP TABLE vie.operating_profiles;

DELETE FROM vie.schema_migrations WHERE version = '006_market_data_qualification';
