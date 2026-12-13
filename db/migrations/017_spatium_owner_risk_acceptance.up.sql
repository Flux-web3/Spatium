-- Migration 017: owner risk acceptance as a separate, explicit approval basis for the live scanner sources.
--
-- Migration 006 lets an entitlement be approved only on a recorded terms review: who read which retrieved terms,
-- when, and that the terms permit the purpose. On 2026-12-09 the owner decided to run the live scanner (collection,
-- owner alerts and alerts and research signals for every registered user) before the Binance and Bybit API terms
-- have been reviewed, and to accept the risk of doing so personally.
--
-- This migration records that decision for what it is, and never as a terms review:
-- - provider_entitlements.approval_basis: 'terms_review' (default; every existing row) or 'owner_risk_acceptance';
-- - an owner-risk approval carries who accepted the risk, when, and their written statement, and a review date;
-- - it is limited to the scanner's public kline sources (binance / bybit, klines, public_rest) and to the purposes
--   private_forward_research, internal_display and third_party_display; redistribution of raw data and commercial
--   use can never be permitted on this basis;
-- - when approval_basis = 'owner_risk_acceptance', the permission columns record the owner's operating decision,
--   not a reading of the provider's terms; the terms fields keep only what was actually on file;
-- - vie.accept_owner_risk() is the only writer of this basis (database owner only, not the web service's role);
-- - the register view and the scanner status view show the basis, so nobody reads it as a terms approval.
-- Revocation is unchanged (rights:revoke). A later real terms review replaces the basis with 'terms_review'.

ALTER TABLE vie.provider_entitlements
  ADD COLUMN approval_basis TEXT NOT NULL DEFAULT 'terms_review' CHECK (approval_basis IN ('terms_review', 'owner_risk_acceptance')),
  ADD COLUMN risk_accepted_by TEXT,
  ADD COLUMN risk_accepted_at TIMESTAMPTZ,
  ADD COLUMN risk_statement TEXT;

-- Approval evidence: a terms review (as in 006) or an owner risk acceptance; both need a reviewer, a review date,
-- storage and the purpose-specific permission.
ALTER TABLE vie.provider_entitlements DROP CONSTRAINT provider_entitlements_approval_evidence;
ALTER TABLE vie.provider_entitlements
  ADD CONSTRAINT provider_entitlements_approval_evidence CHECK (
    rights_status <> 'approved' OR (
      reviewer IS NOT NULL AND length(trim(reviewer)) > 0 AND review_due_at IS NOT NULL AND storage_permission = 'permitted'
      AND CASE purpose
        WHEN 'private_historical_research' THEN historical_backtesting_permission = 'permitted'
        WHEN 'private_forward_research' THEN forward_research_permission = 'permitted'
        WHEN 'internal_derivation' THEN derived_data_permission = 'permitted'
        WHEN 'internal_display' THEN internal_display_permission = 'permitted'
        WHEN 'third_party_display' THEN third_party_display_permission = 'permitted'
        WHEN 'commercial_use' THEN commercial_use_permission = 'permitted'
        ELSE false END
      AND CASE approval_basis
        WHEN 'terms_review' THEN terms_retrieved_at IS NOT NULL AND terms_document IS NOT NULL
        WHEN 'owner_risk_acceptance' THEN risk_accepted_at IS NOT NULL
        ELSE false END)) NOT VALID,
  -- The shape of an owner risk acceptance, whatever the status (so a revoked row still says what it was).
  ADD CONSTRAINT provider_entitlements_risk_acceptance CHECK (
    CASE approval_basis
      WHEN 'terms_review' THEN risk_accepted_by IS NULL AND risk_accepted_at IS NULL AND risk_statement IS NULL
      ELSE provider IN ('binance', 'bybit') AND venue = provider AND dataset = 'klines' AND access_channel = 'public_rest'
        AND purpose IN ('private_forward_research', 'internal_display', 'third_party_display')
        AND risk_accepted_by IS NOT NULL AND length(trim(risk_accepted_by)) > 0 AND risk_accepted_at IS NOT NULL
        AND risk_statement IS NOT NULL AND length(trim(risk_statement)) BETWEEN 20 AND 1000
        AND redistribution_permission <> 'permitted' AND commercial_use_permission <> 'permitted'
        AND (review_due_at IS NULL OR review_due_at <= risk_accepted_at + interval '366 days')
    END);

-- The entitlement gate: identical to migration 007 except for the last check, which accepts either basis.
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
  IF ent.approval_basis = 'owner_risk_acceptance' THEN
    IF ent.reviewer IS NULL OR ent.risk_accepted_by IS NULL OR ent.risk_accepted_at IS NULL OR ent.risk_statement IS NULL THEN RETURN 'risk_acceptance_incomplete'; END IF;
    IF ent.provider NOT IN ('binance', 'bybit') OR ent.dataset <> 'klines' OR ent.access_channel <> 'public_rest'
       OR ent.purpose NOT IN ('private_forward_research', 'internal_display', 'third_party_display') THEN RETURN 'risk_acceptance_scope'; END IF;
  ELSIF ent.reviewer IS NULL OR ent.terms_retrieved_at IS NULL OR ent.terms_document IS NULL THEN RETURN 'approval_evidence_incomplete';
  END IF;
  RETURN NULL;
END;
$$;

-- The only writer of the owner-risk basis. Approves one existing entitlement row on the owner's stated acceptance of
-- risk; refuses anything outside the scanner scope. The history trigger (006) keeps the full before/after record.
CREATE FUNCTION vie.accept_owner_risk(p_entitlement_id UUID, p_owner TEXT, p_statement TEXT, p_review_due_days INTEGER, p_actor TEXT, p_evidence_uri TEXT)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  ent vie.provider_entitlements%ROWTYPE;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF p_owner IS NULL OR length(trim(p_owner)) = 0 OR length(p_owner) > 120 THEN RAISE EXCEPTION 'owner name is required (1-120 characters)' USING ERRCODE = '22023'; END IF;
  IF p_statement IS NULL OR length(trim(p_statement)) < 20 OR length(p_statement) > 1000 THEN
    RAISE EXCEPTION 'risk statement is required (20-1000 characters)' USING ERRCODE = '22023';
  END IF;
  IF p_review_due_days IS NULL OR p_review_due_days < 1 OR p_review_due_days > 366 THEN RAISE EXCEPTION 'review_due_days must be 1..366' USING ERRCODE = '22023'; END IF;
  IF p_actor IS NULL OR length(trim(p_actor)) = 0 THEN RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023'; END IF;
  IF p_evidence_uri IS NULL OR length(trim(p_evidence_uri)) = 0 THEN RAISE EXCEPTION 'evidence_uri (where the decision was recorded) is required' USING ERRCODE = '22023'; END IF;
  SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = p_entitlement_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown entitlement %', p_entitlement_id USING ERRCODE = '22023'; END IF;
  IF ent.provider NOT IN ('binance', 'bybit') OR ent.venue <> ent.provider OR ent.dataset <> 'klines' OR ent.access_channel <> 'public_rest'
     OR ent.purpose NOT IN ('private_forward_research', 'internal_display', 'third_party_display') THEN
    RAISE EXCEPTION 'Owner risk acceptance covers only the scanner sources (binance/bybit klines public_rest) for private_forward_research, internal_display or third_party_display; entitlement % is %/%/%/% for %',
      p_entitlement_id, ent.provider, ent.product_type, ent.dataset, ent.access_channel, ent.purpose USING ERRCODE = '23514';
  END IF;
  UPDATE vie.provider_entitlements SET
         rights_status = 'approved', approval_basis = 'owner_risk_acceptance',
         reviewer = trim(p_owner), reviewed_at = v_now, review_due_at = v_now + make_interval(days => p_review_due_days),
         risk_accepted_by = trim(p_owner), risk_accepted_at = v_now, risk_statement = trim(p_statement), evidence_uri = trim(p_evidence_uri),
         storage_permission = 'permitted', retention_permission = 'permitted',
         forward_research_permission = CASE WHEN ent.purpose = 'private_forward_research' THEN 'permitted' ELSE forward_research_permission END,
         internal_display_permission = CASE WHEN ent.purpose = 'internal_display' THEN 'permitted' ELSE internal_display_permission END,
         third_party_display_permission = CASE WHEN ent.purpose = 'third_party_display' THEN 'permitted' ELSE third_party_display_permission END,
         review_notes = coalesce(review_notes || E'\n', '') || 'Owner risk acceptance by ' || trim(p_owner) || ' (recorded by ' || p_actor
           || '; provider terms NOT reviewed; permissions record the owner''s operating decision, not the provider''s terms): ' || trim(p_statement)
   WHERE entitlement_id = p_entitlement_id;
  RETURN jsonb_build_object('entitlement_id', p_entitlement_id, 'purpose', ent.purpose, 'venue', ent.venue, 'product_type', ent.product_type,
    'rights_status', 'approved', 'approval_basis', 'owner_risk_acceptance', 'review_due_at', v_now + make_interval(days => p_review_due_days));
END;
$$;
REVOKE ALL ON FUNCTION vie.accept_owner_risk(UUID, TEXT, TEXT, INTEGER, TEXT, TEXT) FROM PUBLIC;

-- Register view: the same columns as 006 plus the approval basis (the view selected e.* when created, so it is rebuilt).
DROP VIEW vie.entitlement_register;
CREATE VIEW vie.entitlement_register AS
  SELECT e.*, CASE WHEN e.rights_status = 'approved' THEN 'approved_' || e.purpose ELSE e.rights_status END AS permission_state
    FROM vie.provider_entitlements e;

-- Scanner status (admin page): the basis each venue's collection and alerts rest on.
CREATE OR REPLACE VIEW vie_app.v_scan_venues AS
  SELECT v.venue, v.product_type, v.enabled, v.status, v.last_universe_at, v.last_ok_at, v.last_error, v.last_error_at,
         v.consecutive_failures, v.backoff_until, v.used_weight_1m, v.requests_sent, v.responses_ok, v.responses_failed,
         vie.scan_entitlement(v.venue, v.product_type, 'private_forward_research') IS NOT NULL AS collection_rights,
         vie.market_alert_audience(v.venue, v.product_type) AS alert_audience,
         (SELECT count(*) FROM vie.scan_markets m WHERE m.venue = v.venue AND m.product_type = v.product_type AND m.active) AS active_markets,
         (SELECT count(*) FROM vie.scan_markets m WHERE m.venue = v.venue AND m.product_type = v.product_type AND m.active
             AND m.evaluated_through >= now() - interval '15 minutes') AS current_markets,
         (SELECT max(m.evaluated_through) FROM vie.scan_markets m WHERE m.venue = v.venue AND m.product_type = v.product_type AND m.active) AS latest_window_end,
         (SELECT count(*) FROM vie.volume_surge_events e WHERE e.venue = v.venue AND e.product_type = v.product_type AND e.detected_at >= now() - interval '24 hours') AS surges_24h,
         (SELECT e.approval_basis FROM vie.provider_entitlements e
           WHERE e.entitlement_id = vie.scan_entitlement(v.venue, v.product_type, 'private_forward_research')) AS collection_basis,
         (SELECT e.approval_basis FROM vie.provider_entitlements e
           WHERE e.entitlement_id = coalesce(vie.scan_entitlement(v.venue, v.product_type, 'third_party_display'),
                                             vie.scan_entitlement(v.venue, v.product_type, 'internal_display'))) AS alert_basis
    FROM vie.scan_venues v;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT SELECT ON vie.entitlement_register TO vie_engine;
  END IF;
END $$;

INSERT INTO vie.schema_migrations (version) VALUES ('017_spatium_owner_risk_acceptance');
