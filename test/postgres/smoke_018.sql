-- Migration 018 smoke: five independently configurable multi-timeframe surge profiles.
\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE n INTEGER; v_market INTEGER; v_now TIMESTAMPTZ; v_latest_end TIMESTAMPTZ; v_window_end TIMESTAMPTZ; v_window_start TIMESTAMPTZ; v_event UUID;
BEGIN
  SELECT count(*) INTO n FROM vie.scan_surge_rules WHERE enabled;
  IF n<>5 THEN RAISE EXCEPTION 'expected five enabled surge profiles, found %',n; END IF;

  IF (SELECT bar_retention_days FROM vie.scan_settings)<>16 OR (SELECT baseline_days FROM vie.scan_settings)<>14 THEN
    RAISE EXCEPTION 'initial 5m backfill must cover 15 days plus the active window and retain 16 days';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_5m_6h'
      AND window_minutes=5 AND baseline_mode='rolling_5m'
      AND baseline_lookback_minutes BETWEEN 120 AND 720) THEN
    RAISE EXCEPTION '5m vs 2–12h profile missing or outside bounds';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d'
      AND window_minutes=30 AND baseline_mode='same_slot_daily' AND baseline_lookback_days BETWEEN 1 AND 3) THEN
    RAISE EXCEPTION '30m vs 1–3d profile missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d'
      AND window_minutes=60 AND baseline_mode='same_slot_daily'
      AND baseline_lookback_days BETWEEN 1 AND 3
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days) THEN
    RAISE EXCEPTION '1h vs 1–3d profile missing or outside bounds';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w'
      AND window_minutes=240 AND source_timeframe='5m' AND baseline_mode='same_slot_daily'
      AND baseline_lookback_days BETWEEN 4 AND 14
      AND min_baseline_samples BETWEEN 4 AND baseline_lookback_days) THEN
    RAISE EXCEPTION '4h vs 4d–2w profile missing or outside bounds';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w'
      AND window_minutes=1440 AND baseline_mode='rolling_daily'
      AND baseline_lookback_days BETWEEN 7 AND 90) THEN
    RAISE EXCEPTION '1d vs 1w–3mo profile missing or outside bounds';
  END IF;

  -- The four-hour rule is a 48-closed-bar aggregation and must accept a valid configuration.
  PERFORM vie_app.scan_update_surge_rule('surge_4h_2w',
    '{"lookback_days":7,"alert_multiple":3.5,"high_multiple":5,"cooldown_minutes":480,"min_baseline_turnover":25000}'::jsonb,
    'smoke_018');
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w'
      AND baseline_lookback_days=7 AND min_baseline_samples=7 AND alert_multiple=3.5) THEN
    RAISE EXCEPTION '4h profile configuration update failed';
  END IF;

  PERFORM vie_app.scan_update_surge_rule('surge_1h_1_3d',
    '{"lookback_days":1,"alert_multiple":3,"high_multiple":5,"cooldown_minutes":180,"min_baseline_turnover":10000}'::jsonb,
    'smoke_018');
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d'
      AND baseline_lookback_days=1 AND min_baseline_samples=1) THEN
    RAISE EXCEPTION '1h profile must support a one-day baseline';
  END IF;

  -- Invalid profile combinations must be rejected by database constraints.
  BEGIN
    UPDATE vie.scan_surge_rules SET baseline_lookback_days=3 WHERE rule_id='surge_4h_2w';
    RAISE EXCEPTION '4h profile accepted a lookback below four days';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE vie.scan_surge_rules SET baseline_lookback_days=15 WHERE rule_id='surge_4h_2w';
    RAISE EXCEPTION '4h profile accepted a lookback above fourteen days';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  PERFORM vie_app.scan_update_surge_rule('surge_30m_3d',
    '{"lookback_days":1,"alert_multiple":3,"high_multiple":5,"cooldown_minutes":120,"min_baseline_turnover":5000}'::jsonb,
    'smoke_018');
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d'
      AND baseline_lookback_days=1 AND min_baseline_samples=1) THEN
    RAISE EXCEPTION '30m profile must support a one-day baseline';
  END IF;
  PERFORM vie_app.scan_update_surge_rule('surge_30m_3d',
    '{"lookback_days":3,"alert_multiple":3,"high_multiple":5,"cooldown_minutes":120,"min_baseline_turnover":5000}'::jsonb,
    'smoke_018');

  -- The daily rule supports up to three months of completed daily history.
  PERFORM vie_app.scan_update_surge_rule('surge_1d_4w',
    '{"lookback_days":90,"alert_multiple":3,"high_multiple":5,"cooldown_minutes":1440,"min_baseline_turnover":100000}'::jsonb,
    'smoke_018');
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w'
      AND baseline_lookback_days=90 AND min_baseline_samples>=7) THEN
    RAISE EXCEPTION 'daily profile must support a 90-day baseline';
  END IF;

  -- Admins can add another five-minute-aligned slot without a code or migration change.
  PERFORM vie_app.scan_create_surge_rule('surge_15m_3d','15m vs same UTC slot over 3d',
    15,3,3,5,120,5000,'smoke_018');
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_15m_3d'
      AND window_minutes=15 AND baseline_mode='same_slot_daily' AND baseline_lookback_days=3) THEN
    RAISE EXCEPTION 'custom 15m profile creation failed';
  END IF;

  PERFORM vie_app.scan_update_surge_rule('surge_4h_2w',
    '{"lookback_days":14,"alert_multiple":3,"high_multiple":5,"cooldown_minutes":480,"min_baseline_turnover":25000}'::jsonb,
    'smoke_018');

  -- Exercise the real 4h detector with 14 same-slot historical windows and one elevated current window.
  PERFORM vie.scan_apply_tickers(
    'binance','spot',
    '[{"symbol":"BTCUSDT","quoteVolume":"100000000","lastPrice":"65000"}]'::jsonb,
    clock_timestamp()
  );
  SELECT market_id INTO v_market FROM vie.scan_markets
   WHERE venue='binance' AND product_type='spot' AND symbol='BTCUSDT';
  IF v_market IS NULL THEN RAISE EXCEPTION '4h detector fixture market was not created'; END IF;

  v_now:=clock_timestamp();
  v_latest_end:=to_timestamp(floor(extract(epoch FROM v_now)/300)*300);
  v_window_end:=to_timestamp(floor(extract(epoch FROM v_latest_end)/14400)*14400);
  v_window_start:=v_window_end-interval '4 hours';

  INSERT INTO vie.scan_bars
    (market_id,open_time,open_price,high_price,low_price,close_price,base_volume,quote_volume,trade_count,fetched_at)
  SELECT v_market,
         v_window_start-make_interval(days=>d)+make_interval(mins=>i*5),
         65000,65200,64900,65100,1000/65000.0,1000,100,v_now
    FROM generate_series(1,14) AS days(d)
    CROSS JOIN generate_series(0,47) AS bars(i);

  INSERT INTO vie.scan_bars
    (market_id,open_time,open_price,high_price,low_price,close_price,base_volume,quote_volume,trade_count,fetched_at)
  SELECT v_market,v_window_start+make_interval(mins=>i*5),
         65000,65200,64900,65100,4000/65000.0,4000,100,v_now
    FROM generate_series(0,47) AS bars(i);

  -- Keep the latest source bar fresh; this is not part of the 4h completed comparison window.
  IF v_latest_end>v_window_end THEN
    INSERT INTO vie.scan_bars
      (market_id,open_time,open_price,high_price,low_price,close_price,base_volume,quote_volume,trade_count,fetched_at)
    SELECT v_market, v_window_end+make_interval(mins=>i*5),
           65000,65200,64900,65100,1000/65000.0,1000,100,v_now
      FROM generate_series(0,((extract(epoch FROM (v_latest_end-v_window_end))/300)::integer)-1) AS bars(i)
    ON CONFLICT (market_id,open_time) DO NOTHING;
  END IF;

  v_event:=vie.scan_detect(v_market,v_now);
  IF NOT EXISTS (SELECT 1 FROM vie.volume_surge_events
                  WHERE market_id=v_market AND rule_id='surge_4h_2w'
                    AND window_end=v_window_end AND multiple>=3) THEN
    RAISE EXCEPTION '4h detector did not create the expected 3x event (returned %)',v_event;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie_app.market_alerts a
                  JOIN vie.volume_surge_events e ON a.source_ref='surge:'||e.event_id
                 WHERE e.market_id=v_market AND e.rule_id='surge_4h_2w' AND a.audience='public') THEN
    RAISE EXCEPTION '4h event was not queued for the public audience';
  END IF;
END
$$;
ROLLBACK;
