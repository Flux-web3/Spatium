-- Migration 030: extend bounded transient order-book recovery to four total attempts.
-- This does not change the 5-second freshness gate or permit stale books to qualify.
ALTER TABLE vie.liquidity_assessments DROP CONSTRAINT liquidity_assessments_retry_count_check;
ALTER TABLE vie.liquidity_assessments ADD CONSTRAINT liquidity_assessments_retry_count_check CHECK (retry_count BETWEEN 0 AND 4);
COMMENT ON COLUMN vie.liquidity_assessments.retry_count IS
 'Number of dispatched order-book snapshots after initial assessment; capped at four retries after the initial request (five total snapshots).';
CREATE OR REPLACE FUNCTION vie.scan_orderbook_tick(p_now timestamp with time zone DEFAULT now())
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
            a.assessment_status='unverified' AND a.retry_count<4
            AND COALESCE(a.last_retry_at,a.assessed_at)<=p_now-interval '30 seconds'
          ))
      AND NOT EXISTS(SELECT 1 FROM vie.liquidity_orderbook_requests r WHERE r.event_id=e.event_id)
      AND (e.detected_at>=p_now-interval '10 minutes' OR (
            a.assessment_status='unverified' AND a.retry_count<4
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
$function$;

REVOKE ALL ON FUNCTION vie.scan_orderbook_tick(TIMESTAMPTZ) FROM PUBLIC;
INSERT INTO vie.schema_migrations(version) VALUES ('030_orderbook_retry_budget');
