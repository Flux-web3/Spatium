-- Migration 040: strategy-neutral evaluation evidence.
-- Existing S05 columns remain intact and existing rows are not rewritten.
ALTER TABLE vie.strategy_evaluations
  ADD COLUMN evaluation_payload_version TEXT NOT NULL DEFAULT 'legacy-columns-v1',
  ADD COLUMN evaluation_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD CONSTRAINT strategy_evaluations_payload_version_check
    CHECK (evaluation_payload_version ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$'),
  ADD CONSTRAINT strategy_evaluations_payload_object_check
    CHECK (jsonb_typeof(evaluation_payload) = 'object');

COMMENT ON COLUMN vie.strategy_evaluations.evaluation_payload_version IS
  'Version of the strategy-neutral JSON evaluation payload; legacy-columns-v1 identifies rows represented by pre-040 columns.';
COMMENT ON COLUMN vie.strategy_evaluations.evaluation_payload IS
  'Strategy-native evaluation and feature evidence as JSONB; never coerced into S05-specific score/component columns.';
