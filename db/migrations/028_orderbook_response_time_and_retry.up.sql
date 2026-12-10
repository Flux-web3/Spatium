-- Migration 028: response-time accuracy and recovery from transient unverified books.
ALTER TABLE vie.liquidity_assessments
  ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count BETWEEN 0 AND 2),
  ADD COLUMN IF NOT EXISTS last_retry_at TIMESTAMPTZ;

COMMENT ON COLUMN vie.liquidity_assessments.retry_count IS
 'Number of re-dispatched order-book snapshots after the initial assessment; capped at two retries.';
COMMENT ON COLUMN vie.liquidity_assessments.last_retry_at IS
 'Time the most recent retry snapshot was dispatched. A transient unverified assessment can retry after 30 seconds.';

CREATE OR REPLACE FUNCTION vie.liquidity_assess_and_publish(
 p_event_id UUID,p_payload JSONB,p_received_at TIMESTAMPTZ,p_unverified_reason TEXT DEFAULT NULL
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 e vie.volume_surge_events; m vie.scan_markets; policy vie.scan_liquidity_policies;
 bids JSONB; asks JSONB; book_ms BIGINT; book_age INTEGER; update_id TEXT; seq TEXT;
 bid NUMERIC; ask NUMERIC; mid NUMERIC; spread NUMERIC; bid_depth NUMERIC; ask_depth NUMERIC;
 turnover_30m NUMERIC; latest_close TIMESTAMPTZ; flags JSONB:='[]'::jsonb; baseline_flags JSONB;
 tier TEXT; status TEXT:='assessed'; tradeability TEXT; slippage JSONB:='{}'::jsonb;
 sizes JSONB; size NUMERIC; aud TEXT; v_assessment_id UUID; bid_limit NUMERIC; ask_limit NUMERIC;
BEGIN
 SELECT * INTO e FROM vie.volume_surge_events WHERE event_id=p_event_id;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO m FROM vie.scan_markets WHERE market_id=e.market_id;
 SELECT * INTO policy FROM vie.scan_liquidity_policies WHERE product_type=e.product_type AND enabled;
 baseline_flags:=COALESCE(e.anomaly_flags,'[]'::jsonb);
 IF policy IS NULL THEN p_unverified_reason:=COALESCE(p_unverified_reason,'LIQUIDITY_POLICY_DISABLED'); END IF;
 IF p_unverified_reason IS NOT NULL OR p_payload IS NULL THEN
   status:='unverified'; tradeability:='unverified'; tier:=NULL;
   flags:=jsonb_build_array(COALESCE(p_unverified_reason,'ORDERBOOK_UNAVAILABLE'));
 ELSE
   IF e.venue='bybit' THEN
     bids:=p_payload#>'{result,b}'; asks:=p_payload#>'{result,a}';
     book_ms:=COALESCE(NULLIF(p_payload#>>'{result,ts}','')::bigint,(extract(epoch FROM p_received_at)*1000)::bigint);
     update_id:=p_payload#>>'{result,u}'; seq:=p_payload#>>'{result,seq}';
   ELSE
     bids:=p_payload->'bids'; asks:=p_payload->'asks';
     book_ms:=(extract(epoch FROM p_received_at)*1000)::bigint;
     update_id:=p_payload->>'lastUpdateId'; seq:=NULL;
   END IF;
   book_age:=((extract(epoch FROM p_received_at)*1000)::bigint-book_ms)::integer;
   IF book_age<0 THEN
     status:='unverified'; tradeability:='unverified'; tier:=NULL; flags:=jsonb_build_array('FUTURE_BOOK_TIMESTAMP');
   ELSIF jsonb_typeof(bids) IS DISTINCT FROM 'array' OR COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(bids)='array' THEN bids ELSE '[]'::jsonb END),0)=0
      OR jsonb_typeof(asks) IS DISTINCT FROM 'array' OR COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(asks)='array' THEN asks ELSE '[]'::jsonb END),0)=0 THEN
     status:='unverified'; tradeability:='unverified'; tier:=NULL; flags:=jsonb_build_array('INVALID_OR_INCOMPLETE_BOOK');
   ELSIF book_age>policy.max_book_age_ms THEN
     status:='unverified'; tradeability:='unverified'; tier:=NULL; flags:=jsonb_build_array('STALE_BOOK');
   ELSE
     bid:=(bids->0->>0)::numeric; ask:=(asks->0->>0)::numeric;
     IF bid<=0 OR ask<=bid THEN
       status:='unverified'; tradeability:='unverified'; tier:=NULL; flags:=jsonb_build_array('CROSSED_OR_LOCKED_BOOK');
     ELSE
       mid:=(bid+ask)/2;
       spread:=(ask-bid)/mid*100;
       bid_limit:=mid*(1-policy.depth_band_pct/100);
       ask_limit:=mid*(1+policy.depth_band_pct/100);
       SELECT COALESCE(sum((x->>0)::numeric*(x->>1)::numeric),0) INTO bid_depth
         FROM jsonb_array_elements(bids) x WHERE (x->>0)::numeric>=bid_limit;
       SELECT COALESCE(sum((x->>0)::numeric*(x->>1)::numeric),0) INTO ask_depth
         FROM jsonb_array_elements(asks) x WHERE (x->>0)::numeric<=ask_limit;
       SELECT max(open_time)+interval '5 minutes' INTO latest_close FROM vie.scan_bars
        WHERE market_id=e.market_id AND open_time+interval '5 minutes'<=p_received_at;
       SELECT COALESCE(sum(quote_volume),0) INTO turnover_30m FROM vie.scan_bars
        WHERE market_id=e.market_id AND latest_close IS NOT NULL
          AND open_time>=latest_close-interval '30 minutes' AND open_time+interval '5 minutes'<=latest_close;
       IF COALESCE(e.quote_volume_24h,0)<policy.min_turnover_24h_usdt THEN flags:=flags||jsonb_build_array('LOW_24H_TURNOVER'); END IF;
       IF e.window_minutes=30 AND COALESCE(turnover_30m,0)<policy.min_turnover_30m_usdt THEN flags:=flags||jsonb_build_array('LOW_30M_TURNOVER'); END IF;
       IF bid_depth<policy.min_depth_per_side_1pct_usdt THEN flags:=flags||jsonb_build_array('THIN_BID_DEPTH'); END IF;
       IF ask_depth<policy.min_depth_per_side_1pct_usdt THEN flags:=flags||jsonb_build_array('THIN_ASK_DEPTH'); END IF;
       IF spread>policy.max_spread_pct THEN flags:=flags||jsonb_build_array('WIDE_SPREAD'); END IF;
       -- Do not mistake a truncated depth response for the full +/-1% price band.
       IF (SELECT min((x->>0)::numeric) FROM jsonb_array_elements(bids) x)>bid_limit THEN
         flags:=flags||jsonb_build_array('INCOMPLETE_BID_DEPTH_BAND');
       END IF;
       IF (SELECT max((x->>0)::numeric) FROM jsonb_array_elements(asks) x)<ask_limit THEN
         flags:=flags||jsonb_build_array('INCOMPLETE_ASK_DEPTH_BAND');
       END IF;
       IF flags @> '["INCOMPLETE_BID_DEPTH_BAND"]'::jsonb OR flags @> '["INCOMPLETE_ASK_DEPTH_BAND"]'::jsonb THEN
         status:='unverified'; tradeability:='unverified'; tier:=NULL;
       ELSIF jsonb_array_length(flags)=0 THEN
         IF e.quote_volume_24h>=policy.preferred_turnover_24h_usdt
           AND (e.window_minutes<>30 OR turnover_30m>=policy.preferred_turnover_30m_usdt)
           AND bid_depth>=policy.preferred_depth_per_side_1pct_usdt
           AND ask_depth>=policy.preferred_depth_per_side_1pct_usdt
           AND spread<=policy.preferred_spread_pct THEN tier:='A';
         ELSE tier:='B'; END IF;
       ELSE tier:='C'; END IF;
       IF status<>'unverified' THEN
         tradeability:=CASE WHEN tier='C' OR jsonb_array_length(baseline_flags)>0 THEN 'restricted' ELSE 'qualified' END;
       END IF;
       sizes:=policy.reference_trade_sizes_usdt;
       FOR size IN SELECT value::text::numeric FROM jsonb_array_elements(sizes) LOOP
         slippage:=jsonb_set(slippage,ARRAY['buy_'||size::text],vie.liquidity_walk_book(asks,'buy',size,mid,policy.depth_band_pct),true);
         slippage:=jsonb_set(slippage,ARRAY['sell_'||size::text],vie.liquidity_walk_book(bids,'sell',size,mid,policy.depth_band_pct),true);
       END LOOP;
     END IF;
   END IF;
 END IF;
 INSERT INTO vie.liquidity_assessments(
  event_id,market_id,venue,product_type,symbol,assessed_at,book_timestamp_ms,book_age_ms,
  source_update_id,source_sequence,turnover_24h_usdt,turnover_30m_usdt,best_bid,best_ask,mid_price,
  spread_pct,bid_depth_1pct_usdt,ask_depth_1pct_usdt,liquidity_tier,tradeability_status,
  assessment_status,flags,baseline_quality_flags,slippage_metrics,policy_version
 )
 VALUES (
  e.event_id,e.market_id,e.venue,e.product_type,e.symbol,p_received_at,book_ms,book_age,
  update_id,seq,e.quote_volume_24h,turnover_30m,bid,ask,mid,spread,bid_depth,ask_depth,tier,tradeability,
  status,flags,baseline_flags,slippage,COALESCE(policy.policy_version,'spatium-liquidity-v1-provisional')
 ) ON CONFLICT(event_id) DO UPDATE SET
  assessed_at=EXCLUDED.assessed_at,
  book_timestamp_ms=EXCLUDED.book_timestamp_ms,
  book_age_ms=EXCLUDED.book_age_ms,
  source_update_id=EXCLUDED.source_update_id,
  source_sequence=EXCLUDED.source_sequence,
  turnover_24h_usdt=EXCLUDED.turnover_24h_usdt,
  turnover_30m_usdt=EXCLUDED.turnover_30m_usdt,
  best_bid=EXCLUDED.best_bid,
  best_ask=EXCLUDED.best_ask,
  mid_price=EXCLUDED.mid_price,
  spread_pct=EXCLUDED.spread_pct,
  bid_depth_1pct_usdt=EXCLUDED.bid_depth_1pct_usdt,
  ask_depth_1pct_usdt=EXCLUDED.ask_depth_1pct_usdt,
  liquidity_tier=EXCLUDED.liquidity_tier,
  tradeability_status=EXCLUDED.tradeability_status,
  assessment_status=EXCLUDED.assessment_status,
  flags=EXCLUDED.flags,
  baseline_quality_flags=EXCLUDED.baseline_quality_flags,
  slippage_metrics=EXCLUDED.slippage_metrics,
  policy_version=EXCLUDED.policy_version
 WHERE vie.liquidity_assessments.assessment_status='unverified'
   AND EXCLUDED.assessment_status='assessed'
 RETURNING assessment_id INTO v_assessment_id;
 IF v_assessment_id IS NULL THEN RETURN NULL; END IF;
 aud:=CASE
  WHEN vie.scan_entitlement(e.venue,e.product_type,'third_party_display',p_received_at) IS NOT NULL
   AND vie.scan_orderbook_entitlement(e.venue,e.product_type,'third_party_display',p_received_at) IS NOT NULL THEN 'public'
  WHEN vie.scan_entitlement(e.venue,e.product_type,'private_forward_research',p_received_at) IS NOT NULL
   AND vie.scan_orderbook_entitlement(e.venue,e.product_type,'private_forward_research',p_received_at) IS NOT NULL THEN 'owner'
  END;
 IF aud IS NOT NULL THEN
   INSERT INTO vie_app.market_alerts(kind,source_ref,venue,product_type,symbol,audience,severity,payload)
   VALUES('volume_surge','surge:'||e.event_id,e.venue,e.product_type,e.symbol,aud,e.severity,
    jsonb_build_object(
     'eventId',e.event_id,'ruleId',e.rule_id,'windowStart',e.window_start,'windowEnd',e.window_end,
     'windowMinutes',e.window_minutes,'baselineMode',e.baseline_mode,'baselineLookbackMinutes',e.baseline_lookback_minutes,
     'baselineLookbackDays',e.baseline_lookback_days,'baselineSamples',e.baseline_samples,
     'turnover',e.window_turnover,'baseline',e.baseline_turnover,'multiple',e.multiple,
     'priceOpen',e.price_open,'priceClose',e.price_close,'priceChangePct',e.price_change_pct,
     'baselineDays',e.baseline_days,'detectedAt',e.detected_at,'anomalyFlags',baseline_flags,
     'liquidity',jsonb_build_object('status',status,'tier',tier,'tradeabilityStatus',tradeability,
       'spreadPct',spread,'midPrice',mid,'turnover24hUsdt',e.quote_volume_24h,'turnover30mUsdt',turnover_30m,
       'bidDepth1PctUsdt',bid_depth,'askDepth1PctUsdt',ask_depth,'bookAgeMs',book_age,
       'flags',flags,'baselineQualityFlags',baseline_flags,'slippage',slippage,
       'revision',COALESCE((SELECT retry_count+1 FROM vie.liquidity_assessments WHERE event_id=e.event_id),1),
       'policyVersion',COALESCE(policy.policy_version,'spatium-liquidity-v1-provisional'))
    )
   ) ON CONFLICT(source_ref) DO UPDATE SET
     audience=EXCLUDED.audience,
     severity=EXCLUDED.severity,
     payload=EXCLUDED.payload,
     fanned_out_at=NULL,
     recipients=NULL,
     created_at=now();
   PERFORM vie_app.request_wake('market',30);
 END IF;
 RETURN v_assessment_id;
END;
$$;
REVOKE ALL ON FUNCTION vie.liquidity_assess_and_publish(UUID,JSONB,TIMESTAMPTZ,TEXT) FROM PUBLIC;

CREATE OR REPLACE FUNCTION vie.scan_orderbook_tick(p_now TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 q RECORD; v RECORD; v_id BIGINT; v_body TEXT; v_status INTEGER; v_headers JSONB; v_found BOOLEAN;
 v_error TEXT; v_timeout BOOLEAN; v_payload JSONB; v_response_created TIMESTAMPTZ; v_received_at TIMESTAMPTZ;
 v_done INTEGER:=0; v_sent INTEGER:=0; v_failed INTEGER:=0;
BEGIN
 IF to_regclass('net._http_response') IS NULL THEN RETURN jsonb_build_object('sent',0,'processed',0,'reason','pg_net_unavailable'); END IF;
 -- Resolve completed L2 requests first.
 FOR q IN SELECT * FROM vie.liquidity_orderbook_requests ORDER BY requested_at LIMIT 50 LOOP
  v_payload:=NULL; v_error:=NULL; v_status:=NULL; v_headers:=NULL; v_timeout:=false; v_response_created:=NULL;
  EXECUTE 'SELECT true,status_code,content,headers,COALESCE(timed_out,false),error_msg,created FROM net._http_response WHERE id=$1'
    INTO v_found,v_status,v_body,v_headers,v_timeout,v_error,v_response_created USING q.request_id;
  IF NOT COALESCE(v_found,false) THEN
    IF q.requested_at<p_now-interval '2 minutes' THEN
      PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,p_now,'ORDERBOOK_RESPONSE_TIMEOUT');
      DELETE FROM vie.liquidity_orderbook_requests WHERE request_id=q.request_id;
      v_failed:=v_failed+1;
    END IF;
    CONTINUE;
  END IF;
  DELETE FROM vie.liquidity_orderbook_requests WHERE request_id=q.request_id;
  v_received_at:=COALESCE(v_response_created,p_now);
  BEGIN
   IF v_timeout OR v_status IS NULL OR v_status<>200 THEN
     PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,v_received_at,'ORDERBOOK_HTTP_'||COALESCE(v_status::text,'NO_STATUS'));
     v_failed:=v_failed+1;
   ELSE
     v_payload:=v_body::jsonb;
     IF q.venue='bybit' AND COALESCE(v_payload->>'retCode','')<>'0' THEN
       PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,v_received_at,'BYBIT_RET_'||COALESCE(v_payload->>'retCode','UNKNOWN'));
       v_failed:=v_failed+1;
     ELSE
       PERFORM vie.liquidity_assess_and_publish(q.event_id,v_payload,v_received_at,NULL);
       v_done:=v_done+1;
     END IF;
   END IF;
  EXCEPTION WHEN OTHERS THEN
   PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,v_received_at,'ORDERBOOK_PROCESSING_ERROR');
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
     LEFT JOIN vie.liquidity_assessments a ON a.event_id=e.event_id
    WHERE (a.assessment_id IS NULL OR (
            a.assessment_status='unverified' AND a.retry_count<2
            AND COALESCE(a.last_retry_at,a.assessed_at)<=p_now-interval '30 seconds'
          ))
      AND NOT EXISTS(SELECT 1 FROM vie.liquidity_orderbook_requests r WHERE r.event_id=e.event_id)
      AND (e.detected_at>=p_now-interval '10 minutes' OR (
            a.assessment_status='unverified' AND a.retry_count<2
            AND COALESCE(a.last_retry_at,a.assessed_at)<=p_now-interval '30 seconds'
          ))
      AND m.active=true
  ) candidates WHERE venue_rank<=1
 LOOP
  IF vie.scan_orderbook_entitlement(v.venue,v.product_type,'private_forward_research',p_now) IS NULL THEN
    PERFORM vie.liquidity_assess_and_publish(v.event_id,NULL,p_now,'ORDERBOOK_ENTITLEMENT_NOT_ACCEPTED');
    v_failed:=v_failed+1;
  ELSE
    UPDATE vie.liquidity_assessments
       SET retry_count=retry_count+1,last_retry_at=p_now
     WHERE event_id=v.event_id AND assessment_status='unverified';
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

INSERT INTO vie.schema_migrations(version) VALUES ('028_orderbook_response_time_and_retry');
