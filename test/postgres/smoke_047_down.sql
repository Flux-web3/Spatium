\set ON_ERROR_STOP on
DO $test$ BEGIN
  IF to_regprocedure('vie.operational_health(integer,integer,integer,integer,numeric,bigint)') IS NOT NULL THEN RAISE EXCEPTION 'operational_health still present'; END IF;
END $test$;
