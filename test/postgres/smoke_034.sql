-- Migration 034: periodic liquidity rechecks are bounded and only notify on material changes.
\set ON_ERROR_STOP on
DO $test$
DECLARE v_assess TEXT; v_tick TEXT;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='vie' AND table_name='liquidity_assessments' AND column_name='revision')
 OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='vie' AND table_name='liquidity_assessments' AND column_name='refresh_count') THEN
   RAISE EXCEPTION 'liquidity revision/refresh counters are missing';
 END IF;
 v_assess:=pg_get_functiondef('vie.liquidity_assess_and_publish(uuid,jsonb,timestamp with time zone,text)'::regprocedure);
 IF position('v_notify' IN v_assess)=0 OR position('revision=EXCLUDED.revision' IN v_assess)=0 THEN
   RAISE EXCEPTION 'assessment refresh must persist revisions and suppress unchanged notifications';
 END IF;
 v_tick:=pg_get_functiondef('vie.scan_orderbook_tick(timestamp with time zone)'::regprocedure);
 IF position('refresh_count<4' IN v_tick)=0 OR position('COALESCE(a.last_retry_at,a.assessed_at)' IN v_tick)=0 OR position('interval ''5 minutes''' IN v_tick)=0
    OR position('interval ''30 minutes''' IN v_tick)=0 THEN
   RAISE EXCEPTION 'refreshes must be limited to four attempts, five-minute spacing and 30-minute event age';
 END IF;
END $test$;
