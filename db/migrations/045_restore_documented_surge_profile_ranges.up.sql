-- Migration 045: restore the documented 30m/1h/4h/daily volume-alert baseline contract.
-- Migration 036 narrowed the database constraints while the admin handler, integration
-- tests and VIE-010 specification retained the migration-024 7–14/14–30/30–180 day ranges.
-- Preserve owner-adjusted values when they are already inside the documented ranges.
DO $preflight$
BEGIN
  IF (
    SELECT count(*)
      FROM vie.scan_surge_rules
     WHERE rule_id IN ('surge_5m_6h','surge_30m_3d','surge_1h_1_3d','surge_4h_2w','surge_1d_4w')
  ) <> 5 THEN
    RAISE EXCEPTION 'Migration 045 requires all five built-in surge profiles';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM vie.scan_surge_rules
     WHERE (rule_id='surge_30m_3d' AND (baseline_mode<>'same_slot_daily' OR window_minutes<>30))
        OR (rule_id='surge_1h_1_3d' AND (baseline_mode<>'same_slot_daily' OR window_minutes<>60))
        OR (rule_id='surge_4h_2w' AND (baseline_mode<>'same_slot_daily' OR window_minutes<>240))
        OR (rule_id='surge_1d_4w' AND (baseline_mode<>'rolling_daily' OR window_minutes<>1440))
        OR (rule_id='surge_5m_6h' AND (baseline_mode<>'rolling_5m' OR window_minutes<>5))
  ) THEN
    RAISE EXCEPTION 'Migration 045 found a built-in surge profile with an unexpected identity';
  END IF;
END;
$preflight$;

ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_named_profile_bounds;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_profile_valid;

-- Rows last written by migration 036/037 receive the documented defaults.
-- Later owner settings are retained when they already satisfy the documented bounds,
-- and clamped only when they fall outside the supported range.
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days = CASE
         WHEN updated_by IN ('migration_036','migration_037','migration_045_rollback') THEN 7
         ELSE greatest(7, least(14, baseline_lookback_days))
       END,
       min_baseline_samples = CASE
         WHEN updated_by IN ('migration_036','migration_037','migration_045_rollback') THEN 7
         ELSE greatest(7, least(14, baseline_lookback_days))
       END,
       label = '30m vs same UTC slot over 7–14d',
       updated_at = now(),
       updated_by = 'migration_045'
 WHERE rule_id = 'surge_30m_3d';

UPDATE vie.scan_surge_rules
   SET baseline_lookback_days = CASE
         WHEN updated_by IN ('migration_036','migration_037','migration_045_rollback') THEN 14
         ELSE greatest(7, least(14, baseline_lookback_days))
       END,
       min_baseline_samples = CASE
         WHEN updated_by IN ('migration_036','migration_037','migration_045_rollback') THEN 14
         ELSE greatest(7, least(14, baseline_lookback_days))
       END,
       label = '1h vs same UTC hour over 7–14d',
       updated_at = now(),
       updated_by = 'migration_045'
 WHERE rule_id = 'surge_1h_1_3d';

UPDATE vie.scan_surge_rules
   SET baseline_lookback_days = CASE
         WHEN updated_by IN ('migration_036','migration_045_rollback') THEN 30
         ELSE greatest(14, least(30, baseline_lookback_days))
       END,
       min_baseline_samples = CASE
         WHEN updated_by IN ('migration_036','migration_045_rollback') THEN 30
         ELSE greatest(14, least(30, baseline_lookback_days))
       END,
       label = '4h vs same UTC 4h slot over 14–30d',
       updated_at = now(),
       updated_by = 'migration_045'
 WHERE rule_id = 'surge_4h_2w';

UPDATE vie.scan_surge_rules
   SET baseline_lookback_days = CASE
         WHEN updated_by IN ('migration_036','migration_045_rollback') THEN 90
         ELSE greatest(30, least(180, baseline_lookback_days))
       END,
       min_baseline_samples = greatest(
         7,
         ceil(
           CASE
             WHEN updated_by IN ('migration_036','migration_045_rollback') THEN 90
             ELSE greatest(30, least(180, baseline_lookback_days))
           END * 0.75
         )::integer
       ),
       label = '1d vs rolling 30–180d',
       updated_at = now(),
       updated_by = 'migration_045'
 WHERE rule_id = 'surge_1d_4w';

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_profile_valid CHECK (
    (baseline_mode='rolling_5m' AND source_timeframe='5m' AND window_minutes=5
      AND baseline_lookback_minutes BETWEEN 120 AND 720 AND baseline_lookback_minutes%5=0
      AND baseline_lookback_days IS NULL
      AND min_baseline_samples BETWEEN 12 AND baseline_lookback_minutes/5)
    OR
    (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes BETWEEN 30 AND 1435
      AND window_minutes%5=0 AND baseline_lookback_minutes IS NULL
      AND baseline_lookback_days BETWEEN 1 AND 30
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
    OR
    (baseline_mode='rolling_daily' AND source_timeframe='1d' AND window_minutes=1440
      AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 30 AND 180
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
  ) NOT VALID;
ALTER TABLE vie.scan_surge_rules VALIDATE CONSTRAINT scan_surge_rules_profile_valid;

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_named_profile_bounds CHECK (
    (rule_id<>'surge_30m_3d' OR baseline_lookback_days BETWEEN 7 AND 14)
    AND (rule_id<>'surge_1h_1_3d' OR baseline_lookback_days BETWEEN 7 AND 14)
    AND (rule_id<>'surge_4h_2w' OR baseline_lookback_days BETWEEN 14 AND 30)
    AND (rule_id<>'surge_1d_4w' OR baseline_lookback_days BETWEEN 30 AND 180)
  ) NOT VALID;
ALTER TABLE vie.scan_surge_rules VALIDATE CONSTRAINT scan_surge_rules_named_profile_bounds;

-- Keep custom owner-created same-slot profiles aligned with the documented 7–30 day range.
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
  IF p_rule_id IS NULL OR char_length(p_rule_id) NOT BETWEEN 3 AND 40 OR p_rule_id~'[^a-z0-9_]'
     OR p_label IS NULL OR char_length(btrim(p_label)) NOT BETWEEN 3 AND 80
     OR p_window_minutes IS NULL OR p_window_minutes NOT BETWEEN 30 AND 1435 OR p_window_minutes%5<>0
     OR p_baseline_days IS NULL OR p_baseline_days NOT BETWEEN 7 AND 30
     OR p_alert_multiple IS NULL OR p_alert_multiple NOT BETWEEN 1.5 AND 5
     OR p_high_multiple IS DISTINCT FROM 5
     OR p_cooldown_minutes IS NULL OR p_cooldown_minutes NOT BETWEEN 5 AND 10080
     OR p_min_baseline_turnover IS NULL OR p_min_baseline_turnover<=0 THEN
    RAISE EXCEPTION 'invalid custom surge profile: use a 30m+ window and 7–30 day baseline' USING ERRCODE='23514';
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
  '30m/1h and 4h use same-slot 5m-derived daily samples up to 30 days; daily profiles use 30–180 completed daily candles.';
COMMENT ON CONSTRAINT scan_surge_rules_named_profile_bounds ON vie.scan_surge_rules IS
  'Built-in volume-alert profiles: 30m and 1h use 7–14 same-slot days; 4h uses 14–30 days; daily uses 30–180 completed daily candles.';

INSERT INTO vie.schema_migrations(version) VALUES ('045_restore_documented_surge_profile_ranges');
