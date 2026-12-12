-- Migration 045 rollback: restore the narrowed migration-036 profile contract.
-- Do not silently overwrite settings changed after migration 045.
DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM vie.scan_surge_rules
     WHERE rule_id IN ('surge_30m_3d','surge_1h_1_3d','surge_4h_2w','surge_1d_4w')
       AND updated_by <> 'migration_045'
  ) THEN
    RAISE EXCEPTION 'Cannot roll back migration 045 after an owner changed a built-in surge profile; reconcile settings first';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM vie.scan_surge_rules
     WHERE rule_id NOT IN ('surge_5m_6h','surge_30m_3d','surge_1h_1_3d','surge_4h_2w','surge_1d_4w')
       AND baseline_mode='same_slot_daily'
       AND baseline_lookback_days > 14
  ) THEN
    RAISE EXCEPTION 'Cannot roll back migration 045 while custom surge profiles use more than 14 baseline days';
  END IF;
END;
$preflight$;

ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_named_profile_bounds;
ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT IF EXISTS scan_surge_rules_profile_valid;

UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=3,min_baseline_samples=3,
       label='30m vs same UTC slot over 1–3d',
       updated_at=now(),updated_by='migration_045_rollback'
 WHERE rule_id='surge_30m_3d';
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=3,min_baseline_samples=3,
       label='1h vs same UTC hour over 1–3d',
       updated_at=now(),updated_by='migration_045_rollback'
 WHERE rule_id='surge_1h_1_3d';
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=14,min_baseline_samples=14,
       label='4h vs same UTC 4h slot over 4–14d',
       updated_at=now(),updated_by='migration_045_rollback'
 WHERE rule_id='surge_4h_2w';
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=90,min_baseline_samples=68,
       label='1d vs rolling 7–90d',
       updated_at=now(),updated_by='migration_045_rollback'
 WHERE rule_id='surge_1d_4w';

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_profile_valid CHECK (
    (baseline_mode='rolling_5m' AND source_timeframe='5m' AND window_minutes=5
      AND baseline_lookback_minutes BETWEEN 120 AND 720 AND baseline_lookback_minutes%5=0
      AND baseline_lookback_days IS NULL
      AND min_baseline_samples BETWEEN 12 AND baseline_lookback_minutes/5)
    OR
    (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes BETWEEN 30 AND 1435
      AND window_minutes%5=0 AND baseline_lookback_minutes IS NULL
      AND baseline_lookback_days BETWEEN 1 AND 14
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
    OR
    (baseline_mode='rolling_daily' AND source_timeframe='1d' AND window_minutes=1440
      AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 7 AND 90
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
  );
ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_named_profile_bounds CHECK (
    (rule_id<>'surge_30m_3d' OR baseline_lookback_days BETWEEN 1 AND 3)
    AND (rule_id<>'surge_1h_1_3d' OR baseline_lookback_days BETWEEN 1 AND 3)
    AND (rule_id<>'surge_4h_2w' OR baseline_lookback_days BETWEEN 4 AND 14)
    AND (rule_id<>'surge_1d_4w' OR baseline_lookback_days BETWEEN 7 AND 90)
  );

CREATE OR REPLACE FUNCTION vie_app.scan_create_surge_rule(
 p_rule_id TEXT,p_label TEXT,p_window_minutes INTEGER,p_baseline_days INTEGER,
 p_alert_multiple NUMERIC,p_high_multiple NUMERIC,p_cooldown_minutes INTEGER,
 p_min_baseline_turnover NUMERIC,p_actor TEXT
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $create_surge$
DECLARE r vie.scan_surge_rules;
BEGIN
 IF p_actor IS NULL OR char_length(p_actor) NOT BETWEEN 1 AND 128 THEN RAISE EXCEPTION 'actor required' USING ERRCODE='22023'; END IF;
 IF p_rule_id IS NULL OR char_length(p_rule_id) NOT BETWEEN 3 AND 40 OR p_rule_id~'[^a-z0-9_]'
  OR p_label IS NULL OR char_length(btrim(p_label)) NOT BETWEEN 3 AND 80
  OR p_window_minutes IS NULL OR p_window_minutes NOT BETWEEN 30 AND 1435 OR p_window_minutes%5<>0
  OR p_baseline_days IS NULL OR p_baseline_days NOT BETWEEN 1 AND 14
  OR p_alert_multiple IS NULL OR p_alert_multiple NOT BETWEEN 1.5 AND 5
  OR p_high_multiple IS DISTINCT FROM 5
  OR p_cooldown_minutes IS NULL OR p_cooldown_minutes NOT BETWEEN 5 AND 10080
  OR p_min_baseline_turnover IS NULL OR p_min_baseline_turnover<=0 THEN
  RAISE EXCEPTION 'invalid custom surge profile: use a 30m+ window and a 1–14 day same-slot baseline' USING ERRCODE='23514';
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

DELETE FROM vie.schema_migrations WHERE version='045_restore_documented_surge_profile_ranges';
