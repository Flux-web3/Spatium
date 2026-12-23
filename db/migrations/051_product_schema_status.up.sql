-- 051: let the product service verify the migration ledger before it accepts traffic.
--
-- The product runtime logs in as a member of vie_product_app, which by design has no USAGE on schema vie
-- (migration 013). It therefore cannot read vie.schema_migrations. Without this view it cannot apply the
-- worker's startup rule: every migration in the image applied, no unknown version, checksums matching.
-- This view exposes only the version, checksum and declared compatibility of each ledger row. All are
-- public: names, SHA-256 hashes and declarations of the files in db/migrations. It is SELECT-only, does not show applied_at,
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

-- Expand/contract support (docs/release/MIGRATION-POLICY.md). A migration newer than a running release may
-- declare that the previous release keeps working after it (an expand change), by inserting a row here in
-- its own transaction. A running release then tolerates that newer version instead of closing its schema
-- gate, so applying an expand migration before the deploy causes no outage. Anything undeclared, or declared
-- false, still refuses readiness (fail closed). Append-only: a declaration cannot be changed after the fact.
CREATE TABLE vie.schema_migration_compatibility (
  version TEXT PRIMARY KEY REFERENCES vie.schema_migrations (version),
  previous_release_compatible BOOLEAN NOT NULL,
  declared_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER schema_migration_compatibility_append_only
  BEFORE UPDATE OR DELETE ON vie.schema_migration_compatibility
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
REVOKE ALL ON vie.schema_migration_compatibility FROM PUBLIC;

CREATE VIEW vie_app.v_schema_migrations AS
  SELECT m.version, m.checksum, coalesce(c.previous_release_compatible, false) AS previous_release_compatible
    FROM vie.schema_migrations m
    LEFT JOIN vie.schema_migration_compatibility c ON c.version = m.version;
COMMENT ON VIEW vie_app.v_schema_migrations IS
  'Migration ledger (version, checksum, declared previous-release compatibility) for the product startup schema gate (051). Read-only.';

REVOKE ALL ON vie_app.v_schema_migrations FROM PUBLIC;
DO $g$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    GRANT SELECT ON vie_app.v_schema_migrations TO vie_product_app;
  END IF;
END
$g$;

INSERT INTO vie.schema_migrations(version) VALUES ('051_product_schema_status');
