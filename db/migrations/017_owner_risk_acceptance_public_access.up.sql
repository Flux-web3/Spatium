-- Migration 017: explicitly audited owner risk acceptance for limited live market-data use.
--
-- IMPORTANT:
-- This is NOT a provider licence, terms review, or provider-granted third-party-display right.
-- Provider entitlements remain pending and every terms/permission field remains unassessed.
-- This records the owner's 2026-12-09 operational instruction for audit purposes only.
-- It does NOT override provider terms, enable collection, authorize derived data, or permit display.
-- Provider-rights gates in migration 016 remain unchanged and fail closed until the relevant
-- provider terms/evidence and permission fields are formally reviewed and approved.

CREATE TABLE vie.owner_risk_acceptance_events (
  risk_event_id BIGSERIAL PRIMARY KEY,
  entitlement_id UUID NOT NULL REFERENCES vie.provider_entitlements(entitlement_id),
  territory_code TEXT NOT NULL CHECK (territory_code ~ '^[A-Z]{2}$'),
  action TEXT NOT NULL CHECK (action IN ('accepted', 'revoked')),
  actor TEXT NOT NULL CHECK (char_length(btrim(actor)) BETWEEN 2 AND 128),
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 20 AND 1200),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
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
       'Owner instruction dated 2026-12-09: records the requested Binance/Bybit public spot and linear-perpetual kline collection and derived-output display for audit. This event is not provider permission or a licence and does not enable collection, storage, derivation, alerts or third-party display. Those activities remain blocked until applicable provider terms or written permission are reviewed and the required rights evidence is recorded.'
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

-- Owner-risk events are audit metadata only. The provider-rights gates defined in migration 016
-- remain authoritative: pending terms never become collectible or publishable by an owner event.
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
     AND aud.audience IN ('owner', 'public')
  ON CONFLICT (source_ref) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- The label exposes an owner audit decision without treating it as a provider entitlement or permission.
CREATE OR REPLACE VIEW vie.entitlement_register AS
SELECT e.*,
       CASE
         WHEN e.rights_status = 'approved' THEN 'approved_' || e.purpose
         WHEN EXISTS (
           SELECT 1
             FROM vie.owner_risk_acceptance_events a
            WHERE a.entitlement_id = e.entitlement_id
              AND a.territory_code = e.territory_code
              AND a.action = 'accepted'
              AND NOT EXISTS (
                SELECT 1
                  FROM vie.owner_risk_acceptance_events newer
                 WHERE newer.entitlement_id = a.entitlement_id
                   AND newer.risk_event_id > a.risk_event_id
              )
         ) THEN 'owner_risk_decision_recorded_pending_provider_review'
         ELSE e.rights_status
       END AS permission_state
  FROM vie.provider_entitlements e;

INSERT INTO vie.schema_migrations (version) VALUES ('017_owner_risk_acceptance_public_access');
