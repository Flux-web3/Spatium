-- Migration 036: restore agreed surge horizons and prevent daily-candle starvation.
-- The 5m user-facing alert stays disabled; its profile spans a rolling 2–12h baseline.
-- One existing request slot per venue/product/tick is reserved for due daily candles.
BEGIN;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_profile_valid;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_named_profile_bounds;
UPDATE vie.scan_surge_rules SET baseline_lookback_minutes=720,min_baseline_samples=24,label='5m vs rolling 2–12h',
 enabled=false,updated_at=now(),updated_by='migration_036' WHERE rule_id='surge_5m_6h';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=3,min_baseline_samples=1,label='30m vs same UTC slot over 1–3d',
 updated_at=now(),updated_by='migration_036' WHERE rule_id='surge_30m_3d';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=3,min_baseline_samples=1,label='1h vs same UTC hour over 1–3d',
 updated_at=now(),updated_by='migration_036' WHERE rule_id='surge_1h_1_3d';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=14,min_baseline_samples=4,label='4h vs same UTC 4h slot over 4–14d',
 updated_at=now(),updated_by='migration_036' WHERE rule_id='surge_4h_2w';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=90,min_baseline_samples=7,label='1d vs rolling 7–90d',
 updated_at=now(),updated_by='migration_036' WHERE rule_id='surge_1d_4w';

ALTER TABLE vie.scan_surge_rules ADD CONSTRAINT scan_surge_rules_profile_valid CHECK (
 (baseline_mode='rolling_5m' AND source_timeframe='5m' AND window_minutes=5
  AND baseline_lookback_minutes BETWEEN 120 AND 720 AND baseline_lookback_minutes%5=0
  AND baseline_lookback_days IS NULL AND min_baseline_samples BETWEEN 12 AND baseline_lookback_minutes/5)
 OR
 (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes BETWEEN 30 AND 1435
  AND window_minutes%5=0 AND baseline_lookback_minutes IS NULL
  AND baseline_lookback_days BETWEEN 1 AND 14 AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
 OR
 (baseline_mode='rolling_daily' AND source_timeframe='1d' AND window_minutes=1440
  AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 7 AND 90
  AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
);
ALTER TABLE vie.scan_surge_rules ADD CONSTRAINT scan_surge_rules_named_profile_bounds CHECK (
 (rule_id<>'surge_30m_3d' OR baseline_lookback_days BETWEEN 1 AND 3)
 AND (rule_id<>'surge_1h_1_3d' OR baseline_lookback_days BETWEEN 1 AND 3)
 AND (rule_id<>'surge_4h_2w' OR baseline_lookback_days BETWEEN 4 AND 14)
 AND (rule_id<>'surge_1d_4w' OR baseline_lookback_days BETWEEN 7 AND 90)
);

-- Keep owner-admin custom slots at 30m+, with configurable 1–14 day same-slot baselines.
CREATE OR REPLACE FUNCTION vie_app.scan_create_surge_rule(
 p_rule_id TEXT,p_label TEXT,p_window_minutes INTEGER,p_baseline_days INTEGER,
 p_alert_multiple NUMERIC,p_high_multiple NUMERIC,p_cooldown_minutes INTEGER,
 p_min_baseline_turnover NUMERIC,p_actor TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $create_surge$
DECLARE r vie.scan_surge_rules;
BEGIN
 IF p_actor IS NULL OR char_length(p_actor) NOT BETWEEN 1 AND 128 THEN RAISE EXCEPTION 'actor required' USING ERRCODE='22023'; END IF;
 IF p_rule_id IS NULL OR char_length(p_rule_id) NOT BETWEEN 3 AND 40 OR p_rule_id~'[^a-z0-9_]'
  OR p_label IS NULL OR char_length(btrim(p_label)) NOT BETWEEN 3 AND 80
  OR p_window_minutes IS NULL OR p_window_minutes NOT BETWEEN 30 AND 1435 OR p_window_minutes%5<>0
  OR p_baseline_days IS NULL OR p_baseline_days NOT BETWEEN 1 AND 14
  OR p_alert_multiple IS NULL OR p_alert_multiple NOT BETWEEN 1.5 AND 5
  OR p_high_multiple IS DISTINCT FROM 5
  OR p_cooldown_minutes IS NULL OR p_cooldown_minutes NOT BETWEEN 5 AND 10080
  OR p_min_baseline_turnover IS NULL OR p_min_baseline_turnover<=0 THEN
  RAISE EXCEPTION 'invalid custom surge profile: use a 30m+ window and a 1–14 day same-slot baseline' USING ERRCODE='23514';
 END IF;
 INSERT INTO vie.scan_surge_rules
  (rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
   baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
   min_baseline_turnover,max_data_age_minutes,updated_at,updated_by)
 VALUES(p_rule_id,btrim(p_label),true,'5m',p_window_minutes,'same_slot_daily',NULL,p_baseline_days,
  p_baseline_days,p_alert_multiple,p_high_multiple,p_cooldown_minutes,p_min_baseline_turnover,15,now(),p_actor)
 RETURNING * INTO r;
 PERFORM vie.scan_log_event(NULL,NULL,'info','surge_rule_created',
  jsonb_build_object('actor',p_actor,'ruleId',p_rule_id,'windowMinutes',p_window_minutes,
   'baselineDays',p_baseline_days,'label',p_label));
 RETURN to_jsonb(r);
END;
$create_surge$;
REVOKE ALL ON FUNCTION vie_app.scan_create_surge_rule(TEXT,TEXT,INTEGER,INTEGER,NUMERIC,NUMERIC,INTEGER,NUMERIC,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vie_app.scan_create_surge_rule(TEXT,TEXT,INTEGER,INTEGER,NUMERIC,NUMERIC,INTEGER,NUMERIC,TEXT) TO vie_product_app;

-- Fair, bounded dispatch: one due daily candle first, then remaining 5m requests.
-- Existing per-venue caps and exponential 10006 backoff are deliberately unchanged.
CREATE OR REPLACE FUNCTION vie.scan_dispatch(p_now timestamp with time zone DEFAULT now())
 RETURNS jsonb LANGUAGE plpgsql SET search_path TO 'pg_catalog','pg_temp'
AS $function$
DECLARE
 s vie.scan_settings; v RECORD; m RECORD; v_budget INTEGER; v_daily_limit INTEGER;
 v_sent INTEGER:=0; v_now_ms BIGINT:=(extract(epoch FROM p_now)*1000)::bigint;
 v_last_5m BIGINT; v_last_1d BIGINT; v_end BIGINT; v_id BIGINT; v_url TEXT; v_refused INTEGER:=0;
BEGIN
 SELECT * INTO s FROM vie.scan_settings;
 IF NOT s.enabled THEN RETURN jsonb_build_object('sent',0,'reason','scanner_disabled'); END IF;
 IF to_regprocedure('net.http_get(text,jsonb,jsonb,integer)') IS NULL THEN RETURN jsonb_build_object('sent',0,'reason','pg_net_unavailable'); END IF;
 v_last_5m:=((v_now_ms-10000)/300000)*300000-300000;
 v_last_1d:=((v_now_ms-60000)/86400000)*86400000-86400000;
 FOR v IN SELECT * FROM vie.scan_venues ORDER BY venue,product_type LOOP
  IF NOT v.enabled THEN
   UPDATE vie.scan_venues SET status='disabled' WHERE venue=v.venue AND product_type=v.product_type AND status<>'disabled'; CONTINUE;
  END IF;
  IF vie.scan_entitlement(v.venue,v.product_type,'private_forward_research',p_now) IS NULL
   OR vie.scan_ticker_entitlement(v.venue,v.product_type,p_now) IS NULL THEN
   v_refused:=v_refused+1;
   UPDATE vie.scan_venues SET status='rights_not_approved' WHERE venue=v.venue AND product_type=v.product_type AND status<>'rights_not_approved'; CONTINUE;
  END IF;
  IF v.backoff_until IS NOT NULL AND v.backoff_until>p_now THEN CONTINUE; END IF;
  v_budget:=v.max_requests_per_tick;
  IF (v.last_universe_at IS NULL OR v.last_universe_at<p_now-make_interval(mins=>s.universe_refresh_minutes))
   AND NOT EXISTS(SELECT 1 FROM vie.scan_requests WHERE venue=v.venue AND product_type=v.product_type AND kind='tickers') THEN
   v_url:=vie.scan_ticker_url(v.venue,v.product_type); v_id:=vie.scan_http_get(v_url);
   INSERT INTO vie.scan_requests(request_id,venue,product_type,kind,url,dispatched_at) VALUES(v_id,v.venue,v.product_type,'tickers',v_url,p_now);
   v_budget:=v_budget-1; v_sent:=v_sent+1;
  END IF;

  -- Avoid starvation from continuous 5m demand. Active daily markets are caught up first;
  -- inactive historical series still follow so retained research positions remain evaluable.
  v_daily_limit:=LEAST(v_budget,1);
  FOR m IN
   SELECT sm.* FROM vie.scan_markets sm
   JOIN vie.candle_series cs ON cs.series_id=sm.series_1d_id AND cs.collection_enabled
   WHERE sm.venue=v.venue AND sm.product_type=v.product_type
    AND sm.next_1d_ms IS NOT NULL AND sm.next_1d_ms<=v_last_1d
    AND NOT EXISTS(SELECT 1 FROM vie.scan_requests r WHERE r.market_id=sm.market_id AND r.kind='kline_1d')
   ORDER BY sm.active DESC,sm.next_1d_ms,sm.market_id
   LIMIT GREATEST(v_daily_limit,0)
  LOOP
   v_end:=least(m.next_1d_ms+999*86400000::bigint,v_last_1d);
   v_url:=vie.scan_kline_url(v.venue,v.product_type,m.symbol,'1d',m.next_1d_ms,v_end,((v_end-m.next_1d_ms)/86400000+1)::integer);
   v_id:=vie.scan_http_get(v_url);
   INSERT INTO vie.scan_requests(request_id,venue,product_type,kind,market_id,start_ms,end_ms,url,dispatched_at)
    VALUES(v_id,v.venue,v.product_type,'kline_1d',m.market_id,m.next_1d_ms,v_end,v_url,p_now);
   v_budget:=v_budget-1; v_sent:=v_sent+1;
  END LOOP;

  FOR m IN SELECT * FROM vie.scan_markets sm
   WHERE sm.venue=v.venue AND sm.product_type=v.product_type AND sm.active
    AND sm.next_5m_ms IS NOT NULL AND sm.next_5m_ms<=v_last_5m
    AND NOT EXISTS(SELECT 1 FROM vie.scan_requests r WHERE r.market_id=sm.market_id AND r.kind='kline_5m')
   ORDER BY (sm.next_5m_ms>=v_last_5m-3600000) DESC,sm.rank NULLS LAST,sm.next_5m_ms
   LIMIT GREATEST(v_budget,0)
  LOOP
   v_end:=least(m.next_5m_ms+999*300000,v_last_5m);
   v_url:=vie.scan_kline_url(v.venue,v.product_type,m.symbol,'5m',m.next_5m_ms,v_end,((v_end-m.next_5m_ms)/300000+1)::integer);
   v_id:=vie.scan_http_get(v_url);
   INSERT INTO vie.scan_requests(request_id,venue,product_type,kind,market_id,start_ms,end_ms,url,dispatched_at)
    VALUES(v_id,v.venue,v.product_type,'kline_5m',m.market_id,m.next_5m_ms,v_end,v_url,p_now);
   v_budget:=v_budget-1; v_sent:=v_sent+1;
  END LOOP;

  UPDATE vie.scan_venues SET requests_sent=requests_sent+(v.max_requests_per_tick-v_budget),
   status=CASE WHEN status IN('not_started','rights_not_approved','disabled','backoff') THEN 'running' ELSE status END,
   updated_at=now() WHERE venue=v.venue AND product_type=v.product_type AND v_budget<v.max_requests_per_tick;
 END LOOP;
 RETURN jsonb_build_object('sent',v_sent,'venuesWithoutRights',v_refused);
END;
$function$;
INSERT INTO vie.schema_migrations(version) VALUES ('036_forward_shadow_daily_priority_and_surge_profiles');
COMMIT;
