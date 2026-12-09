-- Migration 024: extend multi-timeframe baseline horizons and formalize three severity tiers.
-- 30m/1h compare same UTC slot over 7-14 prior days; 4h over 14-30 prior days;
-- daily turnover compares the latest completed daily candle against 30-180 prior daily candles.
-- Critical severity is strictly >15x; exactly 15x remains high.

ALTER TABLE vie.scan_settings DROP CONSTRAINT IF EXISTS scan_settings_bar_retention_days_ck;
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_bar_retention_days_ck CHECK (bar_retention_days BETWEEN 4 AND 36);
UPDATE vie.scan_settings
   SET baseline_days=30, bar_retention_days=34,
       updated_at=now(), updated_by='migration_024';

ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_profile_valid;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_named_profile_bounds;

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_profile_valid CHECK (
    (baseline_mode='rolling_5m' AND source_timeframe='5m' AND window_minutes=5
      AND baseline_lookback_minutes BETWEEN 120 AND 720 AND baseline_lookback_minutes % 5 = 0
      AND baseline_lookback_days IS NULL
      AND min_baseline_samples BETWEEN 12 AND baseline_lookback_minutes/5)
    OR
    (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes BETWEEN 5 AND 1440
      AND window_minutes % 5 = 0 AND baseline_lookback_minutes IS NULL
      AND baseline_lookback_days BETWEEN 1 AND 30
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
    OR
    (baseline_mode='rolling_daily' AND source_timeframe='1d' AND window_minutes=1440
      AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 30 AND 180
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
  );
-- Preserve each profile's rule ID and per-market cursor while moving its default baseline.
UPDATE vie.scan_surge_rules SET baseline_lookback_days=14,min_baseline_samples=14,
       label='30m vs same UTC slot over 7–14d',updated_at=now(),updated_by='migration_024'
 WHERE rule_id='surge_30m_3d';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=14,min_baseline_samples=14,
       label='1h vs same UTC hour over 7–14d',updated_at=now(),updated_by='migration_024'
 WHERE rule_id='surge_1h_1_3d';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=30,min_baseline_samples=30,
       label='4h vs same UTC 4h slot over 14–30d',updated_at=now(),updated_by='migration_024'
 WHERE rule_id='surge_4h_2w';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=180,min_baseline_samples=135,
       label='1d vs previous 1–6 months',updated_at=now(),updated_by='migration_024'
 WHERE rule_id='surge_1d_4w';

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_named_profile_bounds CHECK (
    (rule_id <> 'surge_30m_3d' OR baseline_lookback_days BETWEEN 7 AND 14)
    AND (rule_id <> 'surge_1h_1_3d' OR baseline_lookback_days BETWEEN 7 AND 14)
    AND (rule_id <> 'surge_4h_2w' OR baseline_lookback_days BETWEEN 14 AND 30)
    AND (rule_id <> 'surge_1d_4w' OR baseline_lookback_days BETWEEN 30 AND 180)
  );

-- The surge band includes exactly 5x; high starts strictly above 5x and ends at 15x; critical is >15x.
UPDATE vie.scan_surge_rules SET alert_multiple=LEAST(alert_multiple,5),high_multiple=5,
       updated_at=now(),updated_by='migration_024'
 WHERE alert_multiple>5 OR high_multiple<>5;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_fixed_severity_thresholds_ck;
ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_fixed_severity_thresholds_ck
  CHECK (alert_multiple BETWEEN 1.5 AND 5 AND high_multiple=5);

ALTER TABLE vie.volume_surge_events DROP CONSTRAINT IF EXISTS volume_surge_events_severity_check;
ALTER TABLE vie.volume_surge_events
  ADD CONSTRAINT volume_surge_events_severity_check CHECK (severity IN ('alert','high','critical'));
ALTER TABLE vie_app.market_alerts DROP CONSTRAINT IF EXISTS market_alerts_severity_check;
ALTER TABLE vie_app.market_alerts
  ADD CONSTRAINT market_alerts_severity_check CHECK (severity IN ('alert','high','critical','info'));

-- Exact scanner severity bands; 15.0000x is high, any value above 15x is critical.
CREATE OR REPLACE FUNCTION vie.scan_detect(p_market_id INTEGER, p_now TIMESTAMPTZ DEFAULT now()) RETURNS UUID
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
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

    IF v_samples<r.min_baseline_samples OR v_baseline IS NULL OR v_baseline<=0 THEN
      UPDATE vie.scan_surge_rule_state SET last_eval_status='insufficient_baseline',updated_at=now()
       WHERE market_id=p_market_id AND rule_id=r.rule_id;
      CONTINUE;
    END IF;
    IF COALESCE(m.quote_volume_24h,0)<s.min_quote_volume_24h THEN
      v_status:='below_liquidity_floor';
    ELSIF v_baseline<r.min_baseline_turnover THEN
      v_status:='baseline_below_floor';
    ELSE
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
           rule_id,window_minutes,baseline_mode,baseline_lookback_minutes,baseline_lookback_days,baseline_samples)
        VALUES
          (p_market_id,m.venue,m.product_type,m.symbol,v_window_start,v_window_end,v_turnover,round(v_baseline,2),v_multiple,v_severity,
           v_open,v_close,round((v_close-v_open)/v_open*100,2),m.quote_volume_24h,COALESCE(r.baseline_lookback_days,0),
           jsonb_build_object('ruleId',r.rule_id,'alertMultiple',r.alert_multiple,'highMultiple',r.high_multiple,
             'cooldownMinutes',r.cooldown_minutes,'baselineMode',r.baseline_mode,
             'baselineLookbackMinutes',r.baseline_lookback_minutes,'baselineLookbackDays',r.baseline_lookback_days,
             'minBaselineSamples',r.min_baseline_samples,'minBaselineTurnover',r.min_baseline_turnover),
           greatest(p_now,v_window_end),r.rule_id,r.window_minutes,r.baseline_mode,
           r.baseline_lookback_minutes,r.baseline_lookback_days,v_samples)
        ON CONFLICT (market_id,rule_id,window_end) DO NOTHING
        RETURNING event_id INTO v_event;
        v_status:='surge_'||v_severity;
        IF v_event IS NOT NULL THEN
          v_last_event:=v_event;
          v_audience:=vie.market_alert_audience(m.venue,m.product_type,p_now);
          IF v_audience IS NULL THEN
            v_status:=v_status||'_not_delivered_no_display_rights';
          ELSE
            INSERT INTO vie_app.market_alerts (kind,source_ref,venue,product_type,symbol,audience,severity,payload)
            VALUES ('volume_surge','surge:'||v_event,m.venue,m.product_type,m.symbol,v_audience,v_severity,
              jsonb_build_object('eventId',v_event,'ruleId',r.rule_id,'ruleLabel',r.label,'sourceTimeframe',r.source_timeframe,
                'windowStart',v_window_start,'windowEnd',v_window_end,'windowMinutes',r.window_minutes,
                'baselineMode',r.baseline_mode,'baselineLookbackMinutes',r.baseline_lookback_minutes,
                'baselineLookbackDays',r.baseline_lookback_days,'baselineSamples',v_samples,
                'turnover',v_turnover,'baseline',round(v_baseline,2),'multiple',v_multiple,
                'priceOpen',v_open,'priceClose',v_close,'priceChangePct',round((v_close-v_open)/v_open*100,2),
                'baselineDays',r.baseline_lookback_days,'detectedAt',greatest(p_now,v_window_end)))
            ON CONFLICT (source_ref) DO NOTHING;
          END IF;
        END IF;
      END IF;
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
$$;

-- Owner profile updates cannot redefine the 5x high boundary.
CREATE OR REPLACE FUNCTION vie_app.scan_update_surge_rule(p_rule_id TEXT,p_changes JSONB,p_actor TEXT) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $surge_rule$
DECLARE
  k TEXT;
  r vie.scan_surge_rules;
  v_lookback_minutes INTEGER;
  v_lookback_days INTEGER;
  v_min_samples INTEGER;
BEGIN
  IF p_actor IS NULL OR char_length(p_actor) NOT BETWEEN 1 AND 128 THEN RAISE EXCEPTION 'actor required' USING ERRCODE='22023'; END IF;
  IF jsonb_typeof(p_changes) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'changes must be an object' USING ERRCODE='22023'; END IF;
  FOR k IN SELECT jsonb_object_keys(p_changes) LOOP
    IF k NOT IN ('enabled','lookback_minutes','lookback_days','alert_multiple','high_multiple','cooldown_minutes','min_baseline_turnover') THEN
      RAISE EXCEPTION 'surge rule field % cannot be changed',k USING ERRCODE='22023';
    END IF;
  END LOOP;
  IF p_changes ? 'high_multiple' AND (p_changes->>'high_multiple')::numeric IS DISTINCT FROM 5 THEN
    RAISE EXCEPTION 'high_multiple is fixed at 5x; SURGE is the configured trigger through 5x, HIGH is >5x through 15x, and CRITICAL is >15x'
      USING ERRCODE='22023';
  END IF;
  SELECT * INTO r FROM vie.scan_surge_rules WHERE rule_id=p_rule_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown surge rule %',p_rule_id USING ERRCODE='22023'; END IF;
  v_lookback_minutes:=COALESCE((p_changes->>'lookback_minutes')::integer,r.baseline_lookback_minutes);
  v_lookback_days:=COALESCE((p_changes->>'lookback_days')::integer,r.baseline_lookback_days);
  v_min_samples:=CASE
    WHEN r.baseline_mode='rolling_5m' AND p_changes ? 'lookback_minutes' THEN ceil(v_lookback_minutes/5.0*0.8)::integer
    WHEN r.baseline_mode='same_slot_daily' AND p_changes ? 'lookback_days' THEN v_lookback_days
    WHEN r.baseline_mode='rolling_daily' AND p_changes ? 'lookback_days' THEN greatest(7,ceil(v_lookback_days*0.75)::integer)
    ELSE r.min_baseline_samples
  END;
  UPDATE vie.scan_surge_rules SET
    enabled=COALESCE((p_changes->>'enabled')::boolean,enabled),
    baseline_lookback_minutes=v_lookback_minutes,baseline_lookback_days=v_lookback_days,min_baseline_samples=v_min_samples,
    alert_multiple=COALESCE((p_changes->>'alert_multiple')::numeric,alert_multiple),
    high_multiple=COALESCE((p_changes->>'high_multiple')::numeric,high_multiple),
    cooldown_minutes=COALESCE((p_changes->>'cooldown_minutes')::integer,cooldown_minutes),
    min_baseline_turnover=COALESCE((p_changes->>'min_baseline_turnover')::numeric,min_baseline_turnover),
    updated_at=now(),updated_by=p_actor
   WHERE rule_id=p_rule_id RETURNING * INTO r;
  PERFORM vie.scan_log_event(NULL,NULL,'info','surge_rule_changed',jsonb_build_object('actor',p_actor,'ruleId',p_rule_id,'changes',p_changes));
  RETURN to_jsonb(r);
END;
$surge_rule$;

-- Custom profiles stay >=30 minutes and may compare up to 30 historical days.
CREATE OR REPLACE FUNCTION vie_app.scan_create_surge_rule(
  p_rule_id TEXT,p_label TEXT,p_window_minutes INTEGER,p_baseline_days INTEGER,
  p_alert_multiple NUMERIC,p_high_multiple NUMERIC,p_cooldown_minutes INTEGER,
  p_min_baseline_turnover NUMERIC,p_actor TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $create_surge$
DECLARE r vie.scan_surge_rules;
BEGIN
  IF p_actor IS NULL OR char_length(p_actor) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'actor required' USING ERRCODE='22023';
  END IF;
  IF p_rule_id IS NULL OR char_length(p_rule_id) NOT BETWEEN 3 AND 40 OR p_rule_id ~ '[^a-z0-9_]'
     OR p_label IS NULL OR char_length(btrim(p_label)) NOT BETWEEN 3 AND 80
     OR p_window_minutes IS NULL OR p_window_minutes NOT BETWEEN 30 AND 1435 OR p_window_minutes % 5 <> 0
     OR p_baseline_days IS NULL OR p_baseline_days NOT BETWEEN 7 AND 30
     OR p_alert_multiple IS NULL OR p_alert_multiple NOT BETWEEN 1.5 AND 5
     OR p_high_multiple IS DISTINCT FROM 5
     OR p_cooldown_minutes IS NULL OR p_cooldown_minutes NOT BETWEEN 5 AND 10080
     OR p_min_baseline_turnover IS NULL OR p_min_baseline_turnover <= 0 THEN
    RAISE EXCEPTION 'invalid custom surge profile: use a 30m+ window and 7–30 day baseline' USING ERRCODE='23514';
  END IF;
  INSERT INTO vie.scan_surge_rules
    (rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
     baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
     min_baseline_turnover,max_data_age_minutes,updated_at,updated_by)
  VALUES
    (p_rule_id,btrim(p_label),true,'5m',p_window_minutes,'same_slot_daily',NULL,p_baseline_days,
     p_baseline_days,p_alert_multiple,p_high_multiple,p_cooldown_minutes,p_min_baseline_turnover,15,now(),p_actor)
  RETURNING * INTO r;
  PERFORM vie.scan_log_event(NULL,NULL,'info','surge_rule_created',
    jsonb_build_object('actor',p_actor,'ruleId',p_rule_id,'windowMinutes',p_window_minutes,
                       'baselineDays',p_baseline_days,'label',p_label));
  RETURN to_jsonb(r);
END;
$create_surge$;

COMMENT ON CONSTRAINT scan_surge_rules_profile_valid ON vie.scan_surge_rules IS
  '30m/1h and 4h use same-slot 5m-derived daily samples up to 30 days; daily profiles use 30-180 completed daily candles.';
COMMENT ON CONSTRAINT scan_surge_rules_fixed_severity_thresholds_ck ON vie.scan_surge_rules IS
  'Surge begins at the configured lower threshold (default 3x) through 5x; high is strictly above 5x through 15x; critical is strictly above 15x.';
COMMENT ON CONSTRAINT scan_settings_bar_retention_days_ck ON vie.scan_settings IS
  '5m source-bar retention supports a full 30-day 4h baseline plus operational buffer.';

INSERT INTO vie.schema_migrations(version) VALUES ('024_extended_volume_baselines_and_severity');
