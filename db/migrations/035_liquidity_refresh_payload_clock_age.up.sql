-- Migration 035: keep alert payload book age consistent with the non-negative persisted assessment.
CREATE OR REPLACE FUNCTION vie.liquidity_assess_and_publish(p_event_id uuid, p_payload jsonb, p_received_at timestamp with time zone, p_unverified_reason text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
 e vie.volume_surge_events; m vie.scan_markets; policy vie.scan_liquidity_policies;
 bids JSONB; asks JSONB; book_ms BIGINT; book_age INTEGER; update_id TEXT; seq TEXT;
 bid NUMERIC; ask NUMERIC; mid NUMERIC; spread NUMERIC; bid_depth NUMERIC; ask_depth NUMERIC;
 turnover_30m NUMERIC; latest_close TIMESTAMPTZ; flags JSONB:='[]'::jsonb; baseline_flags JSONB;
 tier TEXT; status TEXT:='assessed'; tradeability TEXT; slippage JSONB:='{}'::jsonb;
 sizes JSONB; size NUMERIC; aud TEXT; v_assessment_id UUID; bid_limit NUMERIC; ask_limit NUMERIC;
 v_existing vie.liquidity_assessments%ROWTYPE; v_notify BOOLEAN:=true;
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
   -- Exchange and database clocks are not perfectly synchronized. Clamp only
   -- small future skew (<=250ms); larger skew remains explicitly unverified.
   IF book_age < -250 THEN
     status:='unverified'; tradeability:='unverified'; tier:=NULL; flags:=jsonb_build_array('FUTURE_BOOK_TIMESTAMP');
   ELSIF jsonb_typeof(bids) IS DISTINCT FROM 'array' OR COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(bids)='array' THEN bids ELSE '[]'::jsonb END),0)=0
      OR jsonb_typeof(asks) IS DISTINCT FROM 'array' OR COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(asks)='array' THEN asks ELSE '[]'::jsonb END),0)=0 THEN
     status:='unverified'; tradeability:='unverified'; tier:=NULL; flags:=jsonb_build_array('INVALID_OR_INCOMPLETE_BOOK');
   ELSIF GREATEST(book_age,0)>policy.max_book_age_ms THEN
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
 SELECT * INTO v_existing FROM vie.liquidity_assessments WHERE event_id=e.event_id;
 IF FOUND AND v_existing.assessment_status='assessed' AND status='assessed' THEN
   v_notify := v_existing.liquidity_tier IS DISTINCT FROM tier
     OR v_existing.tradeability_status IS DISTINCT FROM tradeability
     OR v_existing.flags IS DISTINCT FROM flags
     OR v_existing.baseline_quality_flags IS DISTINCT FROM baseline_flags;
 END IF;
 INSERT INTO vie.liquidity_assessments(
  event_id,market_id,venue,product_type,symbol,assessed_at,book_timestamp_ms,book_age_ms,
  source_update_id,source_sequence,turnover_24h_usdt,turnover_30m_usdt,best_bid,best_ask,mid_price,
  spread_pct,bid_depth_1pct_usdt,ask_depth_1pct_usdt,liquidity_tier,tradeability_status,
  assessment_status,flags,baseline_quality_flags,slippage_metrics,policy_version,revision,refresh_count
 )
 VALUES (
  e.event_id,e.market_id,e.venue,e.product_type,e.symbol,p_received_at,book_ms,GREATEST(book_age,0),
  update_id,seq,e.quote_volume_24h,turnover_30m,bid,ask,mid,spread,bid_depth,ask_depth,tier,tradeability,
  status,flags,baseline_flags,slippage,COALESCE(policy.policy_version,'spatium-liquidity-v1-provisional'),
  COALESCE(v_existing.revision,0)+1,COALESCE(v_existing.refresh_count,0)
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
  policy_version=EXCLUDED.policy_version,
  revision=EXCLUDED.revision,
  refresh_count=GREATEST(vie.liquidity_assessments.refresh_count,EXCLUDED.refresh_count)
 WHERE EXCLUDED.assessment_status='assessed'
   AND (
     vie.liquidity_assessments.assessment_status='unverified'
     OR (vie.liquidity_assessments.assessment_status='assessed'
         AND EXCLUDED.assessed_at>vie.liquidity_assessments.assessed_at)
   )
 RETURNING assessment_id INTO v_assessment_id;
 IF v_assessment_id IS NULL THEN RETURN NULL; END IF;
 IF NOT v_notify THEN RETURN v_assessment_id; END IF;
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
       'bidDepth1PctUsdt',bid_depth,'askDepth1PctUsdt',ask_depth,'bookAgeMs',GREATEST(book_age,0),
       'flags',flags,'baselineQualityFlags',baseline_flags,'slippage',slippage,
       'revision',COALESCE((SELECT revision FROM vie.liquidity_assessments WHERE event_id=e.event_id),1),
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
$function$;

REVOKE ALL ON FUNCTION vie.liquidity_assess_and_publish(UUID,JSONB,TIMESTAMPTZ,TEXT) FROM PUBLIC;
INSERT INTO vie.schema_migrations(version) VALUES ('035_liquidity_refresh_payload_clock_age');
