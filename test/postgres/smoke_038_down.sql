DO $test$
DECLARE v_definition TEXT;
BEGIN
 SELECT pg_get_functiondef('vie.scan_dispatch(timestamptz)'::regprocedure) INTO v_definition;
 IF position('v_daily_limit:=LEAST(v_budget,1);' IN v_definition)=0 THEN
  RAISE EXCEPTION 'rollback did not restore one daily request per tick';
 END IF;
END;
$test$;
