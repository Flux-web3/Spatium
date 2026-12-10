-- Migration 027: activation boundary for point-in-time liquidity qualification.
-- Prevent pre-feature surge history from being published as new unverified volume alerts.
-- Preserve any candidates created in the few minutes between 026 deployment and this correction.

ALTER TABLE vie.scan_liquidity_policies
  ADD COLUMN IF NOT EXISTS qualified_from TIMESTAMPTZ NOT NULL DEFAULT now();

UPDATE vie.scan_liquidity_policies p
SET qualified_from = COALESCE(
  (SELECT min(e.detected_at)
     FROM vie.volume_surge_events e
    WHERE e.product_type=p.product_type
      AND e.detected_at>=now()-interval '5 minutes'),
  now()
);

COMMENT ON COLUMN vie.scan_liquidity_policies.qualified_from IS
 'Earliest surge-event timestamp eligible for L2 liquidity assessment/publication. Excludes pre-rollout historical events; initialized from the brief rollout window so no new candidate is lost.';

CREATE OR REPLACE FUNCTION vie.scan_orderbook_tick(p_now TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 q RECORD; v RECORD; v_id BIGINT; v_body TEXT; v_status INTEGER; v_headers JSONB; v_found BOOLEAN;
 v_error TEXT; v_timeout BOOLEAN; v_payload JSONB; v_done INTEGER:=0; v_sent INTEGER:=0; v_failed INTEGER:=0;
BEGIN
 IF to_regclass('net._http_response') IS NULL THEN RETURN jsonb_build_object('sent',0,'processed',0,'reason','pg_net_unavailable'); END IF;
 -- Resolve completed L2 requests first.
 FOR q IN SELECT * FROM vie.liquidity_orderbook_requests ORDER BY requested_at LIMIT 50 LOOP
  v_payload:=NULL; v_error:=NULL; v_status:=NULL; v_headers:=NULL; v_timeout:=false;
  EXECUTE 'SELECT true,status_code,content,headers,COALESCE(timed_out,false),error_msg FROM net._http_response WHERE id=$1'
    INTO v_found,v_status,v_body,v_headers,v_timeout,v_error USING q.request_id;
  IF NOT COALESCE(v_found,false) THEN
    IF q.requested_at<p_now-interval '2 minutes' THEN
      PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,p_now,'ORDERBOOK_RESPONSE_TIMEOUT');
      DELETE FROM vie.liquidity_orderbook_requests WHERE request_id=q.request_id;
      v_failed:=v_failed+1;
    END IF;
    CONTINUE;
  END IF;
  DELETE FROM vie.liquidity_orderbook_requests WHERE request_id=q.request_id;
  BEGIN
   IF v_timeout OR v_status IS NULL OR v_status<>200 THEN
     PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,p_now,'ORDERBOOK_HTTP_'||COALESCE(v_status::text,'NO_STATUS'));
     v_failed:=v_failed+1;
   ELSE
     v_payload:=v_body::jsonb;
     IF q.venue='bybit' AND COALESCE(v_payload->>'retCode','')<>'0' THEN
       PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,p_now,'BYBIT_RET_'||COALESCE(v_payload->>'retCode','UNKNOWN'));
       v_failed:=v_failed+1;
     ELSE
       PERFORM vie.liquidity_assess_and_publish(q.event_id,v_payload,p_now,NULL);
       v_done:=v_done+1;
     END IF;
   END IF;
  EXCEPTION WHEN OTHERS THEN
   PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,p_now,'ORDERBOOK_PROCESSING_ERROR');
   v_failed:=v_failed+1;
  END;
  BEGIN EXECUTE 'DELETE FROM net._http_response WHERE id=$1' USING q.request_id; EXCEPTION WHEN OTHERS THEN NULL; END;
 END LOOP;
 -- Candidate-only requests: maximum one new snapshot per venue per 30-second tick.
 FOR v IN
  SELECT * FROM (
   SELECT e.event_id,e.market_id,e.venue,e.product_type,e.symbol,
          row_number() OVER(PARTITION BY e.venue ORDER BY e.detected_at,e.event_id) AS venue_rank
     FROM vie.volume_surge_events e
     JOIN vie.scan_markets m ON m.market_id=e.market_id
     JOIN vie.scan_liquidity_policies lp ON lp.product_type=e.product_type AND lp.enabled
       AND e.detected_at>=lp.qualified_from
    WHERE NOT EXISTS(SELECT 1 FROM vie.liquidity_assessments a WHERE a.event_id=e.event_id)
      AND NOT EXISTS(SELECT 1 FROM vie.liquidity_orderbook_requests r WHERE r.event_id=e.event_id)
      AND e.detected_at>=p_now-interval '10 minutes'
      AND m.active=true
  ) candidates WHERE venue_rank<=1
 LOOP
  IF vie.scan_orderbook_entitlement(v.venue,v.product_type,'private_forward_research',p_now) IS NULL THEN
    PERFORM vie.liquidity_assess_and_publish(v.event_id,NULL,p_now,'ORDERBOOK_ENTITLEMENT_NOT_ACCEPTED');
    v_failed:=v_failed+1;
  ELSE
    v_id:=vie.scan_http_get(vie.scan_orderbook_url(v.venue,v.product_type,v.symbol));
    INSERT INTO vie.liquidity_orderbook_requests(request_id,event_id,market_id,venue,product_type,symbol,url,requested_at)
    VALUES(v_id,v.event_id,v.market_id,v.venue,v.product_type,v.symbol,vie.scan_orderbook_url(v.venue,v.product_type,v.symbol),p_now)
    ON CONFLICT(event_id) DO NOTHING;
    v_sent:=v_sent+1;
  END IF;
 END LOOP;
 -- Do not lose events if the live book cannot be fetched; after ten minutes publish them explicitly unverified.
 FOR v IN
  SELECT e.event_id FROM vie.volume_surge_events e
  JOIN vie.scan_liquidity_policies lp ON lp.product_type=e.product_type AND lp.enabled
    AND e.detected_at>=lp.qualified_from
  WHERE e.detected_at<p_now-interval '10 minutes'
    AND NOT EXISTS(SELECT 1 FROM vie.liquidity_assessments a WHERE a.event_id=e.event_id)
    AND NOT EXISTS(SELECT 1 FROM vie.liquidity_orderbook_requests r WHERE r.event_id=e.event_id)
  ORDER BY e.detected_at LIMIT 100
 LOOP
  PERFORM vie.liquidity_assess_and_publish(v.event_id,NULL,p_now,'ORDERBOOK_REQUEST_DEFERRED');
  v_failed:=v_failed+1;
 END LOOP;
 RETURN jsonb_build_object('sent',v_sent,'processed',v_done,'unverified',v_failed);
END;
$$;
REVOKE ALL ON FUNCTION vie.scan_orderbook_tick(TIMESTAMPTZ) FROM PUBLIC;

CREATE OR REPLACE FUNCTION vie.scan_detect(p_market_id integer, p_now timestamp with time zone DEFAULT now())
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  s vie.scan_settings;
  m vie.scan_markets;
  r vie.scan_surge_rules;
  v_latest_5m_end TIMESTAMPTZ;
  v_last_window_end TIMESTAMPTZ;
  v_window_start TIMESTAMPTZ;
  v_window_end TIMESTAMPTZ;
  v_turnover NUMERIC;
  v_baseline NUMERIC;
  v_open NUMERIC;
  v_close NUMERIC;
  v_current_bars INTEGER;
  v_expected_bars INTEGER;
  v_samples INTEGER;
  v_status TEXT;
  v_multiple NUMERIC;
  v_severity TEXT;
  v_event UUID;
  v_last_event UUID;
  v_audience TEXT;
  v_anomaly_flags JSONB;
  v_daily RECORD;
BEGIN
  SELECT * INTO s FROM vie.scan_settings;
  SELECT * INTO m FROM vie.scan_markets WHERE market_id=p_market_id AND active;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT max(open_time)+interval '5 minutes' INTO v_latest_5m_end
    FROM vie.scan_bars WHERE market_id=p_market_id;

  FOR r IN SELECT * FROM vie.scan_surge_rules WHERE enabled ORDER BY window_minutes,rule_id LOOP
    INSERT INTO vie.scan_surge_rule_state(market_id,rule_id) VALUES(p_market_id,r.rule_id) ON CONFLICT DO NOTHING;
    SELECT last_window_end INTO v_last_window_end
      FROM vie.scan_surge_rule_state WHERE market_id=p_market_id AND rule_id=r.rule_id;
    v_event:=NULL; v_baseline:=NULL; v_samples:=0; v_turnover:=NULL; v_open:=NULL; v_close:=NULL; v_status:=NULL;

    IF r.source_timeframe='1d' THEN
      SELECT mc.open_time,mc.close_time,mc.quote_volume,mc.open_price,mc.close_price,mc.fetched_at
        INTO v_daily
        FROM vie.market_candles mc
       WHERE mc.series_id=m.series_1d_id AND mc.close_time<=p_now
       ORDER BY mc.close_time DESC LIMIT 1;
      IF NOT FOUND THEN
        UPDATE vie.scan_surge_rule_state SET last_eval_status='daily_history_unavailable',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      v_window_start:=v_daily.open_time; v_window_end:=v_daily.close_time;
      IF v_last_window_end IS NOT NULL AND v_window_end<=v_last_window_end THEN CONTINUE; END IF;
      IF v_daily.fetched_at<p_now-make_interval(mins=>r.max_data_age_minutes) THEN
        UPDATE vie.scan_surge_rule_state SET last_window_end=v_window_end,last_eval_status='stale_daily_candle',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      v_turnover:=v_daily.quote_volume; v_open:=v_daily.open_price; v_close:=v_daily.close_price;
      IF v_turnover IS NULL THEN
        UPDATE vie.scan_surge_rule_state SET last_window_end=v_window_end,last_eval_status='daily_quote_volume_unavailable',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      SELECT count(*)::integer,avg(q.quote_volume) INTO v_samples,v_baseline
        FROM (
          SELECT mc.quote_volume FROM vie.market_candles mc
           WHERE mc.series_id=m.series_1d_id
             AND mc.open_time>=v_window_start-make_interval(days=>r.baseline_lookback_days)
             AND mc.open_time<v_window_start AND mc.close_time<=v_window_start
             AND mc.quote_volume IS NOT NULL
           ORDER BY mc.open_time DESC LIMIT r.baseline_lookback_days
        ) q;
    ELSE
      IF v_latest_5m_end IS NULL THEN
        UPDATE vie.scan_surge_rule_state SET last_eval_status='five_minute_history_unavailable',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      v_window_end:=to_timestamp(floor(extract(epoch FROM v_latest_5m_end)/(r.window_minutes*60))*(r.window_minutes*60));
      IF v_last_window_end IS NOT NULL AND v_window_end<=v_last_window_end THEN CONTINUE; END IF;
      IF p_now-v_latest_5m_end>make_interval(mins=>r.max_data_age_minutes) THEN
        UPDATE vie.scan_surge_rule_state SET last_window_end=v_window_end,last_eval_status='stale_5m_data',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      v_window_start:=v_window_end-make_interval(mins=>r.window_minutes);
      v_expected_bars:=r.window_minutes/5;
      SELECT count(*)::integer,sum(b.quote_volume),
             (array_agg(b.open_price ORDER BY b.open_time))[1],
             (array_agg(b.close_price ORDER BY b.open_time DESC))[1]
        INTO v_current_bars,v_turnover,v_open,v_close
        FROM vie.scan_bars b
       WHERE b.market_id=p_market_id AND b.open_time>=v_window_start AND b.open_time<v_window_end;
      IF v_current_bars<>v_expected_bars THEN
        UPDATE vie.scan_surge_rule_state SET last_window_end=v_window_end,last_eval_status='incomplete_window',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      IF r.baseline_mode='rolling_5m' THEN
        SELECT count(*)::integer,avg(b.quote_volume) INTO v_samples,v_baseline
          FROM vie.scan_bars b
         WHERE b.market_id=p_market_id
           AND b.open_time>=v_window_start-make_interval(mins=>r.baseline_lookback_minutes)
           AND b.open_time<v_window_start;
      ELSE
        WITH samples AS (
          SELECT d.day_offset,count(b.open_time)::integer AS bar_count,sum(b.quote_volume) AS turnover
            FROM generate_series(1,r.baseline_lookback_days) AS d(day_offset)
            LEFT JOIN vie.scan_bars b
              ON b.market_id=p_market_id
             AND b.open_time>=v_window_start-make_interval(days=>d.day_offset)
             AND b.open_time<v_window_end-make_interval(days=>d.day_offset)
           GROUP BY d.day_offset
        )
        SELECT count(*) FILTER (WHERE bar_count=v_expected_bars)::integer,
               avg(turnover) FILTER (WHERE bar_count=v_expected_bars)
          INTO v_samples,v_baseline FROM samples;
      END IF;
    END IF;

    IF v_samples<1 OR v_baseline IS NULL OR v_baseline<=0 THEN
      UPDATE vie.scan_surge_rule_state SET last_eval_status='insufficient_baseline',updated_at=now()
       WHERE market_id=p_market_id AND rule_id=r.rule_id;
      CONTINUE;
    END IF;
    v_anomaly_flags := '[]'::jsonb;
    IF v_samples<r.min_baseline_samples THEN
      v_anomaly_flags := v_anomaly_flags || jsonb_build_array('SPARSE_HISTORY');
    END IF;
    IF v_baseline<r.min_baseline_turnover THEN
      v_anomaly_flags := v_anomaly_flags || jsonb_build_array('LOW_BASELINE_ANOMALY');
    END IF;
    IF COALESCE(m.quote_volume_24h,0)<s.min_quote_volume_24h THEN
      v_anomaly_flags := v_anomaly_flags || jsonb_build_array('LOW_24H_TURNOVER');
    END IF;
    v_multiple:=round(v_turnover/v_baseline,4);
    IF v_multiple<r.alert_multiple THEN
      v_status:='normal';
    ELSIF EXISTS (
      SELECT 1 FROM vie.volume_surge_events e WHERE e.market_id=p_market_id AND e.rule_id=r.rule_id
        AND e.window_end>v_window_end-make_interval(mins=>r.cooldown_minutes)
    ) THEN
      v_status:='cooldown';
    ELSE
      v_severity:=CASE WHEN v_multiple>15 THEN 'critical' WHEN v_multiple>5 THEN 'high' ELSE 'alert' END;
      INSERT INTO vie.volume_surge_events
        (market_id,venue,product_type,symbol,window_start,window_end,window_turnover,baseline_turnover,multiple,severity,
         price_open,price_close,price_change_pct,quote_volume_24h,baseline_days,settings,detected_at,
         rule_id,window_minutes,baseline_mode,baseline_lookback_minutes,baseline_lookback_days,baseline_samples,anomaly_flags)
      VALUES
        (p_market_id,m.venue,m.product_type,m.symbol,v_window_start,v_window_end,v_turnover,round(v_baseline,2),v_multiple,v_severity,
         v_open,v_close,round((v_close-v_open)/v_open*100,2),m.quote_volume_24h,COALESCE(r.baseline_lookback_days,0),
         jsonb_build_object('ruleId',r.rule_id,'alertMultiple',r.alert_multiple,'highMultiple',r.high_multiple,
           'cooldownMinutes',r.cooldown_minutes,'baselineMode',r.baseline_mode,
           'baselineLookbackMinutes',r.baseline_lookback_minutes,'baselineLookbackDays',r.baseline_lookback_days,
           'minBaselineSamples',r.min_baseline_samples,'minBaselineTurnover',r.min_baseline_turnover,
           'anomalyFlags',v_anomaly_flags),
         greatest(p_now,v_window_end),r.rule_id,r.window_minutes,r.baseline_mode,
         r.baseline_lookback_minutes,r.baseline_lookback_days,v_samples,v_anomaly_flags)
      ON CONFLICT (market_id,rule_id,window_end) DO NOTHING
      RETURNING event_id INTO v_event;
      v_status:='surge_'||v_severity||CASE WHEN jsonb_array_length(v_anomaly_flags)>0 THEN '_anomalous' ELSE '' END;
      IF v_event IS NOT NULL THEN v_last_event:=v_event; END IF;
    END IF;
    UPDATE vie.scan_surge_rule_state SET last_window_end=v_window_end,last_eval_status=v_status,updated_at=now()
     WHERE market_id=p_market_id AND rule_id=r.rule_id;
  END LOOP;

  IF v_latest_5m_end IS NOT NULL THEN
    UPDATE vie.scan_markets SET evaluated_through=v_latest_5m_end,last_eval_status='multi_rule_scan'
     WHERE market_id=p_market_id;
  END IF;
  RETURN v_last_event;
END;
$function$;

DO $schedule$
DECLARE j BIGINT;
BEGIN
 IF to_regclass('cron.job') IS NOT NULL THEN
   FOR j IN SELECT jobid FROM cron.job WHERE jobname='spatium-liquidity-qualification' LOOP
     PERFORM cron.unschedule(j);
   END LOOP;
   PERFORM cron.schedule('spatium-liquidity-qualification','30 seconds',
     $job$SELECT vie.scan_orderbook_tick()$job$);
 END IF;
END
$schedule$;

DO $schedule$
DECLARE j BIGINT;
BEGIN
 IF to_regclass('cron.job') IS NOT NULL THEN
   FOR j IN SELECT jobid FROM cron.job WHERE jobname='spatium-liquidity-qualification' LOOP
     PERFORM cron.unschedule(j);
   END LOOP;
   PERFORM cron.schedule('spatium-liquidity-qualification','30 seconds',
     $job$SELECT vie.scan_orderbook_tick()$job$);
 END IF;
END
$schedule$;

INSERT INTO vie.schema_migrations(version) VALUES ('027_liquidity_qualification_activation_boundary');
