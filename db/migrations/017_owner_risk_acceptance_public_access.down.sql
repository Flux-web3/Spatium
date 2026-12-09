-- Roll back migration 017. Pending provider entitlement rows are deliberately retained:
-- the provider-rights history is immutable and the rows remain pending/unapproved. Removing the
-- owner-risk event table/helper disables the override immediately.

-- The ticker_24h dataset value remains in the permission check because the append-only pending
-- ticker entitlement records are retained on rollback, just like the kline records. No ticker access
-- remains enabled: the scanner functions below are restored to the kline-only implementation.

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
    IF vie.scan_entitlement(v.venue, v.product_type, 'private_forward_research', p_now) IS NULL THEN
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
  v_candidates INTEGER;
  v_active INTEGER;
  v_deactivated INTEGER;
  v_5m_from BIGINT;
  v_1d_from BIGINT;
  r RECORD;
  v_series UUID;
  v_endpoint TEXT;
BEGIN
  IF v_entitlement IS NULL THEN
    RAISE EXCEPTION 'Universe for %/% refused: no approved, current klines public_rest entitlement for private_forward_research', p_venue, p_product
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

DROP FUNCTION IF EXISTS vie.scan_ticker_entitlement(TEXT, TEXT, TIMESTAMPTZ);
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
    IF vie.scan_entitlement(v.venue, v.product_type, 'private_forward_research', p_now) IS NULL THEN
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
  v_candidates INTEGER;
  v_active INTEGER;
  v_deactivated INTEGER;
  v_5m_from BIGINT;
  v_1d_from BIGINT;
  r RECORD;
  v_series UUID;
  v_endpoint TEXT;
BEGIN
  IF v_entitlement IS NULL THEN
    RAISE EXCEPTION 'Universe for %/% refused: no approved, current klines public_rest entitlement for private_forward_research', p_venue, p_product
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

DROP FUNCTION IF EXISTS vie.scan_ticker_entitlement(TEXT, TEXT, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS vie.owner_risk_acceptance_active(UUID, TIMESTAMPTZ);
DROP TABLE IF EXISTS vie.owner_risk_acceptance_events;
-- The NG operating-territory record is append-only and intentionally remains as owner-provided configuration.
DELETE FROM vie.schema_migrations
 WHERE version = '017_owner_risk_acceptance_public_access';
