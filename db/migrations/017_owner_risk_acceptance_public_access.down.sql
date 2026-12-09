-- Roll back migration 017. Pending provider entitlement rows are deliberately retained:
-- the provider-rights history is immutable and the rows remain pending/unapproved. Removing the
-- owner-risk event table/helper disables the override immediately.

CREATE OR REPLACE VIEW vie.entitlement_register AS
SELECT e.*,
       CASE
         WHEN rights_status = 'approved' THEN 'approved_' || purpose
         ELSE rights_status
       END AS permission_state
  FROM vie.provider_entitlements e;

CREATE OR REPLACE FUNCTION vie.scan_entitlement(p_venue TEXT, p_product TEXT, p_purpose TEXT, p_at TIMESTAMPTZ DEFAULT now()) RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT e.entitlement_id FROM vie.provider_entitlements e
   WHERE e.venue = p_venue AND e.product_type = p_product AND e.dataset = 'klines' AND e.access_channel = 'public_rest'
     AND e.purpose = p_purpose AND e.rights_status = 'approved'
     AND vie.entitlement_refusal(e.entitlement_id, p_venue, p_product, 'klines', 'public_rest', p_purpose, p_at) IS NULL
   ORDER BY e.reviewed_at DESC NULLS LAST, e.updated_at DESC
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION vie.series_publication_refusal(p_series_id UUID) RETURNS TEXT
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  s RECORD;
  ent RECORD;
  v_reason TEXT;
BEGIN
  SELECT * INTO s FROM vie.candle_series WHERE series_id = p_series_id;
  IF NOT FOUND THEN RETURN 'unknown_series'; END IF;
  IF s.source_kind = 'fixture' THEN RETURN 'synthetic_fixture_never_publishable'; END IF;
  IF s.source_kind = 'local_import' THEN RETURN 'archive_import_never_publishable'; END IF;
  IF s.entitlement_id IS NULL THEN RETURN 'no_entitlement'; END IF;
  SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = s.entitlement_id;
  IF ent.provider = 'binance-vision' THEN RETURN 'binance_vision_archive_never_publishable'; END IF;
  IF ent.purpose NOT IN ('third_party_display', 'commercial_use') THEN v_reason := 'entitlement_purpose_' || ent.purpose;
  ELSIF ent.rights_status <> 'approved' THEN v_reason := 'entitlement_' || ent.rights_status;
  ELSIF ent.third_party_display_permission <> 'permitted' THEN v_reason := 'third_party_display_' || ent.third_party_display_permission;
  ELSE RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM vie.provider_entitlements e
     WHERE e.provider = ent.provider AND e.venue = ent.venue AND e.product_type = ent.product_type AND e.dataset = ent.dataset
       AND e.access_channel = ent.access_channel AND e.purpose IN ('third_party_display', 'commercial_use') AND e.rights_status = 'approved'
       AND e.third_party_display_permission = 'permitted'
       AND vie.entitlement_refusal(e.entitlement_id, e.venue, e.product_type, e.dataset, e.access_channel, e.purpose, now()) IS NULL
  ) THEN RETURN NULL; END IF;
  RETURN v_reason;
END;
$$;

CREATE OR REPLACE FUNCTION vie.entitlement_refusal(
  p_entitlement_id UUID, p_venue TEXT, p_product TEXT, p_dataset TEXT,
  p_channel TEXT, p_purpose TEXT, p_at TIMESTAMPTZ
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

CREATE OR REPLACE FUNCTION vie.scan_signal_alerts(p_now TIMESTAMPTZ DEFAULT now()) RETURNS INTEGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_since TIMESTAMPTZ;
  v_count INTEGER;
BEGIN
  SELECT forward_start_at INTO v_since FROM vie.scan_settings;
  IF v_since IS NULL THEN RETURN 0; END IF;
  INSERT INTO vie_app.market_alerts (kind, source_ref, venue, product_type, symbol, audience, severity, payload)
  SELECT 'shadow_signal', 'signal_event:' || e.signal_event_id, cs.venue, cs.product_type, cs.symbol, aud.audience, 'info',
         jsonb_build_object('label', 'SHADOW / SIMULATED', 'signalId', sg.signal_id, 'strategyId', sg.strategy_id, 'strategyVersion', sg.strategy_version,
                            'timeframe', cs.timeframe, 'direction', sg.direction, 'eventType', e.event_type, 'fromState', e.from_state, 'toState', e.to_state,
                            'eventTime', e.event_time, 'issuedAt', sg.issued_at, 'entryType', sg.entry_type, 'entryPrice', sg.entry_price,
                            'stopPrice', sg.stop_price, 'targets', sg.target_prices, 'invalidationRule', sg.invalidation_rule_version,
                            'eventPayload', e.event_payload)
    FROM vie.signal_events e
    JOIN vie.signals sg ON sg.signal_id = e.signal_id AND sg.record_class = 'forward_shadow'
    JOIN vie.candle_series cs ON cs.series_id = sg.candle_series_id
    JOIN vie.scan_markets sm ON sm.series_1d_id = cs.series_id
    CROSS JOIN LATERAL (SELECT vie.market_alert_audience(cs.venue, cs.product_type, p_now) AS audience) aud
   WHERE e.created_at > greatest(v_since, p_now - interval '1 hour') AND e.event_time >= v_since AND aud.audience = 'owner'
  ON CONFLICT (source_ref) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

DROP VIEW IF EXISTS vie_app.v_scan_venue_risk;
DROP FUNCTION IF EXISTS vie.owner_risk_acceptance_active(UUID, TIMESTAMPTZ);
DROP TABLE IF EXISTS vie.owner_risk_acceptance_events;
-- The NG operating-territory record is append-only and intentionally remains as owner-provided configuration.
DELETE FROM vie.schema_migrations
 WHERE version = '017_owner_risk_acceptance_public_access';
