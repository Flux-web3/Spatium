DROP VIEW IF EXISTS vie_app.v_schema_migrations;
DROP TABLE IF EXISTS vie.schema_migration_compatibility;
DELETE FROM vie.schema_migrations WHERE version = '051_product_schema_status';
