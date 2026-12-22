DROP VIEW IF EXISTS vie_app.v_schema_migrations;
DELETE FROM vie.schema_migrations WHERE version = '051_product_schema_status';
