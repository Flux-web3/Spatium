-- Migration 032 rollback: remove baseline persistence privileges from the engine role.
REVOKE SELECT, INSERT ON vie.volume_baseline_observations FROM vie_engine;
REVOKE SELECT, INSERT ON vie.baseline_policies FROM vie_engine;
DELETE FROM vie.schema_migrations WHERE version='032_baseline_engine_table_grants';
