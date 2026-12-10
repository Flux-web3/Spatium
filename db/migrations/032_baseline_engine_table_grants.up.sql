-- Migration 032: allow the dedicated engine role to persist VIE-001 baseline evidence.
-- The product role remains denied access to schema vie; the engine role gets only the required baseline tables.
GRANT SELECT, INSERT ON vie.baseline_policies TO vie_engine;
GRANT SELECT, INSERT ON vie.volume_baseline_observations TO vie_engine;
COMMENT ON TABLE vie.baseline_policies IS
 'Append-only versioned baseline policy registry. SELECT/INSERT are granted to vie_engine for VIE-001 baseline persistence.';
COMMENT ON TABLE vie.volume_baseline_observations IS
 'Append-only VIE-001 baseline observations. SELECT/INSERT are granted to vie_engine for scheduled V2 baseline persistence.';
INSERT INTO vie.schema_migrations(version) VALUES ('032_baseline_engine_table_grants');
