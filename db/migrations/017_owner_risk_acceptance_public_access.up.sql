-- Migration 017: explicitly audited owner risk acceptance for limited live market-data use.
--
-- IMPORTANT:
-- This is an explicit, narrow owner operational-risk override for Binance/Bybit production testing.
-- It covers public REST kline collection, derived third-party display and 24-hour ticker metadata
-- used only to select the market universe through internal_derivation.
-- It does NOT represent a provider licence, terms review, written provider consent or provider approval.
-- Provider entitlement rows and permission fields remain pending/not_assessed; the separate owner
-- decision is append-only, auditable and revocable. The owner's written clarification requests continue
-- in parallel and do not block this owner-authorized test scope.

ALTER TABLE vie.provider_entitlements
  DROP CONSTRAINT IF EXISTS provider_entitlements_dataset_values;
ALTER TABLE vie.provider_entitlements
  ADD CONSTRAINT provider_entitlements_dataset_values
  CHECK (dataset IN ('klines','trades','risk_limits','funding_history','fee_schedule','ticker_24h')) NOT VALID;
ALTER TABLE vie.provider_entitlements VALIDATE CONSTRAINT provider_entitlements_dataset_values;

CREATE TABLE IF NOT EXISTS vie.owner_risk_acceptance_events (
  risk_event_id BIGSERIAL PRIMARY KEY,
  entitlement_id UUID NOT NULL REFERENCES vie.provider_entitlements(entitlement_id),
  territory_code TEXT NOT NULL CHECK (territory_code ~ '^[A-Z]{2}$'),
  action TEXT NOT NULL CHECK (action IN ('accepted', 'revoked')),
  actor TEXT NOT NULL CHECK (char_length(btrim(actor)) BETWEEN 2 AND 128),
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 20 AND 1200),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp()
);
CREATE INDEX IF NOT EXISTS owner_risk_acceptance_latest
  ON vie.owner_risk_acceptance_events (entitlement_id, risk_event_id DESC);
DROP TRIGGER IF EXISTS owner_risk_acceptance_append_only ON vie.owner_risk_acceptance_events;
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
WITH requested(provider, venue, product_type, dataset, purpose, status, source_id, endpoint) AS (
  VALUES
    ('binance', 'binance', 'spot', 'klines', 'private_forward_research', 'pending_terms_review', 'B1-binance-spot-klines-rest', 'https://api.binance.com/api/v3/klines'),
    ('binance', 'binance', 'spot', 'klines', 'third_party_display', 'pending_terms_review', 'B1-binance-spot-klines-rest', 'https://api.binance.com/api/v3/klines'),
    ('binance', 'binance', 'linear_perpetual', 'klines', 'private_forward_research', 'pending_terms_review', 'B4-binance-usdm-klines-rest', 'https://fapi.binance.com/fapi/v1/klines'),
    ('binance', 'binance', 'linear_perpetual', 'klines', 'third_party_display', 'pending_terms_review', 'B4-binance-usdm-klines-rest', 'https://fapi.binance.com/fapi/v1/klines'),
    ('bybit', 'bybit', 'spot', 'klines', 'private_forward_research', 'pending_written_clarification', 'Y1-bybit-spot-klines-rest', 'https://api.bybit.com/v5/market/kline?category=spot'),
    ('bybit', 'bybit', 'spot', 'klines', 'third_party_display', 'pending_written_clarification', 'Y1-bybit-spot-klines-rest', 'https://api.bybit.com/v5/market/kline?category=spot'),
    ('bybit', 'bybit', 'linear_perpetual', 'klines', 'private_forward_research', 'pending_written_clarification', 'Y2-bybit-linear-klines-rest', 'https://api.bybit.com/v5/market/kline?category=linear'),
    ('bybit', 'bybit', 'linear_perpetual', 'klines', 'third_party_display', 'pending_written_clarification', 'Y2-bybit-linear-klines-rest', 'https://api.bybit.com/v5/market/kline?category=linear'),
    ('binance', 'binance', 'spot', 'ticker_24h', 'internal_derivation', 'pending_terms_review', 'B11-binance-spot-tickers-rest', 'https://api.binance.com/api/v3/ticker/24hr'),
    ('binance', 'binance', 'linear_perpetual', 'ticker_24h', 'internal_derivation', 'pending_terms_review', 'B12-binance-usdm-tickers-rest', 'https://fapi.binance.com/fapi/v1/ticker/24hr'),
    ('bybit', 'bybit', 'spot', 'ticker_24h', 'internal_derivation', 'pending_written_clarification', 'Y7-bybit-spot-tickers-rest', 'https://api.bybit.com/v5/market/tickers?category=spot'),
    ('bybit', 'bybit', 'linear_perpetual', 'ticker_24h', 'internal_derivation', 'pending_written_clarification', 'Y8-bybit-linear-tickers-rest', 'https://api.bybit.com/v5/market/tickers?category=linear')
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
SELECT r.provider, r.venue, r.product_type, r.dataset, 'public_rest', r.purpose, 'NG',
       NULL, r.status,
       'Provider terms have not been reviewed/clarified. Owner operational-risk acceptance is recorded separately in vie.owner_risk_acceptance_events; it is not provider approval.',
       CASE WHEN r.dataset='klines' THEN 'public OHLCV kline data' ELSE 'public 24-hour ticker metadata for internal market-universe derivation' END, r.endpoint, r.source_id,
       NULL, NULL, NULL, NULL, '[]'::jsonb,
       'not_assessed', 'not_assessed', 'not_assessed', 'not_assessed',
       'not_assessed', 'not_assessed', 'not_assessed', 'not_assessed',
       'not_assessed', 'not_assessed', 'not_assessed', NULL, NULL
  FROM requested r
 WHERE NOT EXISTS (
   SELECT 1 FROM vie.provider_entitlements e
    WHERE e.provider = r.provider AND e.venue = r.venue AND e.product_type = r.product_type
      AND e.dataset = r.dataset AND e.access_channel = 'public_rest'
      AND e.purpose = r.purpose AND e.territory_code = 'NG'
      AND e.terms_version IS NULL
 );

-- Record the owner's explicit directive as an operational risk decision, not as provider permission.
INSERT INTO vie.owner_risk_acceptance_events (entitlement_id, territory_code, action, actor, reason)
SELECT e.entitlement_id, 'NG', 'accepted', 'product_owner',
       'Owner instruction dated 2026-12-09: enable Binance and Bybit public Spot/linear-perpetual ticker metadata for internal top-30 universe derivation, plus public kline collection and derived volume-alert/SHADOW-SIMULATED signal display for all registrants. This operational/legal risk acceptance is not provider permission, a licence or provider approval; written clarification continues separately.'
  FROM vie.provider_entitlements e
 WHERE e.register_source_id IN (
   'B1-binance-spot-klines-rest', 'B4-binance-usdm-klines-rest',
   'Y1-bybit-spot-klines-rest', 'Y2-bybit-linear-klines-rest',
   'B11-binance-spot-tickers-rest', 'B12-binance-usdm-tickers-rest',
   'Y7-bybit-spot-tickers-rest', 'Y8-bybit-linear-tickers-rest'
 )
   AND e.territory_code = 'NG'
   AND (
     (e.dataset='klines' AND e.purpose IN ('private_forward_research', 'third_party_display'))
     OR (e.dataset='ticker_24h' AND e.purpose='internal_derivation')
   )
   AND e.rights_status IN ('pending_terms_review', 'pending_written_clarification')
   -- Any prior decision, including a revocation, prevents automatic reseeding on migration replay.
   AND NOT EXISTS (
     SELECT 1 FROM vie.owner_risk_acceptance_events a
      WHERE a.entitlement_id = e.entitlement_id
        AND a.territory_code = 'NG'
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
   AND e.access_channel='public_rest'
   AND (
     (e.dataset='klines' AND e.purpose IN ('private_forward_research','third_party_display'))
     OR (e.dataset='ticker_24h' AND e.purpose='internal_derivation')
   )
   AND (e.effective_at IS NULL OR e.effective_at<=p_at)
   AND (e.expires_at IS NULL OR e.expires_at>p_at)
);
$$;

CREATE FUNCTION vie.scan_ticker_entitlement(p_venue TEXT, p_product TEXT, p_at TIMESTAMPTZ DEFAULT now()) RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT e.entitlement_id FROM vie.provider_entitlements e
   WHERE e.venue=p_venue AND e.product_type=p_product
     AND e.dataset='ticker_24h' AND e.access_channel='public_rest'
     AND e.purpose='internal_derivation'
     AND (e.rights_status='approved' OR vie.owner_risk_acceptance_active(e.entitlement_id,p_at))
     AND vie.entitlement_refusal(e.entitlement_id,p_venue,p_product,'ticker_24h','public_rest','internal_derivation',p_at) IS NULL
   ORDER BY e.reviewed_at DESC NULLS LAST, e.updated_at DESC
   LIMIT 1;
$$;

REVOKE ALL ON FUNCTION vie.scan_ticker_entitlement(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;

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

  -- The owner's exact, separately revocable operational decision covers public klines and the
  -- minimum 24-hour ticker metadata used only for internal market-universe derivation.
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



CREATE OR REPLACE FUNCTION vie.scan_dispatch(p_now TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s vie.scan_settings;
  v RECORD;
  m RECORD;
  v_budget INTEGER;
  v_sent INTEGER := 0;
  v_now_ms BIGINT := (extract(epoch FROM p_now) * 1000)::bigint;
  v_last_5m BIGINT;
  v_last_1d BIGINT;
  v_end BIGINT;
  v_id BIGINT;
  v_url TEXT;
  v_refused INTEGER := 0;
BEGIN
  SELECT * INTO s FROM vie.scan_settings;
  IF NOT s.enabled THEN RETURN jsonb_build_object('sent', 0, 'reason', 'scanner_disabled'); END IF;
  IF to_regprocedure('net.http_get(text,jsonb,jsonb,integer)') IS NULL THEN RETURN jsonb_build_object('sent', 0, 'reason', 'pg_net_unavailable'); END IF;
  -- Newest bar that has closed at least 10 seconds ago (exchanges finalise a bar just after its close).
  v_last_5m := ((v_now_ms - 10000) / 300000) * 300000 - 300000;
  v_last_1d := ((v_now_ms - 60000) / 86400000) * 86400000 - 86400000;

  FOR v IN SELECT * FROM vie.scan_venues ORDER BY venue, product_type LOOP
    IF NOT v.enabled THEN
      UPDATE vie.scan_venues SET status = 'disabled' WHERE venue = v.venue AND product_type = v.product_type AND status <> 'disabled';
      CONTINUE;
    END IF;
    IF vie.scan_entitlement(v.venue, v.product_type, 'private_forward_research', p_now) IS NULL OR vie.scan_ticker_entitlement(v.venue, v.product_type, p_now) IS NULL THEN
      v_refused := v_refused + 1;
      UPDATE vie.scan_venues SET status = 'rights_not_approved' WHERE venue = v.venue AND product_type = v.product_type AND status <> 'rights_not_approved';
      CONTINUE;
    END IF;
    IF v.backoff_until IS NOT NULL AND v.backoff_until > p_now THEN CONTINUE; END IF;
    v_budget := v.max_requests_per_tick;

    IF (v.last_universe_at IS NULL OR v.last_universe_at < p_now - make_interval(mins => s.universe_refresh_minutes))
       AND NOT EXISTS (SELECT 1 FROM vie.scan_requests WHERE venue = v.venue AND product_type = v.product_type AND kind = 'tickers') THEN
      v_url := vie.scan_ticker_url(v.venue, v.product_type);
      v_id := vie.scan_http_get(v_url);
      INSERT INTO vie.scan_requests (request_id, venue, product_type, kind, url, dispatched_at) VALUES (v_id, v.venue, v.product_type, 'tickers', v_url, p_now);
      v_budget := v_budget - 1;
      v_sent := v_sent + 1;
    END IF;

    FOR m IN SELECT * FROM vie.scan_markets sm
              WHERE sm.venue = v.venue AND sm.product_type = v.product_type AND sm.active AND sm.next_5m_ms IS NOT NULL AND sm.next_5m_ms <= v_last_5m
                AND NOT EXISTS (SELECT 1 FROM vie.scan_requests r WHERE r.market_id = sm.market_id AND r.kind = 'kline_5m')
              ORDER BY (sm.next_5m_ms >= v_last_5m - 3600000) DESC, sm.rank NULLS LAST, sm.next_5m_ms
              LIMIT greatest(v_budget, 0) LOOP
      v_end := least(m.next_5m_ms + 999 * 300000, v_last_5m);
      v_url := vie.scan_kline_url(v.venue, v.product_type, m.symbol, '5m', m.next_5m_ms, v_end, ((v_end - m.next_5m_ms) / 300000 + 1)::integer);
      v_id := vie.scan_http_get(v_url);
      INSERT INTO vie.scan_requests (request_id, venue, product_type, kind, market_id, start_ms, end_ms, url, dispatched_at)
      VALUES (v_id, v.venue, v.product_type, 'kline_5m', m.market_id, m.next_5m_ms, v_end, v_url, p_now);
      v_budget := v_budget - 1;
      v_sent := v_sent + 1;
    END LOOP;

    FOR m IN SELECT sm.* FROM vie.scan_markets sm JOIN vie.candle_series cs ON cs.series_id = sm.series_1d_id AND cs.collection_enabled
              WHERE sm.venue = v.venue AND sm.product_type = v.product_type AND sm.next_1d_ms IS NOT NULL AND sm.next_1d_ms <= v_last_1d
                AND NOT EXISTS (SELECT 1 FROM vie.scan_requests r WHERE r.market_id = sm.market_id AND r.kind = 'kline_1d')
              ORDER BY sm.next_1d_ms
              LIMIT greatest(v_budget, 0) LOOP
      v_end := least(m.next_1d_ms + 999 * 86400000::bigint, v_last_1d);
      v_url := vie.scan_kline_url(v.venue, v.product_type, m.symbol, '1d', m.next_1d_ms, v_end, ((v_end - m.next_1d_ms) / 86400000 + 1)::integer);
      v_id := vie.scan_http_get(v_url);
      INSERT INTO vie.scan_requests (request_id, venue, product_type, kind, market_id, start_ms, end_ms, url, dispatched_at)
      VALUES (v_id, v.venue, v.product_type, 'kline_1d', m.market_id, m.next_1d_ms, v_end, v_url, p_now);
      v_budget := v_budget - 1;
      v_sent := v_sent + 1;
    END LOOP;

    UPDATE vie.scan_venues SET requests_sent = requests_sent + (v.max_requests_per_tick - v_budget),
           status = CASE WHEN status IN ('not_started', 'rights_not_approved', 'disabled', 'backoff') THEN 'running' ELSE status END, updated_at = now()
     WHERE venue = v.venue AND product_type = v.product_type AND v_budget < v.max_requests_per_tick;
  END LOOP;
  RETURN jsonb_build_object('sent', v_sent, 'venuesWithoutRights', v_refused);
END;
$$;

CREATE OR REPLACE FUNCTION vie.scan_apply_tickers(p_venue TEXT, p_product TEXT, p_payload JSONB, p_at TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s vie.scan_settings;
  v_entitlement UUID := vie.scan_entitlement(p_venue, p_product, 'private_forward_research', p_at);
  v_ticker_entitlement UUID := vie.scan_ticker_entitlement(p_venue, p_product, p_at);
  v_candidates INTEGER;
  v_active INTEGER;
  v_deactivated INTEGER;
  v_5m_from BIGINT;
  v_1d_from BIGINT;
  r RECORD;
  v_series UUID;
  v_endpoint TEXT;
BEGIN
  IF v_ticker_entitlement IS NULL THEN
    RAISE EXCEPTION 'Universe for %/% refused: no current ticker_24h public_rest entitlement for internal_derivation', p_venue, p_product
      USING ERRCODE = '23514';
  END IF;
  IF v_entitlement IS NULL THEN
    RAISE EXCEPTION 'Universe for %/% refused: no current klines public_rest entitlement for private_forward_research', p_venue, p_product
      USING ERRCODE = '23514';
  END IF;
  SELECT * INTO s FROM vie.scan_settings;
  v_5m_from := ((extract(epoch FROM p_at) * 1000)::bigint / 300000) * 300000 - ((s.baseline_days + 1)::bigint * 86400000) - s.window_minutes::bigint * 60000;
  v_1d_from := ((extract(epoch FROM p_at) * 1000)::bigint / 86400000) * 86400000 - s.daily_history_days::bigint * 86400000;
  v_endpoint := CASE p_venue || ':' || p_product
    WHEN 'binance:spot' THEN 'https://api.binance.com/api/v3/klines'
    WHEN 'binance:linear_perpetual' THEN 'https://fapi.binance.com/fapi/v1/klines'
    WHEN 'bybit:spot' THEN 'https://api.bybit.com/v5/market/kline?category=spot'
    WHEN 'bybit:linear_perpetual' THEN 'https://api.bybit.com/v5/market/kline?category=linear' END;

  SELECT count(*) INTO v_candidates FROM vie.scan_rank_tickers(p_venue, p_payload, s.min_quote_volume_24h);

  -- Rank and price for every listed market; activation for the top N.
  UPDATE vie.scan_markets m SET rank = t.rnk, quote_volume_24h = t.quote_volume, last_price = t.last_price, ranked_at = p_at
    FROM vie.scan_rank_tickers(p_venue, p_payload, s.min_quote_volume_24h) t WHERE m.venue = p_venue AND m.product_type = p_product AND m.symbol = t.symbol;
  UPDATE vie.scan_markets m SET rank = NULL, ranked_at = p_at
   WHERE m.venue = p_venue AND m.product_type = p_product AND NOT EXISTS (SELECT 1 FROM vie.scan_rank_tickers(p_venue, p_payload, s.min_quote_volume_24h) t WHERE t.symbol = m.symbol);

  FOR r IN SELECT * FROM vie.scan_rank_tickers(p_venue, p_payload, s.min_quote_volume_24h) t WHERE t.rnk <= s.universe_size ORDER BY t.rnk LOOP
    INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset, rank, quote_volume_24h, last_price, ranked_at)
    VALUES (p_venue, p_product, r.symbol, left(r.symbol, -4), r.rnk, r.quote_volume, r.last_price, p_at)
    ON CONFLICT (venue, product_type, symbol) DO NOTHING;
    -- Daily forward-research series for S05 (rights re-checked by vie.enforce_candle_series_rights).
    INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, entitlement_id,
                                   collection_enabled, forward_evaluation_enabled, purpose)
    VALUES (p_venue, p_product, r.symbol, '1d', 'exchange_rest', p_venue, v_endpoint, v_entitlement, true, true, 'private_forward_research')
    ON CONFLICT (venue, product_type, symbol, timeframe, source_kind, purpose)
      DO UPDATE SET entitlement_id = EXCLUDED.entitlement_id, collection_enabled = true, forward_evaluation_enabled = true,
                    source_endpoint = EXCLUDED.source_endpoint
    RETURNING series_id INTO v_series;
    UPDATE vie.scan_markets SET
        active = true,
        activated_at = CASE WHEN active THEN activated_at ELSE p_at END,
        deactivated_at = NULL,
        series_1d_id = v_series,
        next_5m_ms = greatest(COALESCE(next_5m_ms, v_5m_from), v_5m_from),
        next_1d_ms = COALESCE(next_1d_ms, v_1d_from)
     WHERE venue = p_venue AND product_type = p_product AND symbol = r.symbol;
  END LOOP;
  SELECT count(*) INTO v_active FROM vie.scan_markets WHERE venue = p_venue AND product_type = p_product AND active AND rank <= s.universe_size;

  UPDATE vie.scan_markets SET active = false, deactivated_at = p_at
   WHERE venue = p_venue AND product_type = p_product AND active AND (rank IS NULL OR rank > s.universe_size);
  GET DIAGNOSTICS v_deactivated = ROW_COUNT;

  UPDATE vie.scan_venues SET last_universe_at = p_at, updated_at = now() WHERE venue = p_venue AND product_type = p_product;
  PERFORM vie.scan_log_event(p_venue, p_product, 'info', 'universe',
    jsonb_build_object('eligible', v_candidates, 'active', v_active, 'deactivated', v_deactivated, 'size', s.universe_size,
                       'minQuoteVolume24h', s.min_quote_volume_24h));
  RETURN jsonb_build_object('eligible', v_candidates, 'active', v_active, 'deactivated', v_deactivated);
END;
$$;

-- Public alert payloads contain kline-derived surge metrics only. Raw 24-hour ticker
-- values stay within the internal_derivation scope and out of the product fan-out queue.
CREATE OR REPLACE FUNCTION vie.scan_detect(p_market_id INTEGER, p_now TIMESTAMPTZ DEFAULT now()) RETURNS UUID
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s vie.scan_settings;
  m vie.scan_markets;
  v_end TIMESTAMPTZ;
  v_win INTERVAL;
  v_bars INTEGER;
  v_turnover NUMERIC;
  v_open NUMERIC;
  v_close NUMERIC;
  v_complete_days INTEGER;
  v_baseline NUMERIC;
  v_multiple NUMERIC;
  v_severity TEXT;
  v_event UUID;
  v_audience TEXT;
  v_status TEXT;
BEGIN
  SELECT * INTO s FROM vie.scan_settings;
  SELECT * INTO m FROM vie.scan_markets WHERE market_id = p_market_id;
  SELECT max(open_time) + interval '5 minutes' INTO v_end FROM vie.scan_bars WHERE market_id = p_market_id;
  IF v_end IS NULL OR (m.evaluated_through IS NOT NULL AND v_end <= m.evaluated_through) THEN RETURN NULL; END IF;
  v_win := make_interval(mins => s.window_minutes);
  v_bars := s.window_minutes / 5;

  -- Stale data is never evaluated as current (backfill windows are skipped, not alerted).
  IF v_end < p_now - make_interval(mins => s.max_age_minutes) THEN
    v_status := 'stale_window';
  ELSE
    SELECT count(*), sum(quote_volume),
           (array_agg(open_price ORDER BY open_time))[1], (array_agg(close_price ORDER BY open_time DESC))[1]
      INTO v_bars, v_turnover, v_open, v_close
      FROM vie.scan_bars WHERE market_id = p_market_id AND open_time >= v_end - v_win AND open_time < v_end;
    IF v_bars <> s.window_minutes / 5 THEN
      v_status := 'incomplete_window';
    ELSE
      SELECT count(*) FILTER (WHERE n = s.window_minutes / 5), avg(qv) FILTER (WHERE n = s.window_minutes / 5)
        INTO v_complete_days, v_baseline
        FROM (SELECT d, count(b.open_time) AS n, sum(b.quote_volume) AS qv
                FROM generate_series(1, s.baseline_days) d
                LEFT JOIN vie.scan_bars b ON b.market_id = p_market_id
                 AND b.open_time >= v_end - make_interval(days => d) - v_win AND b.open_time < v_end - make_interval(days => d)
               GROUP BY d) w;
      IF v_complete_days < s.baseline_days THEN
        v_status := 'insufficient_baseline';
      ELSIF COALESCE(m.quote_volume_24h, 0) < s.min_quote_volume_24h THEN
        v_status := 'below_liquidity_floor';
      ELSIF v_baseline < s.min_baseline_turnover THEN
        v_status := 'baseline_below_floor';
      ELSE
        v_multiple := round(v_turnover / v_baseline, 4);
        IF v_multiple < s.alert_multiple THEN
          v_status := 'normal';
        ELSIF EXISTS (SELECT 1 FROM vie.volume_surge_events e WHERE e.market_id = p_market_id
                       AND e.window_end > v_end - make_interval(mins => s.cooldown_minutes)) THEN
          v_status := 'cooldown';
        ELSE
          v_severity := CASE WHEN v_multiple >= s.high_multiple THEN 'high' ELSE 'alert' END;
          INSERT INTO vie.volume_surge_events (market_id, venue, product_type, symbol, window_start, window_end, window_turnover, baseline_turnover,
                                               multiple, severity, price_open, price_close, price_change_pct, quote_volume_24h, baseline_days, settings, detected_at)
          VALUES (p_market_id, m.venue, m.product_type, m.symbol, v_end - v_win, v_end, v_turnover, round(v_baseline, 2), v_multiple, v_severity,
                  v_open, v_close, round((v_close - v_open) / v_open * 100, 2), m.quote_volume_24h, s.baseline_days,
                  jsonb_build_object('alertMultiple', s.alert_multiple, 'highMultiple', s.high_multiple, 'windowMinutes', s.window_minutes,
                                     'baselineDays', s.baseline_days, 'cooldownMinutes', s.cooldown_minutes,
                                     'minQuoteVolume24h', s.min_quote_volume_24h, 'minBaselineTurnover', s.min_baseline_turnover),
                  greatest(p_now, v_end))
          ON CONFLICT (market_id, window_end) DO NOTHING
          RETURNING event_id INTO v_event;
          v_status := 'surge_' || v_severity;
          IF v_event IS NOT NULL THEN
            v_audience := vie.market_alert_audience(m.venue, m.product_type, p_now);
            IF v_audience IS NULL THEN
              v_status := v_status || '_not_delivered_no_display_rights';
            ELSE
              INSERT INTO vie_app.market_alerts (kind, source_ref, venue, product_type, symbol, audience, severity, payload)
              VALUES ('volume_surge', 'surge:' || v_event, m.venue, m.product_type, m.symbol, v_audience, v_severity,
                      jsonb_build_object('eventId', v_event, 'baseAsset', m.base_asset, 'windowStart', v_end - v_win, 'windowEnd', v_end,
                                         'windowMinutes', s.window_minutes, 'turnover', v_turnover, 'baseline', round(v_baseline, 2),
                                         'multiple', v_multiple, 'priceOpen', v_open, 'priceClose', v_close,
                                         'priceChangePct', round((v_close - v_open) / v_open * 100, 2), 'baselineDays', s.baseline_days,
                                         'detectedAt', greatest(p_now, v_end)))
              ON CONFLICT (source_ref) DO NOTHING;
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;
  UPDATE vie.scan_markets SET evaluated_through = v_end, last_eval_status = v_status WHERE market_id = p_market_id;
  RETURN v_event;
END;
$$;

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
       ) AS display_owner_risk_accepted,
       (vie.scan_ticker_entitlement(v.venue,v.product_type,now()) IS NOT NULL) AS ticker_collection_rights,
       EXISTS (
         SELECT 1 FROM vie.provider_entitlements e
          WHERE e.venue=v.venue AND e.product_type=v.product_type AND e.dataset='ticker_24h' AND e.access_channel='public_rest'
            AND e.purpose='internal_derivation'
            AND vie.owner_risk_acceptance_active(e.entitlement_id, now())
       ) AS ticker_owner_risk_accepted
  FROM vie.scan_venues v;
REVOKE ALL ON vie_app.v_scan_venue_risk FROM PUBLIC;
GRANT SELECT ON vie_app.v_scan_venue_risk TO vie_product_app;
REVOKE SELECT ON vie_app.v_scan_markets FROM vie_product_app;

INSERT INTO vie.schema_migrations (version) VALUES ('017_owner_risk_acceptance_public_access');
