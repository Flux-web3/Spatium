-- Smoke after 048 down: the 043 view shape is restored, with its grant, and the version is gone.
\set ON_ERROR_STOP on
DO $test$
BEGIN
  IF to_regclass('vie_app.v_fi_surge_explanations') IS NULL THEN RAISE EXCEPTION 'explanation view missing after 048 down'; END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'vie_app' AND table_name = 'v_fi_surge_explanations'
             AND column_name IN ('market_concurrency', 'price_change_pct')) THEN
    RAISE EXCEPTION '048 columns still present after down';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app')
     AND NOT has_table_privilege('vie_product_app', 'vie_app.v_fi_surge_explanations', 'SELECT') THEN
    RAISE EXCEPTION 'product grant not restored';
  END IF;
  IF EXISTS (SELECT 1 FROM vie.schema_migrations WHERE version = '048_surge_market_scope') THEN RAISE EXCEPTION '048 version still recorded'; END IF;
END
$test$;
