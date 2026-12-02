-- Reverse migration 009 (disposable databases only). Drops the baseline policy
-- registry; hashed (post-009) baseline observations are removed because 004
-- cannot represent them. Legacy v1 observations are kept.
DROP TRIGGER volume_baseline_observations_append_only ON vie.volume_baseline_observations;
DROP TRIGGER volume_baseline_observations_guard ON vie.volume_baseline_observations;
DROP FUNCTION vie.guard_baseline_observation();
DELETE FROM vie.volume_baseline_observations WHERE policy_hash IS NOT NULL;
ALTER TABLE vie.volume_baseline_observations
  DROP CONSTRAINT volume_baseline_sample_bounds,
  DROP CONSTRAINT volume_baseline_hashed_complete,
  DROP COLUMN engine_version,
  DROP COLUMN observation_hash,
  DROP COLUMN input_hash,
  DROP COLUMN candidate_count,
  DROP COLUMN status_reason,
  DROP COLUMN volume_provenance,
  DROP COLUMN policy_hash,
  DROP CONSTRAINT volume_baseline_observations_status_check,
  ADD CONSTRAINT volume_baseline_observations_status_check CHECK (status IN (
    'ready', 'warmup', 'insufficient_sample', 'current_missing', 'current_volume_unreported',
    'current_stale', 'zero_baseline', 'below_floor', 'unsupported_timeframe'
  )),
  ADD CONSTRAINT volume_baseline_observations_sample_count_check CHECK (sample_count BETWEEN 0 AND 7),
  ADD CONSTRAINT volume_baseline_observations_required_samples_check CHECK (required_samples BETWEEN 1 AND 7);
DROP TABLE vie.baseline_policies;

DELETE FROM vie.schema_migrations WHERE version = '009_baseline_policy_framework';
