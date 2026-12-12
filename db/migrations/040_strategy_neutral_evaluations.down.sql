-- Migration 040 rollback is lossy for rows written through the generic payload API.
-- Use only with an approved backup / rollback plan; legacy S05 columns and rows are retained.
ALTER TABLE vie.strategy_evaluations
  DROP CONSTRAINT strategy_evaluations_payload_object_check,
  DROP CONSTRAINT strategy_evaluations_payload_version_check,
  DROP COLUMN evaluation_payload,
  DROP COLUMN evaluation_payload_version;
DELETE FROM vie.schema_migrations WHERE version = '040_strategy_neutral_evaluations';
