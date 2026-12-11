-- Migration 038: accelerate the initial daily forward-shadow catch-up without increasing venue rate limits.
-- Keep one of the existing per-tick requests for 5m freshness while allocating up to two to due daily candles.
DO $patch$
DECLARE v_definition TEXT;
BEGIN
 SELECT pg_get_functiondef('vie.scan_dispatch(timestamptz)'::regprocedure) INTO v_definition;
 IF position('v_daily_limit:=LEAST(v_budget,1);' IN v_definition)=0 THEN
  RAISE EXCEPTION 'expected migration 036 daily dispatch limit was not found';
 END IF;
 v_definition:=replace(v_definition,'v_daily_limit:=LEAST(v_budget,1);','v_daily_limit:=LEAST(v_budget,2);');
 EXECUTE v_definition;
END;
$patch$;
INSERT INTO vie.schema_migrations(version) VALUES ('038_forward_shadow_daily_backfill_throughput');
