-- Seeded BEFORE migration 009: a legacy (v1, unhashed) baseline observation.
-- 009 must keep it unchanged and never attach a newer policy's identity to it.
INSERT INTO vie.volume_baseline_observations (series_id, observation_open_time, policy_version, provisional, volume_field, status,
  raw_volume, baseline_mean, sample_count, required_samples, relative_volume)
SELECT series_id, '2026-01-10T14:00:00Z', 'vie-baseline-slot-v1', true, 'quoteVolume', 'ready', 1500, 1000, 7, 5, 1.5
FROM vie.candle_series WHERE provider = 'smoke8-fixture';
