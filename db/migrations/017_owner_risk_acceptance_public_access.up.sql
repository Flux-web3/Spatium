-- Migration 017: explicitly audited owner risk acceptance for limited live market-data use.
--
-- IMPORTANT:
-- This is an explicit, narrow owner operational-risk override for Binance/Bybit production testing.
-- It enables the specified public REST kline collection and separate derived third-party-display scope.
-- It does NOT represent a provider licence, terms review, written provider consent or provider approval.
-- Provider entitlement rows and permission fields remain pending/not_assessed; the separate owner
-- decision is append-only, auditable and revocable. The owner's written clarification requests continue
-- in parallel and do not block this owner-authorized test scope.

CREATE TABLE vie.owner_risk_acceptance_events (
  risk_event_id BIGSERIAL PRIMARY KEY,
  entitlement_id UUID NOT NULL REFERENCES vie.provider_entitlements(entitlement_id),
  territory_code TEXT NOT NULL CHECK (territory_code ~ '^[A-Z]{2}$'),
  action TEXT NOT NULL CHECK (action IN ('accepted', 'revoked')),
  actor TEXT NOT NULL CHECK (char_length(btrim(actor)) BETWEEN 2 AND 128),
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 20 AND 1200),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp()
);
CREATE INDEX owner_risk_acceptance_latest
  ON vie.owner_risk_acceptance_events (entitlement_id, risk_event_id DESC);
CREATE TRIGGER owner_risk_acceptance_append_only
  BEFORE UPDATE OR DELETE ON vie.owner_risk_acceptance_events
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
REVOKE ALL ON vie.owner_risk_acceptance_events FROM PUBLIC;

COMMENT ON TABLE vie.owner_risk_acceptance_events IS
  'Append-only owner operational-risk decisions. These events are not provider permission, a terms review, a licence or a provider approval.';

-- Nigeria is the owner's operating territory. The cloud hosting location is recorded separately in the label.
INSERT INTO vie.operating_profiles
  (territory_code, location_label, location_kind, purpose, recorded_by)
SELECT 'NG',
       'Owner operates SPATIUM from Nigeria; Render Frankfurt and Supabase eu-central-1 are hosting locations',
       'owner_local',
       'private_research',
       'migration_017_owner_risk_acceptance'
WHERE NOT EXISTS (
  SELECT 1 FROM vie.operating_profiles
   WHERE territory_code = 'NG' AND recorded_by = 'migration_017_owner_risk_acceptance'
);

-- Create two purpose-specific pending entitlements per venue/product: one for collection and one for
-- third-party display. No terms version, evidence URI, reviewer, retrieval date, document hash or
-- provider permission is fabricated. Existing reviewed records are never overwritten.
WITH requested(provider, venue, product_type, purpose, status, source_id, endpoint) AS (
  VALUES
    ('binance', 'binance', 'spot', 'private_forward_research', 'pending_terms_review', 'B1-binance-spot-klines-rest', 'https://api.binance.com/api/v3/klines'),
    ('binance', 'binance', 'spot', 'third_party_display', 'pending_terms_review', 'B1-binance-spot-klines-rest', 'https://api.binance.com/api/v3/klines'),
    ('binance', 'binance', 'linear_perpetual', 'private_forward_research', 'pending_terms_review', 'B4-binance-usdm-klines-rest', 'https://fapi.binance.com/fapi/v1/klines'),
    ('binance', 'binance', 'linear_perpetual', 'third_party_display', 'pending_terms_review', 'B4-binance-usdm-klines-rest', 'https://fapi.binance.com/fapi/v1/klines'),
    ('bybit', 'bybit', 'spot', 'private_forward_research', 'pending_written_clarification', 'Y1-bybit-spot-klines-rest', 'https://api.bybit.com/v5/market/kline?category=spot'),
    ('bybit', 'bybit', 'spot', 'third_party_display', 'pending_written_clarification', 'Y1-bybit-spot-klines-rest', 'https://api.bybit.com/v5/market/kline?category=spot'),
    ('bybit', 'bybit', 'linear_perpetual', 'private_forward_research', 'pending_written_clarification', 'Y2-bybit-linear-klines-rest', 'https://api.bybit.com/v5/market/kline?category=linear'),
    ('bybit', 'bybit', 'linear_perpetual', 'third_party_display', 'pending_written_clarification', 'Y2-bybit-linear-klines-rest', 'https://api.bybit.com/v5/market/kline?category=linear')
)
INSERT INTO vie.provider_entitlements (
  provider, venue, product_type, dataset, access_channel, purpose, territory_code,
  terms_version, rights_status, review_notes, data_type, endpoint, register_source_id,
  terms_document, terms_effective_at, terms_retrieved_at, document_hash, relevant_clauses,
  storage_permission, retention_permission, historical_backtesting_permission,
  forward_research_permission, internal_signal_permission, derived_data_permission,
  internal_display_permission, third_party_display_permission, redistribution_permission,
  commercial_use_permission, service_monitoring_permission, reviewer, review_due_at
)
SELECT r.provider, r.venue, r.product_type, 'klines', 'public_rest', r.purpose, 'NG',
       NULL, r.status,
       'Provider terms have not been reviewed/clarified. Owner operational-risk acceptance is recorded separately in vie.owner_risk_acceptance_events; it is not provider approval.',
       'public OHLCV kline data', r.endpoint, r.source_id,
       NULL, NULL, NULL, NULL, '[]'::jsonb,
       'not_assessed', 'not_assessed', 'not_assessed', 'not_assessed',
       'not_assessed', 'not_assessed', 'not_assessed', 'not_assessed',
       'not_assessed', 'not_assessed', 'not_assessed', NULL, NULL
  FROM requested r
 WHERE NOT EXISTS (
   SELECT 1 FROM vie.provider_entitlements e
    WHERE e.provider = r.provider AND e.venue = r.venue AND e.product_type = r.product_type
      AND e.dataset = 'klines' AND e.access_channel = 'public_rest'
      AND e.purpose = r.purpose AND e.territory_code = 'NG'
      AND e.terms_version IS NULL
 );

-- Record the owner's explicit directive as an operational risk decision, not as provider permission.
INSERT INTO vie.owner_risk_acceptance_events (entitlement_id, territory_code, action, actor, reason)
SELECT e.entitlement_id, 'NG', 'accepted', 'product_owner',
       'Owner instruction dated 2026-12-09: enable live collection and public display of Binance and Bybit public Spot and linear-perpetual klines, volume alerts and SHADOW/SIMULATED signals to every registrant for production testing. The owner accepts this operational/legal risk; it is not provider permission, a licence, or a claim of provider approval. The owner will pursue written provider clarification separately.'
  FROM vie.provider_entitlements e
 WHERE e.register_source_id IN (
   'B1-binance-spot-klines-rest', 'B4-binance-usdm-klines-rest',
   'Y1-bybit-spot-klines-rest', 'Y2-bybit-linear-klines-rest'
 )
   AND e.territory_code = 'NG'
   AND e.purpose IN ('private_forward_research', 'third_party_display')
   AND e.rights_status IN ('pending_terms_review', 'pending_written_clarification')
   AND NOT EXISTS (
     SELECT 1 FROM vie.owner_risk_acceptance_events a
      WHERE a.entitlement_id = e.entitlement_id
        AND a.territory_code = 'NG'
        AND a.action = 'accepted'
        AND NOT EXISTS (
          SELECT 1 FROM vie.owner_risk_acceptance_events r
           WHERE r.entitlement_id = a.entitlement_id
             AND r.risk_event_id > a.risk_event_id
        )
   );

-- Explicit owner-risk acceptance activates the requested Binance/Bybit public-kline testing scope.

-- This operational override does not change provider rights_status or fabricate terms evidence.

CREATE FUNCTION vie.owner_risk_acceptance_active(p_entitlement_id UUID, p_at TIMESTAMPTZ DEFAULT now()) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
SELECT EXISTS (
 SELECT 1 FROM vie.provider_entitlements e
 JOIN LATERAL (
   SELECT a.action, a.territory_code FROM vie.owner_risk_acceptance_events a
    WHERE a.entitlement_id=e.entitlement_id AND a.recorded_at<=p_at
    ORDER BY a.risk_event_id DESC LIMIT 1
 ) latest ON true
 WHERE e.entitlement_id=p_entitlement_id
   AND latest.action='accepted' AND latest.territory_code=e.territory_code
   AND e.territory_code=vie.current_territory()
   AND e.rights_status IN ('pending_terms_review','pending_written_clarification')
   AND e.provider IN ('binance','bybit') AND e.venue=e.provider
   AND e.product_type IN ('spot','linear_perpetual')
   AND e.dataset='klines' AND e.access_channel='public_rest'
   AND e.purpose IN ('private_forward_research','third_party_display')
   AND (e.effective_at IS NULL OR e.effective_at<=p_at)
   AND (e.expires_at IS NULL OR e.expires_at>p_at)
);
$$;

REVOKE ALL ON FUNCTION vie.owner_risk_acceptance_active(UUID, TIMESTAMPTZ) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT EXECUTE ON FUNCTION vie.owner_risk_acceptance_active(UUID, TIMESTAMPTZ) TO vie_engine;
  END IF;
END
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

  -- Scope, expiry and operating territory are never overridden.
  IF ent.effective_at IS NOT NULL AND ent.effective_at > p_at THEN RETURN 'entitlement_not_yet_effective'; END IF;
  IF ent.expires_at IS NOT NULL AND ent.expires_at <= p_at THEN RETURN 'entitlement_expired'; END IF;
  IF ent.venue <> p_venue THEN RETURN 'venue_mismatch'; END IF;
  IF ent.product_type <> p_product THEN RETURN 'product_mismatch'; END IF;
  IF ent.dataset <> p_dataset THEN RETURN 'dataset_mismatch'; END IF;
  IF ent.access_channel <> p_channel THEN RETURN 'access_channel_mismatch'; END IF;
  IF ent.purpose <> p_purpose THEN RETURN 'purpose_mismatch'; END IF;
  IF territory IS NULL THEN RETURN 'no_operating_territory_recorded'; END IF;
  IF ent.territory_code <> territory THEN RETURN 'territory_mismatch'; END IF;

  -- The owner's exact, separately revocable operational decision applies only to the scoped
  -- Binance/Bybit public-kline test entitlements. It does not change provider evidence fields.
  IF vie.owner_risk_acceptance_active(p_entitlement_id, p_at) THEN RETURN NULL; END IF;

  IF ent.rights_status <> 'approved' THEN RETURN 'entitlement_' || ent.rights_status; END IF;
  IF ent.review_due_at IS NULL OR ent.review_due_at <= p_at THEN RETURN 'entitlement_review_overdue'; END IF;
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

CREATE OR REPLACE FUNCTION vie.scan_entitlement(p_venue TEXT, p_product TEXT, p_purpose TEXT, p_at TIMESTAMPTZ DEFAULT now()) RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT e.entitlement_id FROM vie.provider_entitlements e
   WHERE e.venue = p_venue AND e.product_type = p_product AND e.dataset = 'klines' AND e.access_channel = 'public_rest'
     AND e.purpose = p_purpose AND (e.rights_status = 'approved' OR vie.owner_risk_acceptance_active(e.entitlement_id, p_at))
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
       AND e.access_channel = ent.access_channel AND e.purpose IN ('third_party_display', 'commercial_use')
       AND (
         (e.rights_status = 'approved' AND e.third_party_display_permission = 'permitted'
          AND vie.entitlement_refusal(e.entitlement_id, e.venue, e.product_type, e.dataset, e.access_channel, e.purpose, now()) IS NULL)
         OR vie.owner_risk_acceptance_active(e.entitlement_id, now())
       )
  ) THEN RETURN NULL; END IF;
  RETURN v_reason;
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
   WHERE e.created_at > greatest(v_since, p_now - interval '1 hour')
     AND e.event_time >= v_since
     AND aud.audience = 'owner'
  ON CONFLICT (source_ref) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE VIEW vie.entitlement_register AS
SELECT e.*,
       CASE
         WHEN e.rights_status='approved' THEN 'approved_' || e.purpose
         WHEN EXISTS (
           SELECT 1 FROM vie.owner_risk_acceptance_events a
            WHERE a.entitlement_id=e.entitlement_id AND a.territory_code=e.territory_code
              AND a.action='accepted'
              AND NOT EXISTS (SELECT 1 FROM vie.owner_risk_acceptance_events newer
                               WHERE newer.entitlement_id=a.entitlement_id AND newer.risk_event_id>a.risk_event_id)
         ) THEN 'owner_risk_accepted_pending_provider_review'
         ELSE e.rights_status
       END AS permission_state
  FROM vie.provider_entitlements e;



-- The product admin surface can distinguish provider approval from the owner's operational-risk override.
CREATE VIEW vie_app.v_scan_venue_risk AS
SELECT v.venue, v.product_type,
       EXISTS (
         SELECT 1 FROM vie.provider_entitlements e
          WHERE e.venue=v.venue AND e.product_type=v.product_type AND e.dataset='klines' AND e.access_channel='public_rest'
            AND e.purpose='private_forward_research'
            AND vie.owner_risk_acceptance_active(e.entitlement_id, now())
       ) AS collection_owner_risk_accepted,
       EXISTS (
         SELECT 1 FROM vie.provider_entitlements e
          WHERE e.venue=v.venue AND e.product_type=v.product_type AND e.dataset='klines' AND e.access_channel='public_rest'
            AND e.purpose='third_party_display'
            AND vie.owner_risk_acceptance_active(e.entitlement_id, now())
       ) AS display_owner_risk_accepted
  FROM vie.scan_venues v;
REVOKE ALL ON vie_app.v_scan_venue_risk FROM PUBLIC;
GRANT SELECT ON vie_app.v_scan_venue_risk TO vie_product_app;
GRANT EXECUTE ON FUNCTION vie.owner_risk_acceptance_active(UUID, TIMESTAMPTZ) TO vie_product_app;

INSERT INTO vie.schema_migrations (version) VALUES ('017_owner_risk_acceptance_public_access');
