-- 051: let the product service verify the migration ledger before it accepts traffic.
--
-- The product runtime logs in as a member of vie_product_app, which by design has no USAGE on schema vie
-- (migration 013). It therefore cannot read vie.schema_migrations. Without this view it cannot apply the
-- worker's startup rule: every migration in the image applied, no unknown version, checksums matching.
-- This view exposes only the version and checksum of each ledger row. Both are public: they are the
-- names and SHA-256 hashes of the files in db/migrations. It is SELECT-only, does not show applied_at,
-- and follows the owner-privileged vie_app view pattern of 017, 020, 043 and 049. No rows are written.

DO $pre$
BEGIN
  IF to_regclass('vie.schema_migrations') IS NULL THEN RAISE EXCEPTION '051 requires vie.schema_migrations'; END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'vie' AND table_name = 'schema_migrations' AND column_name = 'checksum') THEN
    RAISE EXCEPTION '051 requires the checksum column of vie.schema_migrations';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'vie_app') THEN RAISE EXCEPTION '051 requires schema vie_app'; END IF;
END
$pre$;

CREATE VIEW vie_app.v_schema_migrations AS
  SELECT version, checksum FROM vie.schema_migrations;
COMMENT ON VIEW vie_app.v_schema_migrations IS
  'Migration ledger (version, checksum only) for the product startup schema gate (051). Read-only.';

REVOKE ALL ON vie_app.v_schema_migrations FROM PUBLIC;
DO $g$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    GRANT SELECT ON vie_app.v_schema_migrations TO vie_product_app;
  END IF;
END
$g$;

INSERT INTO vie.schema_migrations(version) VALUES ('051_product_schema_status');
