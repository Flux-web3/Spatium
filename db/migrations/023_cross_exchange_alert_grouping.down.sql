-- Migration 023 rollback.
-- Do not re-enable 5m alerts or restore removed 5m user targets: the product minimum is a deliberate
-- safety/noise policy, not a schema-only toggle. Remove only the new constraint and grouped cooldown
-- markers that the previous per-venue implementation cannot interpret.
-- Keep the 30-minute user-facing alert policy and database guard in place after rollback.
-- A rollback must not make it possible for the previous admin UI or scanner to re-enable 5m alerts.

-- Restore the custom-profile function with the permanent 30-minute minimum when rolling back delivery grouping.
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
  IF p_rule_id IS NULL OR char_length(p_rule_id) NOT BETWEEN 3 AND 40 OR p_rule_id ~ '[^a-z0-9_]' OR p_label IS NULL OR char_length(btrim(p_label)) NOT BETWEEN 3 AND 80
     OR p_window_minutes IS NULL OR p_window_minutes NOT BETWEEN 30 AND 1435 OR p_window_minutes % 5 <> 0
     OR p_baseline_days IS NULL OR p_baseline_days NOT BETWEEN 1 AND 14
     OR p_alert_multiple IS NULL OR p_alert_multiple NOT BETWEEN 1.5 AND 5 OR p_high_multiple IS DISTINCT FROM 5
     OR p_cooldown_minutes NOT BETWEEN 5 AND 10080 OR p_min_baseline_turnover <= 0 THEN
    RAISE EXCEPTION 'invalid custom surge profile: interval must be at least 30 minutes and high severity is fixed at 5x' USING ERRCODE='23514';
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

DELETE FROM vie_app.user_volume_alert_cooldowns WHERE venue NOT IN ('binance','bybit');

ALTER TABLE vie_app.user_volume_alert_cooldowns
  DROP CONSTRAINT IF EXISTS user_volume_alert_cooldowns_venue_format_ck;
ALTER TABLE vie_app.user_volume_alert_cooldowns
  ADD CONSTRAINT user_volume_alert_cooldowns_venue_check
  CHECK (venue IN ('binance','bybit'));

DELETE FROM vie.schema_migrations WHERE version='023_cross_exchange_alert_grouping';
