-- Migration 033: Bybit rate-limit adaptation.
\set ON_ERROR_STOP on
DO $test$
DECLARE v_def TEXT;
BEGIN
 IF EXISTS (SELECT 1 FROM vie.scan_venues WHERE venue='bybit' AND max_requests_per_tick>3) THEN
   RAISE EXCEPTION 'Bybit request burst budget must be capped at three per 30s tick';
 END IF;
 v_def:=pg_get_functiondef('vie.scan_venue_failure(text,text,integer,text,text)'::regprocedure);
 IF position('power(2' IN v_def)=0 OR position('interval ''30 minutes''' IN v_def)=0 THEN
   RAISE EXCEPTION 'Bybit rate-limit backoff must be exponential and capped at 30 minutes';
 END IF;
END $test$;
