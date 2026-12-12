-- Migration 039: restore the documented per-window baseline ranges and defaults.
-- 30m: 7–14d (default 7); 1h: 7–14d (default 14); 4h: 14–30d (default 30); 1d: 30–180d (default 90).
-- Existing retention is 34 days for 5m bars and 400 days for daily bars; fail closed if it is insufficient.
DO $guard$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM vie.scan_settings WHERE baseline_days>=30 AND bar_retention_days>=34 AND daily_history_days>=180) THEN
  RAISE EXCEPTION 'scanner retention must cover the 30-day intraday and 180-day daily maximums';
 END IF;
END;
$guard$;

ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_profile_valid;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_named_profile_bounds;

UPDATE vie.scan_surge_rules SET baseline_lookback_days=7,min_baseline_samples=7,
 label='30m vs same UTC slot over 1–2w',updated_at=now(),updated_by='migration_039'
 WHERE rule_id='surge_30m_3d';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=14,min_baseline_samples=14,
 label='1h vs same UTC hour over 1–2w',updated_at=now(),updated_by='migration_039'
 WHERE rule_id='surge_1h_1_3d';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=30,min_baseline_samples=30,
 label='4h vs same UTC 4h slot over 2–4w',updated_at=now(),updated_by='migration_039'
 WHERE rule_id='surge_4h_2w';
UPDATE vie.scan_surge_rules SET baseline_lookback_days=90,min_baseline_samples=68,
 label='1d vs rolling 1–6mo',updated_at=now(),updated_by='migration_039'
 WHERE rule_id='surge_1d_4w';

ALTER TABLE vie.scan_surge_rules ADD CONSTRAINT scan_surge_rules_profile_valid CHECK (
 (baseline_mode='rolling_5m' AND source_timeframe='5m' AND window_minutes=5
  AND baseline_lookback_minutes BETWEEN 120 AND 720 AND baseline_lookback_minutes%5=0
  AND baseline_lookback_days IS NULL AND min_baseline_samples BETWEEN 12 AND baseline_lookback_minutes/5)
 OR
 (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes BETWEEN 30 AND 1435
  AND window_minutes%5=0 AND baseline_lookback_minutes IS NULL
  AND baseline_lookback_days BETWEEN 1 AND 30 AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
 OR
 (baseline_mode='rolling_daily' AND source_timeframe='1d' AND window_minutes=1440
  AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 30 AND 180
  AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
);
ALTER TABLE vie.scan_surge_rules ADD CONSTRAINT scan_surge_rules_named_profile_bounds CHECK (
 (rule_id<>'surge_30m_3d' OR baseline_lookback_days BETWEEN 7 AND 14)
 AND (rule_id<>'surge_1h_1_3d' OR baseline_lookback_days BETWEEN 7 AND 14)
 AND (rule_id<>'surge_4h_2w' OR baseline_lookback_days BETWEEN 14 AND 30)
 AND (rule_id<>'surge_1d_4w' OR baseline_lookback_days BETWEEN 30 AND 180)
);

CREATE OR REPLACE FUNCTION vie_app.scan_create_surge_rule(
 p_rule_id TEXT,p_label TEXT,p_window_minutes INTEGER,p_baseline_days INTEGER,
 p_alert_multiple NUMERIC,p_high_multiple NUMERIC,p_cooldown_minutes INTEGER,
 p_min_baseline_turnover NUMERIC,p_actor TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $create_surge$
DECLARE r vie.scan_surge_rules;
BEGIN
 IF p_actor IS NULL OR char_length(p_actor) NOT BETWEEN 1 AND 128 THEN RAISE EXCEPTION 'actor required' USING ERRCODE='22023'; END IF;
 IF p_rule_id IS NULL OR char_length(p_rule_id) NOT BETWEEN 3 AND 40 OR p_rule_id~'[^a-z0-9_]'
  OR p_label IS NULL OR char_length(btrim(p_label)) NOT BETWEEN 3 AND 80
  OR p_window_minutes IS NULL OR p_window_minutes NOT BETWEEN 30 AND 1435 OR p_window_minutes%5<>0
  OR p_baseline_days IS NULL OR p_baseline_days NOT BETWEEN 7 AND 30
  OR p_alert_multiple IS NULL OR p_alert_multiple NOT BETWEEN 1.5 AND 5
  OR p_high_multiple IS DISTINCT FROM 5
  OR p_cooldown_minutes IS NULL OR p_cooldown_minutes NOT BETWEEN 5 AND 10080
  OR p_min_baseline_turnover IS NULL OR p_min_baseline_turnover<=0 THEN
  RAISE EXCEPTION 'invalid custom surge profile: use a 30m+ window and a 7–30 day same-slot baseline' USING ERRCODE='23514';
 END IF;
 INSERT INTO vie.scan_surge_rules
  (rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
   baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
   min_baseline_turnover,max_data_age_minutes,updated_at,updated_by)
 VALUES(p_rule_id,btrim(p_label),true,'5m',p_window_minutes,'same_slot_daily',NULL,p_baseline_days,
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

INSERT INTO vie.schema_migrations(version) VALUES ('039_volume_profile_baseline_ranges');
