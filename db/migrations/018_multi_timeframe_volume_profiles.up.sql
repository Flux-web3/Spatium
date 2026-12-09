-- Migration 018: five concurrent, configurable volume-surge profiles.
-- All comparisons use completed 5m/daily candles and keep each venue/product series isolated.
-- 1h uses 1-3 historical daily slots; 4h uses 7-14 historical daily slots.

-- Use PostgreSQL's generated names for the two original migration-017 checks.
-- pg_get_constraintdef normalizes IN clauses, so textual constraint matching is not reliable.
-- Drop the original generated CHECK names from migration 017. The composite rule check
-- was generated as scan_surge_rules_check1, not scan_surge_rules_check.
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_check1;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_window_minutes_check;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_window_minutes_ck;

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_window_minutes_ck
  CHECK (window_minutes BETWEEN 5 AND 1440 AND window_minutes % 5 = 0);

-- The first market-universe pass backfills 15 days + the legacy 1h window of closed 5m bars.
-- The 14-day same-slot 4h baseline needs 16 days of retention to preserve that initial range safely.
ALTER TABLE vie.scan_settings DROP CONSTRAINT IF EXISTS scan_settings_bar_retention_days_check;
ALTER TABLE vie.scan_settings DROP CONSTRAINT IF EXISTS scan_settings_baseline_days_check;
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_bar_retention_days_ck CHECK (bar_retention_days BETWEEN 4 AND 18);
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_baseline_days_ck CHECK (baseline_days BETWEEN 3 AND 90);
UPDATE vie.scan_settings
   SET baseline_days=14,bar_retention_days=16,updated_at=now(),updated_by='migration_018';

-- Bring the legacy hourly row into the new valid 1–3 day range before adding the stricter check.
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=3,min_baseline_samples=3,label='1h vs same UTC hour over 1–3d',
       updated_at=now(),updated_by='migration_018'
 WHERE rule_id='surge_1h_7d';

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

-- Replace the old 1h/7d profile without losing its per-market evaluation cursor.
INSERT INTO vie.scan_surge_rules
  (rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
   baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
   min_baseline_turnover,max_data_age_minutes,updated_at,updated_by)
SELECT 'surge_1h_1_3d','1h vs same UTC hour over 1–3d',enabled,source_timeframe,window_minutes,
       baseline_mode,baseline_lookback_minutes,3,3,alert_multiple,high_multiple,cooldown_minutes,
       min_baseline_turnover,max_data_age_minutes,now(),'migration_018'
  FROM vie.scan_surge_rules WHERE rule_id='surge_1h_7d'
ON CONFLICT (rule_id) DO NOTHING;

INSERT INTO vie.scan_surge_rule_state
  (market_id,rule_id,last_window_end,last_eval_status,updated_at)
SELECT market_id,'surge_1h_1_3d',last_window_end,last_eval_status,updated_at
  FROM vie.scan_surge_rule_state WHERE rule_id='surge_1h_7d'
ON CONFLICT (market_id,rule_id) DO UPDATE
  SET last_window_end=greatest(vie.scan_surge_rule_state.last_window_end,EXCLUDED.last_window_end),
      last_eval_status=EXCLUDED.last_eval_status,updated_at=greatest(vie.scan_surge_rule_state.updated_at,EXCLUDED.updated_at);

DELETE FROM vie.scan_surge_rule_state WHERE rule_id='surge_1h_7d';
DELETE FROM vie.scan_surge_rules WHERE rule_id='surge_1h_7d';

UPDATE vie.scan_surge_rules
   SET label='5m vs rolling 2–12h',updated_at=now(),updated_by='migration_018'
 WHERE rule_id='surge_5m_6h';
UPDATE vie.scan_surge_rules
   SET label='30m vs same UTC slot over 1–3d',updated_at=now(),updated_by='migration_018'
 WHERE rule_id='surge_30m_3d';
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=90,min_baseline_samples=90,
       label='1d vs previous 1w–3mo',updated_at=now(),updated_by='migration_018'
 WHERE rule_id='surge_1d_4w';

INSERT INTO vie.scan_surge_rules
  (rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
   baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
   min_baseline_turnover,max_data_age_minutes,updated_by)
VALUES
  ('surge_4h_2w','4h vs same UTC 4h slot over 4d–2w',true,'5m',240,'same_slot_daily',
   NULL,14,14,3,5,480,25000,15,'migration_018')
ON CONFLICT (rule_id) DO NOTHING;

-- Recreate the admin view so the new 4h profile is immediately visible.
CREATE OR REPLACE VIEW vie_app.v_scan_surge_rules AS
SELECT rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
       baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
       min_baseline_turnover,max_data_age_minutes,updated_at,updated_by
  FROM vie.scan_surge_rules
 ORDER BY window_minutes,rule_id;
REVOKE ALL ON vie_app.v_scan_surge_rules FROM PUBLIC;
GRANT SELECT ON vie_app.v_scan_surge_rules TO vie_product_app;

-- Owner-only admin entry point for adding additional five-minute-aligned surge slots.
-- Intraday custom slots compare the same UTC interval against 1–14 previous days.
CREATE FUNCTION vie_app.scan_create_surge_rule(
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
  IF p_rule_id IS NULL OR char_length(p_rule_id) NOT BETWEEN 3 AND 40 OR p_rule_id ~ '[^a-z0-9_]' OR p_label IS NULL OR char_length(btrim(p_label)) NOT BETWEEN 3 AND 80
     OR p_window_minutes IS NULL OR p_window_minutes NOT BETWEEN 10 AND 1435 OR p_window_minutes % 5 <> 0
     OR p_baseline_days IS NULL OR p_baseline_days NOT BETWEEN 1 AND 14
     OR p_alert_multiple NOT BETWEEN 1.5 AND 100 OR p_high_multiple NOT BETWEEN p_alert_multiple AND 100
     OR p_cooldown_minutes NOT BETWEEN 5 AND 10080 OR p_min_baseline_turnover <= 0 THEN
    RAISE EXCEPTION 'invalid custom surge profile' USING ERRCODE='23514';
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

INSERT INTO vie.schema_migrations(version) VALUES ('018_multi_timeframe_volume_profiles');

     OR p_label IS NULL OR char_length(btrim(p_label)) NOT BETWEEN 3 AND 80
     OR p_window_minutes IS NULL OR p_window_minutes NOT BETWEEN 10 AND 1435 OR p_window_minutes % 5 <> 0
     OR p_baseline_days IS NULL OR p_baseline_days NOT BETWEEN 1 AND 14
     OR p_alert_multiple NOT BETWEEN 1.5 AND 100 OR p_high_multiple NOT BETWEEN p_alert_multiple AND 100
     OR p_cooldown_minutes NOT BETWEEN 5 AND 10080 OR p_min_baseline_turnover <= 0 THEN
    RAISE EXCEPTION 'invalid custom surge profile' USING ERRCODE='23514';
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

INSERT INTO vie.schema_migrations(version) VALUES ('018_multi_timeframe_volume_profiles');
