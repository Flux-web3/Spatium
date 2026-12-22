\set ON_ERROR_STOP on
DO $test$
BEGIN
  IF to_regclass('vie_app.v_schema_migrations') IS NOT NULL THEN RAISE EXCEPTION 'ledger view still present after 051 down'; END IF;
  IF EXISTS (SELECT 1 FROM vie.schema_migrations WHERE version = '051_product_schema_status') THEN RAISE EXCEPTION '051 version still recorded'; END IF;
  IF to_regclass('vie.schema_migration_compatibility') IS NOT NULL THEN RAISE EXCEPTION 'compatibility table still present after 051 down'; END IF;
END
$test$;
