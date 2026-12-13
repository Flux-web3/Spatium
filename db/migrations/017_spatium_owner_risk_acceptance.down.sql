-- Reverse migration 017. Rows approved on an owner risk acceptance stay 'approved' in name, but without the basis
-- columns the restored 007 gate finds no terms evidence on them and refuses them ('approval_evidence_incomplete'):
-- collection, alerts and publication from those sources stop (fail closed). Their full record stays in
-- vie.entitlement_history.
-- A view cannot lose columns with CREATE OR REPLACE: rebuild it with the 016 column list.
DROP VIEW vie_app.v_scan_venues;
CREATE VIEW vie_app.v_scan_venues AS
  SELECT v.venue, v.product_type, v.enabled, v.status, v.last_universe_at, v.last_ok_at, v.last_error, v.last_error_at,
         v.consecutive_failures, v.backoff_until, v.used_weight_1m, v.requests_sent, v.responses_ok, v.responses_failed,
         vie.scan_entitlement(v.venue, v.product_type, 'private_forward_research') IS NOT NULL AS collection_rights,
         vie.market_alert_audience(v.venue, v.product_type) AS alert_audience,
         (SELECT count(*) FROM vie.scan_markets m WHERE m.venue = v.venue AND m.product_type = v.product_type AND m.active) AS active_markets,
         (SELECT count(*) FROM vie.scan_markets m WHERE m.venue = v.venue AND m.product_type = v.product_type AND m.active
             AND m.evaluated_through >= now() - interval '15 minutes') AS current_markets,
         (SELECT max(m.evaluated_through) FROM vie.scan_markets m WHERE m.venue = v.venue AND m.product_type = v.product_type AND m.active) AS latest_window_end,
         (SELECT count(*) FROM vie.volume_surge_events e WHERE e.venue = v.venue AND e.product_type = v.product_type AND e.detected_at >= now() - interval '24 hours') AS surges_24h
    FROM vie.scan_venues v;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    GRANT SELECT ON vie_app.v_scan_venues TO vie_product_app;
  END IF;
END $$;

DROP FUNCTION IF EXISTS vie.accept_owner_risk(UUID, TEXT, TEXT, INTEGER, TEXT, TEXT);

-- Migration 007's gate.
CREATE OR REPLACE FUNCTION vie.entitlement_refusal(
  p_entitlement_id UUID, p_venue TEXT, p_product TEXT, p_dataset TEXT, p_channel TEXT, p_purpose TEXT, p_at TIMESTAMPTZ
) RETURNS TEXT
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  ent RECORD;
  purpose_permission TEXT;
  territory TEXT := vie.current_territory();
BEGIN
  IF p_entitlement_id IS NULL THEN RETURN 'no_entitlement'; END IF;
  SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = p_entitlement_id;
  IF NOT FOUND THEN RETURN 'unknown_entitlement'; END IF;
  IF ent.rights_status <> 'approved' THEN RETURN 'entitlement_' || ent.rights_status; END IF;
  IF ent.effective_at IS NOT NULL AND ent.effective_at > p_at THEN RETURN 'entitlement_not_yet_effective'; END IF;
  IF ent.expires_at IS NOT NULL AND ent.expires_at <= p_at THEN RETURN 'entitlement_expired'; END IF;
  IF ent.review_due_at IS NULL OR ent.review_due_at <= p_at THEN RETURN 'entitlement_review_overdue'; END IF;
  IF ent.venue <> p_venue THEN RETURN 'venue_mismatch'; END IF;
  IF ent.product_type <> p_product THEN RETURN 'product_mismatch'; END IF;
  IF ent.dataset <> p_dataset THEN RETURN 'dataset_mismatch'; END IF;
  IF ent.access_channel <> p_channel THEN RETURN 'access_channel_mismatch'; END IF;
  IF ent.purpose <> p_purpose THEN RETURN 'purpose_mismatch'; END IF;
  IF territory IS NULL THEN RETURN 'no_operating_territory_recorded'; END IF;
  IF ent.territory_code <> territory THEN RETURN 'territory_mismatch'; END IF;
  IF ent.storage_permission <> 'permitted' THEN RETURN 'storage_not_permitted'; END IF;
  -- 007: new collection needs an established retention basis (unknown retention never authorises collection).
  IF ent.retention_permission <> 'permitted' THEN RETURN 'retention_basis_not_established'; END IF;
  purpose_permission := CASE ent.purpose
    WHEN 'private_historical_research' THEN ent.historical_backtesting_permission
    WHEN 'private_forward_research' THEN ent.forward_research_permission
    WHEN 'internal_derivation' THEN ent.derived_data_permission
    WHEN 'internal_display' THEN ent.internal_display_permission
    WHEN 'third_party_display' THEN ent.third_party_display_permission
    WHEN 'commercial_use' THEN ent.commercial_use_permission END;
  IF purpose_permission IS DISTINCT FROM 'permitted' THEN RETURN 'purpose_permission_' || coalesce(purpose_permission, 'unknown'); END IF;
  IF ent.provider = 'binance-vision' AND (p_channel <> 'archive_download' OR p_purpose <> 'private_historical_research') THEN RETURN 'binance_vision_archive_scope'; END IF;
  IF ent.reviewer IS NULL OR ent.terms_retrieved_at IS NULL OR ent.terms_document IS NULL THEN RETURN 'approval_evidence_incomplete'; END IF;
  RETURN NULL;
END;
$$;

-- Migration 006's approval evidence rule (NOT VALID, as in 006: rows approved on risk acceptance are kept, and refused by the gate).
ALTER TABLE vie.provider_entitlements DROP CONSTRAINT provider_entitlements_risk_acceptance;
ALTER TABLE vie.provider_entitlements DROP CONSTRAINT provider_entitlements_approval_evidence;
DROP VIEW vie.entitlement_register;
ALTER TABLE vie.provider_entitlements
  DROP COLUMN risk_statement,
  DROP COLUMN risk_accepted_at,
  DROP COLUMN risk_accepted_by,
  DROP COLUMN approval_basis;
ALTER TABLE vie.provider_entitlements
  ADD CONSTRAINT provider_entitlements_approval_evidence CHECK (
    rights_status <> 'approved' OR (
      reviewer IS NOT NULL AND length(trim(reviewer)) > 0 AND terms_retrieved_at IS NOT NULL
      AND review_due_at IS NOT NULL AND terms_document IS NOT NULL AND storage_permission = 'permitted'
      AND CASE purpose
        WHEN 'private_historical_research' THEN historical_backtesting_permission = 'permitted'
        WHEN 'private_forward_research' THEN forward_research_permission = 'permitted'
        WHEN 'internal_derivation' THEN derived_data_permission = 'permitted'
        WHEN 'internal_display' THEN internal_display_permission = 'permitted'
        WHEN 'third_party_display' THEN third_party_display_permission = 'permitted'
        WHEN 'commercial_use' THEN commercial_use_permission = 'permitted'
        ELSE false END)) NOT VALID;
CREATE VIEW vie.entitlement_register AS
  SELECT e.*, CASE WHEN e.rights_status = 'approved' THEN 'approved_' || e.purpose ELSE e.rights_status END AS permission_state
    FROM vie.provider_entitlements e;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT SELECT ON vie.entitlement_register TO vie_engine;
  END IF;
END $$;

DELETE FROM vie.schema_migrations WHERE version = '017_spatium_owner_risk_acceptance';
