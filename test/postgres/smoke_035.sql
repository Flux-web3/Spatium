-- Migration 035: alert payload never emits negative book age.
\set ON_ERROR_STOP on
DO $test$
DECLARE v_def TEXT;
BEGIN
 v_def:=pg_get_functiondef('vie.liquidity_assess_and_publish(uuid,jsonb,timestamp with time zone,text)'::regprocedure);
 IF position('''bookAgeMs'',GREATEST(book_age,0)' IN v_def)=0 THEN
   RAISE EXCEPTION 'alert payload book age must be clamped to zero';
 END IF;
END $test$;
