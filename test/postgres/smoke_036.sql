\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE v_def TEXT;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_5m_6h' AND enabled=false AND baseline_mode='rolling_5m' AND baseline_lookback_minutes=720 AND min_baseline_samples=116) THEN RAISE EXCEPTION '5m profile must remain disabled with 2–12h rolling horizon'; END IF;
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d' AND window_minutes=30 AND baseline_mode='same_slot_daily' AND baseline_lookback_days=3 AND min_baseline_samples=3) THEN RAISE EXCEPTION '30m profile must be same-slot 1–3d'; END IF;
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d' AND window_minutes=60 AND baseline_mode='same_slot_daily' AND baseline_lookback_days=3 AND min_baseline_samples=3) THEN RAISE EXCEPTION '1h profile must be same-slot 1–3d'; END IF;
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w' AND window_minutes=240 AND baseline_mode='same_slot_daily' AND baseline_lookback_days=14 AND min_baseline_samples=14) THEN RAISE EXCEPTION '4h profile must be same-slot 4–14d'; END IF;
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w' AND window_minutes=1440 AND baseline_mode='rolling_daily' AND baseline_lookback_days=90 AND min_baseline_samples=68) THEN RAISE EXCEPTION '1d profile must be rolling 7–90d'; END IF;
 PERFORM vie_app.scan_create_surge_rule('smoke_custom_1d_036','Custom 45m one-day slot',45,1,3,5,30,1000,'smoke_036');
 PERFORM vie_app.scan_create_surge_rule('smoke_custom_14d_036','Custom 4h fourteen-day slot',240,14,3,5,30,1000,'smoke_036');
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='smoke_custom_1d_036' AND baseline_lookback_days=1 AND min_baseline_samples=1)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='smoke_custom_14d_036' AND baseline_lookback_days=14 AND min_baseline_samples=14) THEN RAISE EXCEPTION 'admin RPC did not persist 1/14-day custom slot bounds'; END IF;
 BEGIN
  PERFORM vie_app.scan_create_surge_rule('smoke_custom_15d_036','Invalid fifteen-day slot',45,15,3,5,30,1000,'smoke_036');
  RAISE EXCEPTION 'custom slot accepted >14-day baseline';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  PERFORM vie_app.scan_create_surge_rule('smoke_custom_15m_036','Invalid fifteen-minute slot',15,3,3,5,30,1000,'smoke_036');
  RAISE EXCEPTION 'custom slot accepted <30m window';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 PERFORM vie_app.scan_update_surge_rule('surge_30m_3d','{"lookback_days":1}'::jsonb,'smoke_036');
 PERFORM vie_app.scan_update_surge_rule('surge_30m_3d','{"lookback_days":3}'::jsonb,'smoke_036');
 PERFORM vie_app.scan_update_surge_rule('surge_1h_1_3d','{"lookback_days":1}'::jsonb,'smoke_036');
 PERFORM vie_app.scan_update_surge_rule('surge_1h_1_3d','{"lookback_days":3}'::jsonb,'smoke_036');
 PERFORM vie_app.scan_update_surge_rule('surge_4h_2w','{"lookback_days":4}'::jsonb,'smoke_036');
 PERFORM vie_app.scan_update_surge_rule('surge_4h_2w','{"lookback_days":14}'::jsonb,'smoke_036');
 PERFORM vie_app.scan_update_surge_rule('surge_1d_4w','{"lookback_days":7}'::jsonb,'smoke_036');
 PERFORM vie_app.scan_update_surge_rule('surge_1d_4w','{"lookback_days":90}'::jsonb,'smoke_036');
 v_def:=pg_get_functiondef('vie.scan_dispatch(timestamptz)'::regprocedure);
 IF position('v_daily_limit:=LEAST(v_budget,1)' IN v_def)=0 OR position('ORDER BY sm.active DESC,sm.next_1d_ms,sm.market_id' IN v_def)=0
 OR position('kind=''kline_1d''' IN v_def)>=position('kind=''kline_5m''' IN v_def) THEN RAISE EXCEPTION 'dispatch must prioritize daily evidence'; END IF;
 IF EXISTS(SELECT 1 FROM vie.scan_venues WHERE venue='bybit' AND max_requests_per_tick>3) THEN RAISE EXCEPTION 'Bybit rate cap must remain <=3'; END IF;
END;
$test$;
ROLLBACK;
