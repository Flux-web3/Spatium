-- Reverse migration 013 (disposable databases only): drops the SPATIUM product schema.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA vie_app FROM vie_product_app;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA vie_app FROM vie_product_app;
    REVOKE ALL ON SCHEMA vie_app FROM vie_product_app;
    REVOKE SELECT ON vie_pub.v_signals, vie_pub.v_snapshots, vie_pub.v_methodology, vie_pub.v_status FROM vie_product_app;
    REVOKE USAGE ON SCHEMA vie_pub FROM vie_product_app;
  END IF;
END;
$$;
DROP SCHEMA vie_app CASCADE;
DELETE FROM vie.schema_migrations WHERE version = '013_spatium_product';
