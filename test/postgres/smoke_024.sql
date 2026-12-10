-- Migration 024 smoke: requested multi-week and multi-month baseline horizons.
\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE
  v_market INTEGER;
  v_market_surge_5x INTEGER;
  v_market_high INTEGER;
  v_market_critical INTEGER;
  v_now TIMESTAMPTZ;
  v_latest_end TIMESTAMPTZ;
  v_window_end TIMESTAMPTZ;
  v_window_start TIMESTAMPTZ;
  v_event UUID;
  v_samples INTEGER;
  v_fn TEXT;
BEGIN
  IF (SELECT baseline_days FROM vie.scan_settings)<>30
     OR (SELECT bar_retention_days FROM vie.scan_settings)<>34 THEN
    RAISE EXCEPTION '5m source backfill/retention must support a 30-day baseline plus the active window';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_5m_6h' AND enabled=false) THEN
    RAISE EXCEPTION '5m alert rule must remain disabled';
  END IF;
  BEGIN
    UPDATE vie.scan_surge_rules SET enabled=true WHERE rule_id='surge_5m_6h';
    RAISE EXCEPTION '5m alert rule was re-enabled';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d'
      AND window_minutes=30 AND baseline_lookback_days=7 AND min_baseline_samples=7) THEN
    RAISE EXCEPTION '30m profile must default to a 7-day same-slot average';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d'
      AND window_minutes=60 AND baseline_lookback_days=14 AND min_baseline_samples=14) THEN
    RAISE EXCEPTION '1h profile must default to a 14-day same-slot average';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w'
      AND window_minutes=240 AND baseline_lookback_days=30 AND min_baseline_samples=30) THEN
    RAISE EXCEPTION '4h profile must default to a 30-day same-slot average';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w'
      AND window_minutes=1440 AND baseline_lookback_days=90 AND min_baseline_samples=68) THEN
    RAISE EXCEPTION 'daily profile must default to 90 completed daily candles with a 75%% minimum sample threshold';
  END IF;

  -- 30m and 1h accept both edges of the 7–14 day range and reject values outside it.
  PERFORM vie_app.scan_update_surge_rule('surge_30m_3d','{"lookback_days":7}'::jsonb,'smoke_024');
  PERFORM vie_app.scan_update_surge_rule('surge_30m_3d','{"lookback_days":14}'::jsonb,'smoke_024');
  PERFORM vie_app.scan_update_surge_rule('surge_1h_1_3d','{"lookback_days":7}'::jsonb,'smoke_024');
  PERFORM vie_app.scan_update_surge_rule('surge_1h_1_3d','{"lookback_days":14}'::jsonb,'smoke_024');
  BEGIN
    UPDATE vie.scan_surge_rules SET baseline_lookback_days=6 WHERE rule_id='surge_30m_3d';
    RAISE EXCEPTION '30m accepted a baseline shorter than seven days';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE vie.scan_surge_rules SET baseline_lookback_days=15 WHERE rule_id='surge_1h_1_3d';
    RAISE EXCEPTION '1h accepted a baseline longer than fourteen days';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- 4h accepts 14 and 30 days, and rejects either side of its supported range.
  PERFORM vie_app.scan_update_surge_rule('surge_4h_2w','{"lookback_days":14}'::jsonb,'smoke_024');
  PERFORM vie_app.scan_update_surge_rule('surge_4h_2w','{"lookback_days":30}'::jsonb,'smoke_024');
  BEGIN
    UPDATE vie.scan_surge_rules SET baseline_lookback_days=13 WHERE rule_id='surge_4h_2w';
    RAISE EXCEPTION '4h accepted a baseline shorter than fourteen days';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE vie.scan_surge_rules SET baseline_lookback_days=31 WHERE rule_id='surge_4h_2w';
    RAISE EXCEPTION '4h accepted a baseline longer than thirty days';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Daily accepts 30 and 180 completed candles; the 90-day default requires 68 real observations.
  PERFORM vie_app.scan_update_surge_rule('surge_1d_4w','{"lookback_days":30}'::jsonb,'smoke_024');
  SELECT min_baseline_samples INTO v_samples FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w';
  IF v_samples<>23 THEN RAISE EXCEPTION 'daily 30-day baseline should require 23 real samples, got %',v_samples; END IF;
  PERFORM vie_app.scan_update_surge_rule('surge_1d_4w','{"lookback_days":180}'::jsonb,'smoke_024');
  SELECT min_baseline_samples INTO v_samples FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w';
  IF v_samples<>135 THEN RAISE EXCEPTION 'daily 180-day baseline should require 135 real samples, got %',v_samples; END IF;
  BEGIN
    UPDATE vie.scan_surge_rules SET baseline_lookback_days=29 WHERE rule_id='surge_1d_4w';
    RAISE EXCEPTION 'daily profile accepted fewer than thirty days';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE vie.scan_surge_rules SET baseline_lookback_days=181 WHERE rule_id='surge_1d_4w';
    RAISE EXCEPTION 'daily profile accepted more than 180 days';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- The product severity boundaries are fixed: 5x starts high, exactly 15x remains high, >15x is critical.
  BEGIN
    PERFORM vie_app.scan_update_surge_rule('surge_30m_3d','{"high_multiple":15}'::jsonb,'smoke_024');
    RAISE EXCEPTION 'owner API accepted a modified 5x high-alert boundary';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    IF SQLERRM NOT LIKE '%high_multiple is fixed at 5x%' THEN RAISE; END IF;
  END;
  BEGIN
    UPDATE vie.scan_surge_rules SET high_multiple=15 WHERE rule_id='surge_30m_3d';
    RAISE EXCEPTION 'database accepted high_multiple other than 5x';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  SELECT pg_get_functiondef('vie.scan_detect(integer,timestamp with time zone)'::regprocedure) INTO v_fn;
  IF position('v_multiple>5' IN replace(v_fn,' ',''))=0 OR position('v_multiple>15' IN replace(v_fn,' ',''))=0
     OR position('v_multiple>=5' IN replace(v_fn,' ',''))>0 OR position('''critical''' IN v_fn)=0 THEN
    RAISE EXCEPTION 'scanner does not implement a strict >15x critical boundary';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='volume_surge_events_severity_check') THEN
    RAISE EXCEPTION 'append-only volume events cannot persist critical severity';
  END IF;
  INSERT INTO vie_app.market_alerts(kind,source_ref,venue,product_type,symbol,audience,severity,payload)
  VALUES ('volume_surge','migration_024_critical_fixture','binance','spot','BTCUSDT','public','critical','{}'::jsonb);

  -- High severity is fixed at 5x; >15x is critical, while exactly 15x remains high.
  BEGIN
    PERFORM vie_app.scan_update_surge_rule('surge_4h_2w','{"high_multiple":4}'::jsonb,'smoke_024');
    RAISE EXCEPTION 'admin update changed the fixed 5x high-severity threshold';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;

  -- Custom intraday profiles may use the full 1–30 day same-slot horizon and the fixed 5x high threshold.
  PERFORM vie_app.scan_create_surge_rule('surge_custom_30d_024','2h custom 30-day baseline',
    120,30,4,5,120,5000,'smoke_024');
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_custom_30d_024'
      AND window_minutes=120 AND baseline_lookback_days=30 AND min_baseline_samples=30
      AND alert_multiple=4 AND high_multiple=5) THEN
    RAISE EXCEPTION 'custom 30-day profile creation did not preserve its validated settings';
  END IF;
  BEGIN
    PERFORM vie_app.scan_create_surge_rule('surge_custom_31d_024','2h custom 31-day baseline',
      120,31,4,5,120,5000,'smoke_024');
    RAISE EXCEPTION 'custom profile accepted more than thirty baseline days';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    PERFORM vie_app.scan_create_surge_rule('surge_custom_bad_high_024','2h invalid high threshold',
      120,14,4,6,120,5000,'smoke_024');
    RAISE EXCEPTION 'custom profile accepted a non-fixed high threshold';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Restore the 30-day 4h baseline and exercise the actual detector across three severity bands.
  PERFORM vie_app.scan_update_surge_rule('surge_4h_2w','{"lookback_days":30,"alert_multiple":3}'::jsonb,'smoke_024');
  PERFORM vie.scan_apply_tickers(
    'binance','spot',
    '[{"symbol":"BTCUSDT","quoteVolume":"100000000","lastPrice":"65000"},
      {"symbol":"ADAUSDT","quoteVolume":"100000000","lastPrice":"150"},
      {"symbol":"ETHUSDT","quoteVolume":"100000000","lastPrice":"3000"},
      {"symbol":"SOLUSDT","quoteVolume":"100000000","lastPrice":"150"}]'::jsonb,
    clock_timestamp()
  );
  SELECT market_id INTO v_market FROM vie.scan_markets
   WHERE venue='binance' AND product_type='spot' AND symbol='BTCUSDT';
  SELECT market_id INTO v_market_surge_5x FROM vie.scan_markets
   WHERE venue='binance' AND product_type='spot' AND symbol='ADAUSDT';
  SELECT market_id INTO v_market_high FROM vie.scan_markets
   WHERE venue='binance' AND product_type='spot' AND symbol='ETHUSDT';
  SELECT market_id INTO v_market_critical FROM vie.scan_markets
   WHERE venue='binance' AND product_type='spot' AND symbol='SOLUSDT';
  IF v_market IS NULL OR v_market_surge_5x IS NULL OR v_market_high IS NULL OR v_market_critical IS NULL THEN
    RAISE EXCEPTION '30-day 4h severity fixture markets were not created';
  END IF;

  v_now:=clock_timestamp();
  v_latest_end:=to_timestamp(floor(extract(epoch FROM v_now)/300)*300);
  v_window_end:=to_timestamp(floor(extract(epoch FROM v_latest_end)/14400)*14400);
  v_window_start:=v_window_end-interval '4 hours';

  INSERT INTO vie.scan_bars
    (market_id,open_time,open_price,high_price,low_price,close_price,base_volume,quote_volume,trade_count,fetched_at)
  SELECT m.market_id,
         v_window_start-make_interval(days=>d)+make_interval(mins=>i*5),
         CASE m.symbol WHEN 'BTCUSDT' THEN 65000 WHEN 'ETHUSDT' THEN 3000 ELSE 150 END,
         CASE m.symbol WHEN 'BTCUSDT' THEN 65200 WHEN 'ETHUSDT' THEN 3020 ELSE 151 END,
         CASE m.symbol WHEN 'BTCUSDT' THEN 64900 WHEN 'ETHUSDT' THEN 2990 ELSE 149 END,
         CASE m.symbol WHEN 'BTCUSDT' THEN 65100 WHEN 'ETHUSDT' THEN 3010 ELSE 150.5 END,
         1000/CASE m.symbol WHEN 'BTCUSDT' THEN 65000.0 WHEN 'ETHUSDT' THEN 3000.0 ELSE 150.0 END,
         1000,100,v_now
    FROM vie.scan_markets m
    CROSS JOIN generate_series(1,30) AS days(d)
    CROSS JOIN generate_series(0,47) AS bars(i)
   WHERE m.market_id IN (v_market,v_market_surge_5x,v_market_high,v_market_critical);

  INSERT INTO vie.scan_bars
    (market_id,open_time,open_price,high_price,low_price,close_price,base_volume,quote_volume,trade_count,fetched_at)
  SELECT m.market_id,v_window_start+make_interval(mins=>i*5),
         CASE m.symbol WHEN 'BTCUSDT' THEN 65000 WHEN 'ETHUSDT' THEN 3000 ELSE 150 END,
         CASE m.symbol WHEN 'BTCUSDT' THEN 65200 WHEN 'ETHUSDT' THEN 3020 ELSE 151 END,
         CASE m.symbol WHEN 'BTCUSDT' THEN 64900 WHEN 'ETHUSDT' THEN 2990 ELSE 149 END,
         CASE m.symbol WHEN 'BTCUSDT' THEN 65100 WHEN 'ETHUSDT' THEN 3010 ELSE 150.5 END,
         CASE m.symbol WHEN 'BTCUSDT' THEN 4000/65000.0 WHEN 'ADAUSDT' THEN 5000/150.0 WHEN 'ETHUSDT' THEN 15000/3000.0 ELSE 16000/150.0 END,
         CASE m.symbol WHEN 'BTCUSDT' THEN 4000 WHEN 'ADAUSDT' THEN 5000 WHEN 'ETHUSDT' THEN 15000 ELSE 16000 END,
         100,v_now
    FROM vie.scan_markets m
    CROSS JOIN generate_series(0,47) AS bars(i)
   WHERE m.market_id IN (v_market,v_market_surge_5x,v_market_high,v_market_critical);

  IF v_latest_end>v_window_end THEN
    INSERT INTO vie.scan_bars
      (market_id,open_time,open_price,high_price,low_price,close_price,base_volume,quote_volume,trade_count,fetched_at)
    SELECT m.market_id,v_window_end+make_interval(mins=>i*5),
           CASE m.symbol WHEN 'BTCUSDT' THEN 65000 WHEN 'ETHUSDT' THEN 3000 ELSE 150 END,
           CASE m.symbol WHEN 'BTCUSDT' THEN 65200 WHEN 'ETHUSDT' THEN 3020 ELSE 151 END,
           CASE m.symbol WHEN 'BTCUSDT' THEN 64900 WHEN 'ETHUSDT' THEN 2990 ELSE 149 END,
           CASE m.symbol WHEN 'BTCUSDT' THEN 65100 WHEN 'ETHUSDT' THEN 3010 ELSE 150.5 END,
           1000/CASE m.symbol WHEN 'BTCUSDT' THEN 65000.0 WHEN 'ETHUSDT' THEN 3000.0 ELSE 150.0 END,
           1000,100,v_now
      FROM vie.scan_markets m
      CROSS JOIN generate_series(0,((extract(epoch FROM (v_latest_end-v_window_end))/300)::integer)-1) AS bars(i)
     WHERE m.market_id IN (v_market,v_market_surge_5x,v_market_high,v_market_critical)
    ON CONFLICT (market_id,open_time) DO NOTHING;
  END IF;

  PERFORM vie.scan_detect(v_market,v_now);
  PERFORM vie.scan_detect(v_market_surge_5x,v_now);
  PERFORM vie.scan_detect(v_market_high,v_now);
  PERFORM vie.scan_detect(v_market_critical,v_now);
  IF NOT EXISTS (SELECT 1 FROM vie.volume_surge_events
                  WHERE market_id=v_market AND rule_id='surge_4h_2w'
                    AND window_end=v_window_end AND multiple=4 AND baseline_samples=30 AND severity='alert') THEN
    RAISE EXCEPTION '30-day 4h detector failed to create expected alert severity';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.volume_surge_events
                  WHERE market_id=v_market_surge_5x AND rule_id='surge_4h_2w'
                    AND window_end=v_window_end AND multiple=5 AND baseline_samples=30 AND severity='alert') THEN
    RAISE EXCEPTION 'exactly 5x must remain in the surge tier';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.volume_surge_events
                  WHERE market_id=v_market_high AND rule_id='surge_4h_2w'
                    AND window_end=v_window_end AND multiple=15 AND baseline_samples=30 AND severity='high') THEN
    RAISE EXCEPTION 'exactly 15x must remain high severity';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.volume_surge_events
                  WHERE market_id=v_market_critical AND rule_id='surge_4h_2w'
                    AND window_end=v_window_end AND multiple>15 AND baseline_samples=30 AND severity='critical') THEN
    RAISE EXCEPTION 'greater than 15x must be critical severity';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie_app.market_alerts
                  WHERE symbol='SOLUSDT' AND severity='critical' AND kind='volume_surge') THEN
    RAISE EXCEPTION 'critical severity did not reach the market alert queue';
  END IF;
END
$$;
ROLLBACK;
