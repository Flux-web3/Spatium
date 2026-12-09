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
-- Restore the migration-023 custom-profile API contract while retaining the fixed 5x high threshold.
CREATE OR REPLACE FUNCTION vie_app.scan_create_surge_rule(
  p_rule_id TEXT,p_label TEXT,p_window_minutes INTEGER,p_baseline_days INTEGER,
  p_alert_multiple NUMERIC,p_high_multiple NUMERIC,p_cooldown_minutes INTEGER,
  p_min_baseline_turnover NUMERIC,p_actor TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $create_surge$
DECLARE r vie.scan_surge_rules;
BEGIN
  IF p_actor IS NULL OR char_length(p_actor) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'actor required' USING ERRCODE='22023';
  END IF;
  IF p_rule_id IS NULL OR char_length(p_rule_id) NOT BETWEEN 3 AND 40 OR p_rule_id ~ '[^a-z0-9_]'
     OR p_label IS NULL OR char_length(btrim(p_label)) NOT BETWEEN 3 AND 80
     OR p_window_minutes IS NULL OR p_window_minutes NOT BETWEEN 30 AND 1435 OR p_window_minutes % 5 <> 0
     OR p_baseline_days IS NULL OR p_baseline_days NOT BETWEEN 1 AND 14
     OR p_alert_multiple IS NULL OR p_alert_multiple NOT BETWEEN 1.5 AND 5
     OR p_high_multiple IS DISTINCT FROM 5
     OR p_cooldown_minutes IS NULL OR p_cooldown_minutes NOT BETWEEN 5 AND 10080
     OR p_min_baseline_turnover IS NULL OR p_min_baseline_turnover <= 0 THEN
    RAISE EXCEPTION 'invalid custom surge profile: use a 30m+ window, 1–14 day baseline and fixed 5x high threshold' USING ERRCODE='23514';
  END IF;
  INSERT INTO vie.scan_surge_rules
    (rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
     baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
     min_baseline_turnover,max_data_age_minutes,updated_at,updated_by)
  VALUES
    (p_rule_id,btrim(p_label),true,'5m',p_window_minutes,'same_slot_daily',NULL,p_baseline_days,
     p_baseline_days,p_alert_multiple,5,p_cooldown_minutes,p_min_baseline_turnover,15,now(),p_actor)
  RETURNING * INTO r;
  PERFORM vie.scan_log_event(NULL,NULL,'info','surge_rule_created',
    jsonb_build_object('actor',p_actor,'ruleId',p_rule_id,'windowMinutes',p_window_minutes,
                       'baselineDays',p_baseline_days,'label',p_label));
  RETURN to_jsonb(r);
END;
$create_surge$;

DELETE FROM vie.schema_migrations WHERE version='024_extended_volume_baselines_and_severity';
