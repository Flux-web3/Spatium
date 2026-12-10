-- Migration 026 rollback. Order-book owner-risk events and pending entitlement records remain
-- append-only audit evidence; this rollback disables their use and removes the qualification runtime.
DO $schedule$
DECLARE j BIGINT;
BEGIN
 IF to_regclass('cron.job') IS NOT NULL THEN
   FOR j IN SELECT jobid FROM cron.job WHERE jobname='spatium-liquidity-qualification' LOOP
     PERFORM cron.unschedule(j);
   END LOOP;
 END IF;
END
$schedule$;

-- Restore the pre-026 Bybit request budget when rolling back this feature.
UPDATE vie.scan_venues SET max_requests_per_tick=30,updated_at=now(),updated_by='migration_026_down'
 WHERE venue='bybit' AND max_requests_per_tick=10;

DROP FUNCTION IF EXISTS vie.scan_orderbook_tick(TIMESTAMPTZ);
DROP FUNCTION IF EXISTS vie.scan_orderbook_url(TEXT,TEXT,TEXT);
DROP FUNCTION IF EXISTS vie.liquidity_assess_and_publish(UUID,JSONB,TIMESTAMPTZ,TEXT);
DROP FUNCTION IF EXISTS vie.liquidity_walk_book(JSONB,TEXT,NUMERIC,NUMERIC,NUMERIC);
DROP FUNCTION IF EXISTS vie.scan_orderbook_entitlement(TEXT,TEXT,TEXT,TIMESTAMPTZ);
DROP TABLE IF EXISTS vie.liquidity_orderbook_requests;
DROP TABLE IF EXISTS vie.liquidity_assessments;
DROP TABLE IF EXISTS vie.scan_liquidity_policies;
ALTER TABLE vie.volume_surge_events DROP COLUMN IF EXISTS anomaly_flags;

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
$function$
;

CREATE OR REPLACE FUNCTION vie.owner_risk_acceptance_active(p_entitlement_id uuid,p_at timestamp with time zone DEFAULT now())
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','pg_temp' AS $function$
SELECT EXISTS (
 SELECT 1 FROM vie.provider_entitlements e
 JOIN LATERAL (
   SELECT a.action,a.territory_code FROM vie.owner_risk_acceptance_events a
   WHERE a.entitlement_id=e.entitlement_id AND a.recorded_at<=p_at
   ORDER BY a.risk_event_id DESC LIMIT 1
 ) latest ON true
 WHERE e.entitlement_id=p_entitlement_id AND latest.action='accepted' AND latest.territory_code=e.territory_code
   AND e.territory_code=vie.current_territory()
   AND e.rights_status IN ('pending_terms_review','pending_written_clarification')
   AND e.provider IN ('binance','bybit') AND e.venue=e.provider
   AND e.product_type IN ('spot','linear_perpetual') AND e.access_channel='public_rest'
   AND (
     (e.dataset='klines' AND e.purpose IN ('private_forward_research','third_party_display'))
     OR (e.dataset='ticker_24h' AND e.purpose='internal_derivation')
   )
   AND (e.effective_at IS NULL OR e.effective_at<=p_at)
   AND (e.expires_at IS NULL OR e.expires_at>p_at)
);
$function$;

DELETE FROM vie.schema_migrations WHERE version='026_liquidity_qualification_engine';
