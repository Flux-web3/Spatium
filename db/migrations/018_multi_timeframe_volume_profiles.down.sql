-- Roll back migration 018. Historical surge events remain append-only; live profile configuration is reverted.
-- Drop the stricter profile constraint before restoring the former 1h/7d rule.
DROP FUNCTION IF EXISTS vie_app.scan_create_surge_rule(TEXT,TEXT,INTEGER,INTEGER,NUMERIC,NUMERIC,INTEGER,NUMERIC,TEXT);
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_named_profile_bounds;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_profile_valid;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_window_minutes_ck;

DELETE FROM vie.scan_surge_rule_state WHERE rule_id='surge_4h_2w';
DELETE FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w';

-- Custom slots require the expanded migration-018 constraint model. A full rollback removes their
-- active rule configuration/state but deliberately retains append-only historical surge events.
DELETE FROM vie.scan_surge_rule_state s
 USING vie.scan_surge_rules r
 WHERE s.rule_id=r.rule_id
   AND r.rule_id NOT IN ('surge_5m_6h','surge_30m_3d','surge_1h_7d','surge_1h_1_3d','surge_1d_4w');
DELETE FROM vie.scan_surge_rules
 WHERE rule_id NOT IN ('surge_5m_6h','surge_30m_3d','surge_1h_7d','surge_1h_1_3d','surge_1d_4w');

INSERT INTO vie.scan_surge_rules
  (rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
   baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
   min_baseline_turnover,max_data_age_minutes,updated_by)
SELECT 'surge_1h_7d','1h vs same UTC slot over 7d',enabled,source_timeframe,window_minutes,
       baseline_mode,baseline_lookback_minutes,7,7,alert_multiple,high_multiple,cooldown_minutes,
       min_baseline_turnover,max_data_age_minutes,'migration_018_rollback'
  FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d'
ON CONFLICT (rule_id) DO NOTHING;

INSERT INTO vie.scan_surge_rule_state
  (market_id,rule_id,last_window_end,last_eval_status,updated_at)
SELECT market_id,'surge_1h_7d',last_window_end,last_eval_status,updated_at
  FROM vie.scan_surge_rule_state WHERE rule_id='surge_1h_1_3d'
ON CONFLICT (market_id,rule_id) DO UPDATE
  SET last_window_end=greatest(vie.scan_surge_rule_state.last_window_end,EXCLUDED.last_window_end),
      last_eval_status=EXCLUDED.last_eval_status,updated_at=greatest(vie.scan_surge_rule_state.updated_at,EXCLUDED.updated_at);

DELETE FROM vie.scan_surge_rule_state WHERE rule_id='surge_1h_1_3d';
DELETE FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d';

UPDATE vie.scan_surge_rules SET baseline_lookback_days=28,min_baseline_samples=21,
       label='1d vs previous 4w',updated_at=now(),updated_by='migration_018_rollback'
 WHERE rule_id='surge_1d_4w';

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_window_minutes_check CHECK (window_minutes IN (5,30,60,1440));
ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_check1 CHECK (
    (baseline_mode='rolling_5m' AND source_timeframe='5m' AND window_minutes=5
      AND baseline_lookback_minutes BETWEEN 120 AND 720 AND baseline_lookback_minutes % 5 = 0
      AND baseline_lookback_days IS NULL AND min_baseline_samples BETWEEN 12 AND baseline_lookback_minutes/5)
    OR
    (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes IN (30,60)
      AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 3 AND 7
      AND min_baseline_samples BETWEEN 3 AND baseline_lookback_days)
    OR
    (baseline_mode='rolling_daily' AND source_timeframe='1d' AND window_minutes=1440
      AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 7 AND 28
      AND min_baseline_samples BETWEEN 7 AND baseline_lookback_days)
  );

-- Restore the previous 7-day initial backfill and 9-day working set.
ALTER TABLE vie.scan_settings DROP CONSTRAINT IF EXISTS scan_settings_bar_retention_days_ck;
ALTER TABLE vie.scan_settings DROP CONSTRAINT IF EXISTS scan_settings_baseline_days_ck;
UPDATE vie.scan_settings
   SET baseline_days=7,bar_retention_days=9,updated_at=now(),updated_by='migration_018_rollback';
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_bar_retention_days_check CHECK (bar_retention_days BETWEEN 4 AND 14);
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_baseline_days_check CHECK (baseline_days BETWEEN 3 AND 8);

UPDATE vie.scan_surge_rules SET label='5m vs rolling 6h',updated_at=now(),updated_by='migration_018_rollback'
 WHERE rule_id='surge_5m_6h';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=3,min_baseline_samples=3,
       label='30m vs same UTC slot over 3d',updated_at=now(),updated_by='migration_018_rollback'
 WHERE rule_id='surge_30m_3d';
DELETE FROM vie.schema_migrations WHERE version='018_multi_timeframe_volume_profiles';
