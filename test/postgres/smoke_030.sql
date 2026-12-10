-- Migration 030: retry budget remains bounded and freshness gate is unchanged.
\set ON_ERROR_STOP on
DO $$
DECLARE v_tick TEXT;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='vie.liquidity_assessments'::regclass
   AND conname='liquidity_assessments_retry_count_check'
   AND pg_get_constraintdef(oid) LIKE '%retry_count <= 4%') THEN
   RAISE EXCEPTION 'retry budget must be capped at four';
 END IF;
 v_tick:=pg_get_functiondef('vie.scan_orderbook_tick(timestamp with time zone)'::regprocedure);
 IF position('retry_count<4' IN v_tick)=0 THEN RAISE EXCEPTION 'scanner must allow retries up to four attempts'; END IF;
 IF position('interval ''30 seconds''' IN v_tick)=0 THEN RAISE EXCEPTION 'retry pacing must remain at least 30 seconds'; END IF;
END $$;
