DROP VIEW IF EXISTS vie_app.v_public_volume_surges;
DELETE FROM vie.schema_migrations WHERE version = '049_public_surge_feed';
