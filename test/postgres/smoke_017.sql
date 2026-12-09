-- Migration 017 smoke: requested Binance AND Bybit public test scopes are active for every registrant.
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
  v_count INTEGER;
  v_forward UUID;
  v_ticker UUID;
  v_display UUID;
  v_binance_series UUID;
  v_bybit_series UUID;
  v_audience TEXT;
  v_market_id INTEGER;
  v_anchor TIMESTAMPTZ;
  v_scan_now TIMESTAMPTZ;
  v_event UUID;
  v_signal_alert_function TEXT;
  v RECORD;
BEGIN
  IF vie.current_territory() <> 'NG' THEN
    RAISE EXCEPTION 'migration 017 did not record the owner operating territory';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM vie.operating_profiles
     WHERE territory_code='NG' AND location_kind='owner_local'
       AND recorded_by='migration_017_owner_risk_acceptance'
  ) THEN RAISE EXCEPTION 'NG owner-local profile missing'; END IF;

  SELECT count(*) INTO v_count
    FROM vie.provider_entitlements
   WHERE register_source_id IN (
     'B1-binance-spot-klines-rest','B4-binance-usdm-klines-rest',
     'Y1-bybit-spot-klines-rest','Y2-bybit-linear-klines-rest'
   ) AND territory_code='NG'
     AND purpose IN ('private_forward_research','third_party_display')
     AND dataset='klines' AND access_channel='public_rest';
  IF v_count<>8 THEN RAISE EXCEPTION 'expected 8 provider entitlement rows, found %',v_count; END IF;

  IF EXISTS (
    SELECT 1 FROM vie.provider_entitlements
     WHERE register_source_id IN (
       'B1-binance-spot-klines-rest','B4-binance-usdm-klines-rest',
       'Y1-bybit-spot-klines-rest','Y2-bybit-linear-klines-rest',
       'B11-binance-spot-tickers-rest','B12-binance-usdm-tickers-rest',
       'Y7-bybit-spot-tickers-rest','Y8-bybit-linear-tickers-rest'
     )
       AND (rights_status NOT IN ('pending_terms_review','pending_written_clarification')
         OR terms_document IS NOT NULL OR terms_retrieved_at IS NOT NULL OR document_hash IS NOT NULL
         OR reviewer IS NOT NULL OR storage_permission<>'not_assessed'
         OR retention_permission<>'not_assessed' OR derived_data_permission<>'not_assessed')
  ) THEN RAISE EXCEPTION 'provider approval/evidence must not be fabricated'; END IF;

  SELECT count(*) INTO v_count FROM vie.provider_entitlements
   WHERE register_source_id IN ('B11-binance-spot-tickers-rest','B12-binance-usdm-tickers-rest','Y7-bybit-spot-tickers-rest','Y8-bybit-linear-tickers-rest')
     AND territory_code='NG' AND dataset='ticker_24h' AND purpose='internal_derivation' AND access_channel='public_rest';
  IF v_count<>4 THEN RAISE EXCEPTION 'expected 4 pending ticker_24h entitlement rows, found %',v_count; END IF;

  SELECT count(*) INTO v_count
    FROM vie.owner_risk_acceptance_events a
    JOIN vie.provider_entitlements e USING(entitlement_id)
   WHERE a.territory_code='NG' AND a.action='accepted'
     AND e.register_source_id IN (
       'B1-binance-spot-klines-rest','B4-binance-usdm-klines-rest',
       'Y1-bybit-spot-klines-rest','Y2-bybit-linear-klines-rest',
       'B11-binance-spot-tickers-rest','B12-binance-usdm-tickers-rest',
       'Y7-bybit-spot-tickers-rest','Y8-bybit-linear-tickers-rest'
     );
  IF v_count<>12 THEN RAISE EXCEPTION 'expected 12 owner risk acceptance events, found %',v_count; END IF;

  SELECT count(*) INTO v_count
    FROM vie.entitlement_register
   WHERE register_source_id IN (
     'B1-binance-spot-klines-rest','B4-binance-usdm-klines-rest',
     'Y1-bybit-spot-klines-rest','Y2-bybit-linear-klines-rest',
     'B11-binance-spot-tickers-rest','B12-binance-usdm-tickers-rest',
     'Y7-bybit-spot-tickers-rest','Y8-bybit-linear-tickers-rest'
   )
     AND permission_state='owner_risk_accepted_pending_provider_review';
  IF v_count<>12 THEN RAISE EXCEPTION 'rights register must show 12 owner decisions pending provider review, found %',v_count; END IF;

  -- All four venue/product combinations must be collectable and publicly displayable.
  FOR v IN SELECT * FROM (VALUES
    ('binance','spot'),('binance','linear_perpetual'),
    ('bybit','spot'),('bybit','linear_perpetual')
  ) AS scopes(venue,product_type) LOOP
    IF vie.scan_entitlement(v.venue,v.product_type,'private_forward_research',clock_timestamp()) IS NULL THEN
      RAISE EXCEPTION 'kline collection refused for %/%',v.venue,v.product_type;
    END IF;
    IF vie.scan_ticker_entitlement(v.venue,v.product_type,clock_timestamp()) IS NULL THEN
      RAISE EXCEPTION 'ticker universe derivation refused for %/%',v.venue,v.product_type;
    END IF;
    IF vie.scan_entitlement(v.venue,v.product_type,'third_party_display',clock_timestamp()) IS NULL THEN
      RAISE EXCEPTION 'third-party display refused for %/%',v.venue,v.product_type;
    END IF;
    IF vie.market_alert_audience(v.venue,v.product_type,clock_timestamp()) IS DISTINCT FROM 'public' THEN
      RAISE EXCEPTION 'public alert audience not enabled for %/%',v.venue,v.product_type;
    END IF;
  END LOOP;

  -- Create a normal exchange-backed series on Binance and Bybit and prove both can be published.
  PERFORM vie.scan_apply_tickers(
    'binance','spot',
    '[{"symbol":"BTCUSDT","quoteVolume":"100000000","lastPrice":"65000"}]'::jsonb,
    clock_timestamp()
  );
  SELECT series_1d_id INTO v_binance_series FROM vie.scan_markets
   WHERE venue='binance' AND product_type='spot' AND symbol='BTCUSDT';

  PERFORM vie.scan_apply_tickers(
    'bybit','linear_perpetual',
    '{"retCode":0,"result":{"list":[{"symbol":"BTCUSDT","turnover24h":"100000000","lastPrice":"65000"}]}}'::jsonb,
    clock_timestamp()
  );
  SELECT series_1d_id INTO v_bybit_series FROM vie.scan_markets
   WHERE venue='bybit' AND product_type='linear_perpetual' AND symbol='BTCUSDT';

  IF v_binance_series IS NULL OR vie.series_publication_refusal(v_binance_series) IS NOT NULL THEN
    RAISE EXCEPTION 'Binance public signal publication failed: %',vie.series_publication_refusal(v_binance_series);
  END IF;
  IF v_bybit_series IS NULL OR vie.series_publication_refusal(v_bybit_series) IS NOT NULL THEN
    RAISE EXCEPTION 'Bybit public signal publication failed: %',vie.series_publication_refusal(v_bybit_series);
  END IF;

  -- Verify the complete multi-timeframe volume-surge profile is installed.
  SELECT count(*) INTO v_count FROM vie.scan_surge_rules WHERE enabled;
  IF v_count<>4 THEN RAISE EXCEPTION 'expected four enabled volume-surge rules, found %',v_count; END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_5m_6h'
       AND source_timeframe='5m' AND window_minutes=5 AND baseline_mode='rolling_5m'
       AND baseline_lookback_minutes=360 AND min_baseline_samples=58) THEN
    RAISE EXCEPTION '5m vs rolling 6h surge rule is missing or misconfigured';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d'
       AND source_timeframe='5m' AND window_minutes=30 AND baseline_mode='same_slot_daily'
       AND baseline_lookback_days=3 AND min_baseline_samples=3) THEN
    RAISE EXCEPTION '30m vs 3d surge rule is missing or misconfigured';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_7d'
       AND source_timeframe='5m' AND window_minutes=60 AND baseline_mode='same_slot_daily'
       AND baseline_lookback_days=7 AND min_baseline_samples=7) THEN
    RAISE EXCEPTION '1h vs 7d surge rule is missing or misconfigured';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w'
       AND source_timeframe='1d' AND window_minutes=1440 AND baseline_mode='rolling_daily'
       AND baseline_lookback_days=28 AND min_baseline_samples=21) THEN
    RAISE EXCEPTION '1d vs 4w surge rule is missing or misconfigured';
  END IF;

  -- Exercise the real 3x volume-surge detector and make sure its alert audience is public.
  SELECT market_id INTO v_market_id FROM vie.scan_markets
   WHERE venue='binance' AND product_type='spot' AND symbol='BTCUSDT';
  v_scan_now:=clock_timestamp();
  v_anchor:=date_trunc('hour',v_scan_now)
    + make_interval(mins => (extract(minute FROM v_scan_now)::integer / 5) * 5);
  INSERT INTO vie.scan_bars
    (market_id,open_time,open_price,high_price,low_price,close_price,base_volume,quote_volume,trade_count,fetched_at)
  SELECT v_market_id,
         v_anchor-interval '1 hour'-make_interval(days=>d)+make_interval(mins=>i*5),
         65000,65200,64900,65100,
         CASE WHEN d=0 THEN 300000 ELSE 100000 END/65000.0,
         CASE WHEN d=0 THEN 300000 ELSE 100000 END,
         100,clock_timestamp()
    FROM generate_series(0,7) AS day_series(d)
    CROSS JOIN generate_series(0,11) AS bar_series(i);
  v_event:=vie.scan_detect(v_market_id,v_scan_now);
  IF v_event IS NULL THEN RAISE EXCEPTION '3x volume-surge detector did not create an event'; END IF;
  SELECT audience INTO v_audience FROM vie_app.market_alerts WHERE source_ref='surge:'||v_event;
  IF v_audience IS DISTINCT FROM 'public' THEN RAISE EXCEPTION 'volume-surge audience is not public: %',v_audience; END IF;
  IF (SELECT payload ? 'quoteVolume24h' OR payload ? 'rank' FROM vie_app.market_alerts WHERE source_ref='surge:'||v_event) THEN
    RAISE EXCEPTION 'public surge payload exposes ticker-derived 24h volume or rank';
  END IF;
  IF has_table_privilege('vie_product_app','vie_app.v_scan_markets','SELECT') THEN
    RAISE EXCEPTION 'product role can read internal ticker-derived market metadata';
  END IF;
  IF (SELECT payload ? 'quoteVolume24h' FROM vie_app.market_alerts WHERE source_ref='surge:'||v_event) THEN
    RAISE EXCEPTION 'public surge payload contains 24-hour ticker data outside internal_derivation scope';
  END IF;

  SELECT pg_get_functiondef('vie.scan_signal_alerts(timestamptz)'::regprocedure) INTO v_signal_alert_function;
  IF position('aud.audience = ''owner''' IN v_signal_alert_function)=0
     OR position('aud.audience IN' IN v_signal_alert_function)>0 THEN
    RAISE EXCEPTION 'public S05 lifecycle events must use publication fan-out and must not be queued twice';
  END IF;

  -- Public display, ticker derivation and kline collection are independently revocable.
  SELECT entitlement_id INTO v_display FROM vie.provider_entitlements
   WHERE register_source_id='Y2-bybit-linear-klines-rest' AND purpose='third_party_display'
   ORDER BY created_at DESC LIMIT 1;
  SELECT entitlement_id INTO v_forward FROM vie.provider_entitlements
   WHERE register_source_id='Y2-bybit-linear-klines-rest' AND purpose='private_forward_research'
   ORDER BY created_at DESC LIMIT 1;
  SELECT entitlement_id INTO v_ticker FROM vie.provider_entitlements
   WHERE register_source_id='Y8-bybit-linear-tickers-rest' AND purpose='internal_derivation'
   ORDER BY created_at DESC LIMIT 1;
  INSERT INTO vie.owner_risk_acceptance_events(entitlement_id,territory_code,action,actor,reason)
  VALUES(v_display,'NG','revoked','smoke_017','Smoke test: revoke Bybit public display and verify immediate refusal.');
  IF vie.market_alert_audience('bybit','linear_perpetual',clock_timestamp()) IS NOT NULL THEN
    RAISE EXCEPTION 'Bybit public display did not stop after revocation';
  END IF;
  IF vie.series_publication_refusal(v_bybit_series) IS NULL THEN
    RAISE EXCEPTION 'Bybit signal publication did not stop after display revocation';
  END IF;
  IF vie.scan_entitlement('bybit','linear_perpetual','private_forward_research',clock_timestamp()) IS NULL THEN
    RAISE EXCEPTION 'Bybit kline collection should remain enabled after display revocation';
  END IF;

  INSERT INTO vie.owner_risk_acceptance_events(entitlement_id,territory_code,action,actor,reason)
  VALUES(v_ticker,'NG','revoked','smoke_017','Smoke test: revoke ticker universe derivation without revoking klines.');
  IF vie.scan_ticker_entitlement('bybit','linear_perpetual',clock_timestamp()) IS NOT NULL THEN
    RAISE EXCEPTION 'Bybit ticker derivation did not stop after independent revocation';
  END IF;
  IF vie.scan_entitlement('bybit','linear_perpetual','private_forward_research',clock_timestamp()) IS NULL THEN
    RAISE EXCEPTION 'Bybit kline collection should remain enabled after ticker revocation';
  END IF;

  INSERT INTO vie.owner_risk_acceptance_events(entitlement_id,territory_code,action,actor,reason)
  VALUES(v_forward,'NG','revoked','smoke_017','Smoke test: revoke Bybit kline collection and verify immediate refusal.');
  IF vie.scan_entitlement('bybit','linear_perpetual','private_forward_research',clock_timestamp()) IS NOT NULL THEN
    RAISE EXCEPTION 'Bybit kline collection did not stop after revocation';
  END IF;
END;
$$;

ROLLBACK;
