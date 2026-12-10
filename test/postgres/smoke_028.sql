-- Migration 028: response-arrival timestamps, retry state and alert refresh.
\set ON_ERROR_STOP on

DO $$
DECLARE
  v_tick TEXT;
  v_assess TEXT;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='vie' AND table_name='liquidity_assessments' AND column_name='retry_count'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='vie' AND table_name='liquidity_assessments' AND column_name='last_retry_at'
  ) THEN
    RAISE EXCEPTION 'liquidity retry columns were not installed';
  END IF;

  v_tick:=pg_get_functiondef('vie.scan_orderbook_tick(timestamp with time zone)'::regprocedure);
  IF position('v_response_created' IN v_tick)=0 OR position('created FROM net._http_response' IN v_tick)=0
     OR position('COALESCE(v_response_created,p_now)' IN v_tick)=0 THEN
    RAISE EXCEPTION 'order-book freshness must use pg_net response-arrival time';
  END IF;
  IF position('retry_count<2' IN v_tick)=0 OR position('last_retry_at' IN v_tick)=0 THEN
    RAISE EXCEPTION 'up to two transient unverified retries must be supported';
  END IF;

  v_assess:=pg_get_functiondef('vie.liquidity_assess_and_publish(uuid,jsonb,timestamp with time zone,text)'::regprocedure);
  IF position('assessment_status=''unverified''' IN v_assess)=0
     OR position('EXCLUDED.assessment_status=''assessed''' IN v_assess)=0 THEN
    RAISE EXCEPTION 'only a fresh valid book may replace a prior unverified assessment';
  END IF;
  IF position('fanned_out_at=NULL' IN v_assess)=0
     OR position('revision' IN v_assess)=0 THEN
    RAISE EXCEPTION 'successful reassessment must refresh the alert and carry a revision';
  END IF;

  IF EXISTS (SELECT 1 FROM vie.liquidity_assessments WHERE retry_count<0 OR retry_count>2) THEN
    RAISE EXCEPTION 'retry count must remain in the supported range';
  END IF;
END
$$;
