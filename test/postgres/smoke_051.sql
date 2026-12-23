-- Smoke for migration 051 (product schema-status view). Read-only checks.
\set ON_ERROR_STOP on
DO $test$
DECLARE cols TEXT;
BEGIN
  IF to_regclass('vie_app.v_schema_migrations') IS NULL THEN RAISE EXCEPTION 'ledger view missing'; END IF;
  SELECT string_agg(column_name, ',' ORDER BY ordinal_position) INTO cols
    FROM information_schema.columns WHERE table_schema = 'vie_app' AND table_name = 'v_schema_migrations';
  IF cols <> 'version,checksum,previous_release_compatible' THEN RAISE EXCEPTION 'ledger view must expose exactly version,checksum,previous_release_compatible (got %)', cols; END IF;
  IF has_table_privilege('public', 'vie_app.v_schema_migrations', 'SELECT') THEN RAISE EXCEPTION 'PUBLIC can read the ledger view'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    IF NOT has_table_privilege('vie_product_app', 'vie_app.v_schema_migrations', 'SELECT') THEN RAISE EXCEPTION 'product role cannot read the ledger view'; END IF;
    IF has_table_privilege('vie_product_app', 'vie_app.v_schema_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE') THEN RAISE EXCEPTION 'product role can write the ledger view'; END IF;
    IF has_schema_privilege('vie_product_app', 'vie', 'USAGE') THEN RAISE EXCEPTION 'product role must not gain vie USAGE'; END IF;
  END IF;
  IF (SELECT count(*) FROM vie_app.v_schema_migrations) <> (SELECT count(*) FROM vie.schema_migrations) THEN RAISE EXCEPTION 'view and ledger row counts differ'; END IF;
  IF NOT EXISTS (SELECT 1 FROM vie_app.v_schema_migrations WHERE version = '051_product_schema_status') THEN RAISE EXCEPTION '051 not visible in the view'; END IF;
  IF EXISTS (SELECT 1 FROM vie_app.v_schema_migrations WHERE previous_release_compatible) THEN RAISE EXCEPTION 'no migration through 051 declares compatibility'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app')
     AND has_table_privilege('vie_product_app', 'vie.schema_migration_compatibility', 'SELECT,INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'product role has direct access to the compatibility declarations';
  END IF;
END
$test$;
-- Compatibility declarations are append-only and must name an applied migration.
BEGIN;
DO $test$
DECLARE v_refused BOOLEAN := false;
BEGIN
  BEGIN
    INSERT INTO vie.schema_migration_compatibility (version, previous_release_compatible) VALUES ('999_not_applied', true);
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'a declaration for an unapplied migration was accepted'; END IF;
  INSERT INTO vie.schema_migration_compatibility (version, previous_release_compatible) VALUES ('051_product_schema_status', false);
  v_refused := false;
  BEGIN
    UPDATE vie.schema_migration_compatibility SET previous_release_compatible = true;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'a compatibility declaration was changed'; END IF;
END
$test$;
ROLLBACK;
