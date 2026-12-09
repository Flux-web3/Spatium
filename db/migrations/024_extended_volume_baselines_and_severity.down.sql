-- Migration 024 rollback: restore migration-023 baseline horizons while retaining the additive critical-severity policy.
DO $rollback_guard$
BEGIN
  IF EXISTS (
    SELECT 1 FROM vie.scan_surge_rules
     WHERE rule_id NOT IN ('surge_5m_6h','surge_30m_3d','surge_1h_1_3d','surge_4h_2w','surge_1d_4w')
       AND baseline_mode='same_slot_daily' AND baseline_lookback_days>14
  ) THEN
    RAISE EXCEPTION 'migration 024 rollback blocked: custom scanner profiles exceed the previous 14-day maximum; revise them explicitly first';
  END IF;
END;
$rollback_guard$;
-- Migration 023 profile limits are restored; no 5m user-facing alert is re-enabled.
-- Critical severity support and its >15x detection semantics are deliberately retained as
-- backward-compatible product policy; no 5m user-facing alert is re-enabled.
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_named_profile_bounds;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_profile_valid;

-- Bring built-in and custom profile values inside migration-018 bounds before restoring its checks.
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=LEAST(baseline_lookback_days,14),
       min_baseline_samples=LEAST(min_baseline_samples,14),
       updated_at=now(),updated_by='migration_024_rollback'
 WHERE baseline_mode='same_slot_daily';
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=90,min_baseline_samples=90,
       updated_at=now(),updated_by='migration_024_rollback'
 WHERE rule_id='surge_1d_4w';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=3,min_baseline_samples=3,
       label='30m vs same UTC slot over 1–3d',updated_at=now(),updated_by='migration_024_rollback'
 WHERE rule_id='surge_30m_3d';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=3,min_baseline_samples=3,
       label='1h vs same UTC hour over 1–3d',updated_at=now(),updated_by='migration_024_rollback'
 WHERE rule_id='surge_1h_1_3d';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=14,min_baseline_samples=14,
       label='4h vs same UTC 4h slot over 4d–2w',updated_at=now(),updated_by='migration_024_rollback'
 WHERE rule_id='surge_4h_2w';

ALTER TABLE vie.scan_settings DROP CONSTRAINT IF EXISTS scan_settings_bar_retention_days_ck;
UPDATE vie.scan_settings SET baseline_days=14,bar_retention_days=16,
       updated_at=now(),updated_by='migration_024_rollback';
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_bar_retention_days_ck CHECK (bar_retention_days BETWEEN 4 AND 18);

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_profile_valid CHECK (
    (baseline_mode='rolling_5m' AND source_timeframe='5m' AND window_minutes=5
      AND baseline_lookback_minutes BETWEEN 120 AND 720 AND baseline_lookback_minutes % 5 = 0
      AND baseline_lookback_days IS NULL AND min_baseline_samples BETWEEN 12 AND baseline_lookback_minutes/5)
    OR
    (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes BETWEEN 5 AND 1440
      AND window_minutes % 5 = 0 AND baseline_lookback_minutes IS NULL
      AND baseline_lookback_days BETWEEN 1 AND 14 AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
    OR
    (baseline_mode='rolling_daily' AND source_timeframe='1d' AND window_minutes=1440
      AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 7 AND 90
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
  );
ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_named_profile_bounds CHECK (
    (rule_id <> 'surge_30m_3d' OR baseline_lookback_days BETWEEN 1 AND 3)
    AND (rule_id <> 'surge_1h_1_3d' OR baseline_lookback_days BETWEEN 1 AND 3)
    AND (rule_id <> 'surge_4h_2w' OR baseline_lookback_days BETWEEN 4 AND 14)
    AND (rule_id <> 'surge_1d_4w' OR baseline_lookback_days BETWEEN 7 AND 90)
  );
DELETE FROM vie.schema_migrations WHERE version='024_extended_volume_baselines_and_severity';
