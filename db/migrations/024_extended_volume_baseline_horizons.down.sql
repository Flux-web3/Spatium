-- Roll back migration 024 to the migration-023 baseline limits.
-- Refuse to silently discard operator-created custom profiles that need more than 14 days.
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

ALTER TABLE vie.scan_surge_rules
  DROP CONSTRAINT IF EXISTS scan_surge_rules_named_profile_bounds;
ALTER TABLE vie.scan_surge_rules
  DROP CONSTRAINT IF EXISTS scan_surge_rules_profile_valid;

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_profile_valid CHECK (
    (baseline_mode='rolling_5m' AND source_timeframe='5m' AND window_minutes=5
      AND baseline_lookback_minutes BETWEEN 120 AND 720 AND baseline_lookback_minutes % 5 = 0
      AND baseline_lookback_days IS NULL
      AND min_baseline_samples BETWEEN 12 AND baseline_lookback_minutes/5)
    OR
    (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes BETWEEN 5 AND 1440
      AND window_minutes % 5 = 0 AND baseline_lookback_minutes IS NULL
      AND baseline_lookback_days BETWEEN 1 AND 14
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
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

UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=3,min_baseline_samples=3,
       label=CASE rule_id WHEN 'surge_30m_3d' THEN '30m vs same UTC slot over 1–3d'
                          ELSE '1h vs same UTC slot over 1–3d' END,
       updated_at=now(),updated_by='migration_024_rollback'
 WHERE rule_id IN ('surge_30m_3d','surge_1h_1_3d');
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=14,min_baseline_samples=14,
       label='4h vs same UTC 4h slot over 4d–2w',
       updated_at=now(),updated_by='migration_024_rollback'
 WHERE rule_id='surge_4h_2w';
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=90,min_baseline_samples=68,
       label='1d vs previous 1w–3mo',
       updated_at=now(),updated_by='migration_024_rollback'
 WHERE rule_id='surge_1d_4w';

ALTER TABLE vie.scan_settings
  DROP CONSTRAINT IF EXISTS scan_settings_bar_retention_days_ck;
ALTER TABLE vie.scan_settings
  DROP CONSTRAINT IF EXISTS scan_settings_baseline_days_ck;
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_bar_retention_days_ck CHECK (bar_retention_days BETWEEN 4 AND 18);
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_baseline_days_ck CHECK (baseline_days BETWEEN 3 AND 90);
UPDATE vie.scan_settings
   SET baseline_days=14,bar_retention_days=16,updated_at=now(),updated_by='migration_024_rollback';

DELETE FROM vie.schema_migrations WHERE version='024_extended_volume_baseline_horizons';
