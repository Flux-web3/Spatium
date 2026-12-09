-- Migration 024: expand multi-timeframe volume baselines to the requested 1–6 month horizon.
-- 30m/1h use 7–14 prior UTC slots; 4h uses 14–30 prior UTC slots; 1d uses 30–180 completed daily candles.
-- The 5m feed remains a source series only (the 5m alert rule stays disabled by migration 023).

ALTER TABLE vie.scan_surge_rules
  DROP CONSTRAINT IF EXISTS scan_surge_rules_profile_valid;
ALTER TABLE vie.scan_surge_rules
  DROP CONSTRAINT IF EXISTS scan_surge_rules_named_profile_bounds;

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_profile_valid CHECK (
    (baseline_mode='rolling_5m' AND source_timeframe='5m' AND window_minutes=5
      AND baseline_lookback_minutes BETWEEN 120 AND 720 AND baseline_lookback_minutes % 5 = 0
      AND baseline_lookback_days IS NULL
      AND min_baseline_samples BETWEEN 12 AND baseline_lookback_minutes/5)
    OR
    (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes BETWEEN 30 AND 1440
      AND window_minutes % 5 = 0 AND baseline_lookback_minutes IS NULL
      AND baseline_lookback_days BETWEEN 1 AND 30
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
    OR
    (baseline_mode='rolling_daily' AND source_timeframe='1d' AND window_minutes=1440
      AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 30 AND 180
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
  );

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_named_profile_bounds CHECK (
    (rule_id <> 'surge_30m_3d' OR baseline_lookback_days BETWEEN 7 AND 14)
    AND (rule_id <> 'surge_1h_1_3d' OR baseline_lookback_days BETWEEN 7 AND 14)
    AND (rule_id <> 'surge_4h_2w' OR baseline_lookback_days BETWEEN 14 AND 30)
    AND (rule_id <> 'surge_1d_4w' OR baseline_lookback_days BETWEEN 30 AND 180)
  );

-- Retain enough closed 5m source bars for a 30-day same-slot 4h baseline plus the active window.
-- The first universe backfill uses baseline_days + one day + the active window; 34 days preserves margin.
ALTER TABLE vie.scan_settings
  DROP CONSTRAINT IF EXISTS scan_settings_bar_retention_days_ck;
ALTER TABLE vie.scan_settings
  DROP CONSTRAINT IF EXISTS scan_settings_baseline_days_ck;
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_bar_retention_days_ck CHECK (bar_retention_days BETWEEN 4 AND 36);
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_baseline_days_ck CHECK (baseline_days BETWEEN 3 AND 180);

UPDATE vie.scan_settings
   SET baseline_days=30,
       bar_retention_days=34,
       updated_at=now(),
       updated_by='migration_024'
 WHERE baseline_days<>30 OR bar_retention_days<>34;

-- 30m and 1h: average of matching UTC slots over the previous 1–2 weeks (14-day default).
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=14,
       min_baseline_samples=14,
       label=CASE rule_id
         WHEN 'surge_30m_3d' THEN '30m vs same UTC slot over 1–2 weeks'
         ELSE '1h vs same UTC slot over 1–2 weeks'
       END,
       updated_at=now(),
       updated_by='migration_024'
 WHERE rule_id IN ('surge_30m_3d','surge_1h_1_3d');

-- 4h: average of the same UTC 4-hour slot over 2 weeks–1 month (30-day default).
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=30,
       min_baseline_samples=30,
       label='4h vs same UTC 4h slot over 2 weeks–1 month',
       updated_at=now(),
       updated_by='migration_024'
 WHERE rule_id='surge_4h_2w';

-- Daily: average of the previous 1–6 months of completed daily candles (180-day default).
-- Require 75% of the requested sample window, rounded up, so missing daily candles do not become zeros.
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=180,
       min_baseline_samples=135,
       label='1d vs previous 1–6 months of completed daily candles',
       updated_at=now(),
       updated_by='migration_024'
 WHERE rule_id='surge_1d_4w';

COMMENT ON CONSTRAINT scan_surge_rules_named_profile_bounds ON vie.scan_surge_rules IS
  '30m/1h baselines: 7–14 UTC slots; 4h: 14–30 UTC slots; daily: 30–180 completed daily candles.';
COMMENT ON CONSTRAINT scan_settings_bar_retention_days_ck ON vie.scan_settings IS
  'Retains up to 30 days of closed 5m source bars plus the current 4h window and backfill margin.';
COMMENT ON CONSTRAINT scan_settings_baseline_days_ck ON vie.scan_settings IS
  'Initial 5m source backfill horizon supports the 30-day 4h baseline.';

INSERT INTO vie.schema_migrations(version) VALUES ('024_extended_volume_baseline_horizons');
