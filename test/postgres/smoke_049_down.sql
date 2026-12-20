\set ON_ERROR_STOP on
DO $test$
BEGIN
  IF to_regclass('vie_app.v_public_volume_surges') IS NOT NULL THEN RAISE EXCEPTION 'feed view still present after 049 down'; END IF;
  IF EXISTS (SELECT 1 FROM vie.schema_migrations WHERE version = '049_public_surge_feed') THEN RAISE EXCEPTION '049 version still recorded'; END IF;
END
$test$;
