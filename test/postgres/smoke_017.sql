-- Migration 017 smoke: owner risk acceptance is visible, scoped, revocable and distinct from provider approval.
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
  v_count INTEGER;
  v_forward UUID;
  v_public UUID;
  v_series UUID;
  v_audience TEXT;
  v_event UUID;
  v_market_id INTEGER;
  v_anchor TIMESTAMPTZ;
  v_scan_now TIMESTAMPTZ;
  v_signal_alert_function TEXT;
BEGIN
  IF vie.current_territory() <> 'NG' THEN
    RAISE EXCEPTION 'migration 017 did not record the owner operating territory';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.operating_profiles WHERE territory_code = 'NG' AND location_kind = 'owner_local' AND recorded_by = 'migration_017_owner_risk_acceptance') THEN
    RAISE EXCEPTION 'NG owner-local operating profile is missing';
  END IF;

  SELECT count(*) INTO v_count
    FROM vie.provider_entitlements
   WHERE register_source_id IN (
     'B1-binance-spot-klines-rest', 'B4-binance-usdm-klines-rest',
     'Y1-bybit-spot-klines-rest', 'Y2-bybit-linear-klines-rest'
   )
     AND territory_code = 'NG'
     AND purpose IN ('private_forward_research', 'third_party_display')
     AND dataset = 'klines' AND access_channel = 'public_rest';
  IF v_count <> 8 THEN RAISE EXCEPTION 'expected 8 scoped pending entitlements, found %', v_count; END IF;

  IF EXISTS (
    SELECT 1 FROM vie.provider_entitlements
     WHERE register_source_id IN (
       'B1-binance-spot-klines-rest', 'B4-binance-usdm-klines-rest',
       'Y1-bybit-spot-klines-rest', 'Y2-bybit-linear-klines-rest'
     )
       AND (rights_status NOT IN ('pending_terms_review', 'pending_written_clarification')
         OR terms_document IS NOT NULL OR terms_retrieved_at IS NOT NULL OR document_hash IS NOT NULL
         OR reviewer IS NOT NULL OR storage_permission <> 'not_assessed'
         OR retention_permission <> 'not_assessed' OR third_party_display_permission <> 'not_assessed')
  ) THEN RAISE EXCEPTION 'owner risk acceptance must not fabricate provider approval or terms evidence'; END IF;

  IF EXISTS (
    SELECT 1 FROM vie.provider_entitlements e
     WHERE e.register_source_id IN (
       'B1-binance-spot-klines-rest', 'B4-binance-usdm-klines-rest',
       'Y1-bybit-spot-klines-rest', 'Y2-bybit-linear-klines-rest'
     )
       AND NOT vie.owner_risk_acceptance_active(e.entitlement_id, clock_timestamp())
  ) THEN RAISE EXCEPTION 'one or more owner risk acceptance records are missing or inactive'; END IF;

  SELECT entitlement_id INTO v_forward
    FROM vie.provider_entitlements
   WHERE register_source_id = 'B1-binance-spot-klines-rest'
     AND purpose = 'private_forward_research' AND territory_code = 'NG'
   ORDER BY created_at DESC LIMIT 1;
  SELECT entitlement_id INTO v_public
    FROM vie.provider_entitlements
   WHERE register_source_id = 'B1-binance-spot-klines-rest'
     AND purpose = 'third_party_display' AND territory_code = 'NG'
   ORDER BY created_at DESC LIMIT 1;

  IF v_forward IS NULL OR v_public IS NULL THEN RAISE EXCEPTION 'missing spot research or display entitlement'; END IF;
  IF vie.scan_entitlement('binance', 'spot', 'private_forward_research', clock_timestamp()) IS NULL THEN
    RAISE EXCEPTION 'scanner collection did not resolve the owner-risk-accepted Binance entitlement';
  END IF;
  IF vie.scan_entitlement('binance', 'spot', 'third_party_display', clock_timestamp()) IS NULL THEN
    RAISE EXCEPTION 'third-party display did not resolve the owner-risk-accepted Binance entitlement';
  END IF;
  v_audience := vie.market_alert_audience('binance', 'spot', clock_timestamp());
  IF v_audience IS DISTINCT FROM 'public' THEN RAISE EXCEPTION 'market alerts should be public under the explicit owner risk decision, got %', v_audience; END IF;

  -- Exercise the normal series creation and DB collection gate, then verify the independent
  -- third-party-display scope permits publishing the scanner's SHADOW/SIMULATED series.
  PERFORM vie.scan_apply_tickers(
    'binance', 'spot',
    '[{"symbol":"BTCUSDT","quoteVolume":"100000000","lastPrice":"65000"}]'::jsonb,
    clock_timestamp()
  );
  SELECT series_1d_id INTO v_series
    FROM vie.scan_markets
   WHERE venue = 'binance' AND product_type = 'spot' AND symbol = 'BTCUSDT';
  IF v_series IS NULL THEN RAISE EXCEPTION 'scanner did not create its daily forward-research series'; END IF;
  IF vie.series_publication_refusal(v_series) IS NOT NULL THEN
    RAISE EXCEPTION 'scanner series should be publishable under the separate owner-risk-accepted display scope: %',
      vie.series_publication_refusal(v_series);
  END IF;

  -- Prove the production detector can enqueue a real-rule volume surge for the public audience.
  -- The generated candles are transaction-local fixtures and are rolled back at the end of this smoke.
  SELECT market_id INTO v_market_id
    FROM vie.scan_markets
   WHERE venue = 'binance' AND product_type = 'spot' AND symbol = 'BTCUSDT';
  v_anchor := date_trunc('hour', clock_timestamp());
  v_scan_now := v_anchor + interval '1 minute';
  INSERT INTO vie.scan_bars
    (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
  SELECT v_market_id,
         v_anchor - interval '1 hour' - make_interval(days => d) + make_interval(mins => i * 5),
         65000, 65200, 64900, 65100,
         CASE WHEN d = 0 THEN 300000 ELSE 100000 END / 65000.0,
         CASE WHEN d = 0 THEN 300000 ELSE 100000 END,
         100, clock_timestamp()
    FROM generate_series(0, 7) AS day_series(d)
    CROSS JOIN generate_series(0, 11) AS bar_series(i);
  v_event := vie.scan_detect(v_market_id, v_scan_now);
  IF v_event IS NULL THEN RAISE EXCEPTION '3x volume-surge fixture did not produce an event'; END IF;
  SELECT audience INTO v_audience
    FROM vie_app.market_alerts WHERE source_ref = 'surge:' || v_event;
  IF v_audience IS DISTINCT FROM 'public' THEN RAISE EXCEPTION 'volume-surge queue should target all registrants, got %', v_audience; END IF;

  -- S05 lifecycle fan-out must include the public audience when the matching display decision is active.
  SELECT pg_get_functiondef('vie.scan_signal_alerts(timestamptz)'::regprocedure) INTO v_signal_alert_function;
  IF position('aud.audience IN (''owner'', ''public'')' IN v_signal_alert_function) = 0 THEN
    RAISE EXCEPTION 'S05 signal lifecycle fan-out is not configured for public display';
  END IF;

  -- Revoking the third-party display decision removes public alerting and publication immediately,
  -- while collection remains active until its separate private-forward decision is revoked.
  INSERT INTO vie.owner_risk_acceptance_events
    (entitlement_id, territory_code, action, actor, reason)
  VALUES (v_public, 'NG', 'revoked', 'smoke_017', 'Smoke test: revoke the public display risk decision and verify immediate denial.');
  IF vie.owner_risk_acceptance_active(v_public, clock_timestamp()) THEN RAISE EXCEPTION 'revoked public display decision is still active'; END IF;
  IF vie.market_alert_audience('binance', 'spot', clock_timestamp()) IS NOT NULL THEN
    RAISE EXCEPTION 'public alert audience must stop immediately after display decision revocation';
  END IF;
  IF vie.series_publication_refusal(v_series) IS NULL THEN
    RAISE EXCEPTION 'signal publication must stop immediately after display decision revocation';
  END IF;

  INSERT INTO vie.owner_risk_acceptance_events
    (entitlement_id, territory_code, action, actor, reason)
  VALUES (v_forward, 'NG', 'revoked', 'smoke_017', 'Smoke test: revoke the collection risk decision and verify immediate denial.');
  IF vie.scan_entitlement('binance', 'spot', 'private_forward_research', clock_timestamp()) IS NOT NULL THEN
    RAISE EXCEPTION 'scanner collection must stop immediately after collection decision revocation';
  END IF;
END;
$$;

ROLLBACK;
