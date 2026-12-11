-- Migration 038 rollback: restore one daily request per venue/product tick.
DO $patch$
DECLARE v_definition TEXT;
BEGIN
 SELECT pg_get_functiondef('vie.scan_dispatch(timestamptz)'::regprocedure) INTO v_definition;
 IF position('v_daily_limit:=LEAST(v_budget,2);' IN v_definition)=0 THEN
  RAISE EXCEPTION 'expected migration 038 daily dispatch limit was not found';
 END IF;
 v_definition:=replace(v_definition,'v_daily_limit:=LEAST(v_budget,2);','v_daily_limit:=LEAST(v_budget,1);');
 EXECUTE v_definition;
END;
$patch$;
DELETE FROM vie.schema_migrations WHERE version='038_forward_shadow_daily_backfill_throughput';
