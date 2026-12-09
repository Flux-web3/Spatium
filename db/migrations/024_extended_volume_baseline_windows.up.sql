-- Migration 024: extend scanner baselines to the requested 1–2w / 2w–1mo / 1–6mo ranges.
-- Intraday same-slot rules consume 5m source bars; daily rules consume completed 1d candles.
-- Retention is increased before the 30-day 4h baseline is enabled.

-- A 30-day 4h same-slot baseline needs 30 complete prior daily windows plus the current window.
-- Keep 30 days of initial source history and 32 days of source-bar retention.
ALTER TABLE vie.scan_settings
  DROP CONSTRAINT IF EXISTS scan_settings_bar_retention_days_ck;
ALTER TABLE vie.scan_settings
  DROP CONSTRAINT IF EXISTS scan_settings_baseline_days_ck;

UPDATE vie.scan_settings
   SET baseline_days=30,
       bar_retention_days=32,
       updated_at=now(),
       updated_by='migration_024';

ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_bar_retention_days_ck
  CHECK (bar_retention_days BETWEEN 4 AND 35);
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_baseline_days_ck
  CHECK (baseline_days BETWEEN 3 AND 32);

-- Expand the generic rule bounds. Named production profiles below retain narrower,
-- product-specific ranges so a 30m profile cannot silently become a 30-day baseline.
ALTER TABLE vie.scan_surge_rules
  DROP CONSTRAINT IF EXISTS scan_surge_rules_named_profile_bounds;
ALTER TABLE vie.scan_surge_rules
  DROP CONSTRAINT IF EXISTS scan_surge_rules_profile_valid;

-- Set each production profile to the longest requested baseline by default.
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=14,
       min_baseline_samples=14,
       label='30m vs same UTC slot over 1–2w',
       updated_at=now(),
       updated_by='migration_024'
 WHERE rule_id='surge_30m_3d';

UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=14,
       min_baseline_samples=14,
       label='1h vs same UTC slot over 1–2w',
       updated_at=now(),
       updated_by='migration_024'
 WHERE rule_id='surge_1h_1_3d';

UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=30,
       min_baseline_samples=30,
       label='4h vs same UTC 4h slot over 2w–1mo',
       updated_at=now(),
       updated_by='migration_024'
 WHERE rule_id='surge_4h_2w';

UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=180,
       min_baseline_samples=135,
       label='1d vs previous 1–6mo',
       updated_at=now(),
       updated_by='migration_024'
 WHERE rule_id='surge_1d_4w';

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_profile_valid CHECK (
    (baseline_mode='rolling_5m' AND source_timeframe='5m' AND window_minutes=5
      AND baseline_lookback_minutes BETWEEN 120 AND 720 AND baseline_lookback_minutes % 5 = 0
      AND baseline_lookback_days IS NULL
      AND min_baseline_samples BETWEEN 12 AND baseline_lookback_minutes/5)
    OR
    (baseline_mode='same_slot_daily' AND source_timeframe='5m'
      AND window_minutes BETWEEN 30 AND 1435 AND window_minutes % 5 = 0
      AND baseline_lookback_minutes IS NULL
      AND baseline_lookback_days BETWEEN 7 AND 30
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
    OR
    (baseline_mode='rolling_daily' AND source_timeframe='1d' AND window_minutes=1440
      AND baseline_lookback_minutes IS NULL
      AND baseline_lookback_days BETWEEN 30 AND 180
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
  );

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_named_profile_bounds CHECK (
    (rule_id <> 'surge_30m_3d' OR baseline_lookback_days BETWEEN 7 AND 14)
    AND (rule_id <> 'surge_1h_1_3d' OR baseline_lookback_days BETWEEN 7 AND 14)
    AND (rule_id <> 'surge_4h_2w' OR baseline_lookback_days BETWEEN 14 AND 30)
    AND (rule_id <> 'surge_1d_4w' OR baseline_lookback_days BETWEEN 30 AND 180)
  );

-- Custom intraday slots share the same 7–30 day baseline envelope and remain >=30m.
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
     OR p_baseline_days IS NULL OR p_baseline_days NOT BETWEEN 7 AND 30
     OR p_alert_multiple IS NULL OR p_alert_multiple NOT BETWEEN 1.5 AND 100
     OR p_high_multiple IS NULL OR p_high_multiple NOT BETWEEN p_alert_multiple AND 100
     OR p_cooldown_minutes IS NULL OR p_cooldown_minutes NOT BETWEEN 5 AND 10080
     OR p_min_baseline_turnover IS NULL OR p_min_baseline_turnover <= 0 THEN
    RAISE EXCEPTION 'invalid custom surge profile: use a 30m+ window and a 7–30 day baseline' USING ERRCODE='23514';
  END IF;
  INSERT INTO vie.scan_surge_rules
    (rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
     baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
     min_baseline_turnover,max_data_age_minutes,updated_at,updated_by)
  VALUES
    (p_rule_id,btrim(p_label),true,'5m',p_window_minutes,'same_slot_daily',NULL,p_baseline_days,
     p_baseline_days,p_alert_multiple,p_high_multiple,p_cooldown_minutes,p_min_baseline_turnover,15,now(),p_actor)
  RETURNING * INTO r;
  PERFORM vie.scan_log_event(NULL,NULL,'info','surge_rule_created',
    jsonb_build_object('actor',p_actor,'ruleId',p_rule_id,'windowMinutes',p_window_minutes,
                       'baselineDays',p_baseline_days,'label',p_label));
  RETURN to_jsonb(r);
END;
$create_surge$;
REVOKE ALL ON FUNCTION vie_app.scan_create_surge_rule(TEXT,TEXT,INTEGER,INTEGER,NUMERIC,NUMERIC,INTEGER,NUMERIC,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vie_app.scan_create_surge_rule(TEXT,TEXT,INTEGER,INTEGER,NUMERIC,NUMERIC,INTEGER,NUMERIC,TEXT) TO vie_product_app;

COMMENT ON CONSTRAINT scan_surge_rules_profile_valid ON vie.scan_surge_rules IS
  'Intraday same-slot profiles use 7–30 days; daily rolling profiles use 30–180 completed daily candles.';
COMMENT ON CONSTRAINT scan_surge_rules_named_profile_bounds ON vie.scan_surge_rules IS
  '30m and 1h: 7–14 days; 4h: 14–30 days; 1d: 30–180 completed daily candles.';
COMMENT ON CONSTRAINT scan_settings_bar_retention_days_ck ON vie.scan_settings IS
  'Retains enough closed 5m bars for a 30-day same-slot baseline plus its current 4h window.';
COMMENT ON CONSTRAINT scan_settings_baseline_days_ck ON vie.scan_settings IS
  'Initial 5m source backfill supports the active 30-day 4h historical baseline.';

INSERT INTO vie.schema_migrations(version) VALUES ('024_extended_volume_baseline_windows');
