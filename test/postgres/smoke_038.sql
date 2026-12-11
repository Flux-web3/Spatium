DO $test$
DECLARE v_definition TEXT;
BEGIN
 SELECT pg_get_functiondef('vie.scan_dispatch(timestamptz)'::regprocedure) INTO v_definition;
 IF position('v_daily_limit:=LEAST(v_budget,2);' IN v_definition)=0 THEN
  RAISE EXCEPTION 'daily catch-up must have a 2-request budget';
 END IF;
 IF EXISTS(SELECT 1 FROM vie.scan_venues WHERE venue='bybit' AND max_requests_per_tick>3) THEN
  RAISE EXCEPTION 'Bybit cap increased beyond three';
 END IF;
END;
$test$;
