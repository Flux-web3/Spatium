-- Migration 023: remove 5-minute user-facing surge alerts and enable venue-independent grouping cooldowns.
-- Five-minute source candles remain available for building 30m/1h/4h profiles.
-- The global scanner continues to record venue-specific events; only alert emission starts at 30m.

UPDATE vie.scan_surge_rules
   SET enabled=false, updated_at=now(), updated_by='migration_023'
 WHERE window_minutes < 30 AND enabled=true;

ALTER TABLE vie.scan_surge_rules
  DROP CONSTRAINT IF EXISTS scan_surge_rules_min_alert_window_ck;
ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_min_alert_window_ck
  CHECK (window_minutes >= 30 OR enabled=false);

-- Existing saved user rules may contain the legacy 5m target. Remove it while preserving all other
-- user thresholds, custom scanner slots, quiet hours and notification preferences. Malformed window
-- fields are treated as excluded rather than cast unsafely.
UPDATE vie_app.notification_preferences AS np
   SET alerts=jsonb_set(
     np.alerts,
     '{volumeTargets}',
     COALESCE((
       SELECT jsonb_agg(t.target ORDER BY t.ordinal)
         FROM jsonb_array_elements(np.alerts->'volumeTargets') WITH ORDINALITY AS t(target,ordinal)
        WHERE CASE
                WHEN jsonb_typeof(t.target)='object'
                 AND COALESCE(t.target->>'windowMinutes','') ~ '^[0-9]{1,4}$'
                THEN (t.target->>'windowMinutes')::integer
                ELSE 0
              END >= 30
     ), '[]'::jsonb),
     true
   ),
   updated_at=now()
 WHERE jsonb_typeof(np.alerts->'volumeTargets')='array'
   AND EXISTS (
     SELECT 1
       FROM jsonb_array_elements(np.alerts->'volumeTargets') AS t(target)
      WHERE CASE
              WHEN jsonb_typeof(t.target)='object'
               AND COALESCE(t.target->>'windowMinutes','') ~ '^[0-9]{1,4}-- Custom scanner profiles also enforce the product minimum in their own validation path.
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
     OR p_alert_multiple IS NULL OR p_alert_multiple NOT BETWEEN 1.5 AND 100
     OR p_high_multiple IS NULL OR p_high_multiple NOT BETWEEN p_alert_multiple AND 100
     OR p_cooldown_minutes IS NULL OR p_cooldown_minutes NOT BETWEEN 5 AND 10080
     OR p_min_baseline_turnover IS NULL OR p_min_baseline_turnover <= 0 THEN
    RAISE EXCEPTION 'invalid custom surge profile: interval must be at least 30 minutes' USING ERRCODE='23514';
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

-- Discard obsolete user cooldown rows belonging to the removed sub-30m alert interval.
DELETE FROM vie_app.user_volume_alert_cooldowns WHERE window_minutes < 30;

ALTER TABLE vie_app.user_volume_alert_cooldowns
  DROP CONSTRAINT IF EXISTS user_volume_alert_cooldowns_window_min_ck;
ALTER TABLE vie_app.user_volume_alert_cooldowns
  ADD CONSTRAINT user_volume_alert_cooldowns_window_min_ck
  CHECK (window_minutes >= 30);

-- Enforce the 30-minute floor on persisted user preference payloads as a database invariant as well.
CREATE OR REPLACE FUNCTION vie_app.volume_alert_targets_min_30(p_alerts JSONB)
RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path=pg_catalog,pg_temp AS $volume_targets$
  SELECT CASE
    WHEN NOT (p_alerts ? 'volumeTargets') THEN TRUE
    WHEN jsonb_typeof(p_alerts->'volumeTargets') IS DISTINCT FROM 'array' THEN FALSE
    ELSE NOT EXISTS (
      SELECT 1
        FROM jsonb_array_elements(p_alerts->'volumeTargets') AS t(target)
       WHERE CASE
               WHEN jsonb_typeof(t.target)='object'
                AND COALESCE(t.target->>'windowMinutes','') ~ '^[0-9]{1,4}$'
               THEN (t.target->>'windowMinutes')::integer
               ELSE 0
             END < 30
    )
  END;
$volume_targets$;
REVOKE ALL ON FUNCTION vie_app.volume_alert_targets_min_30(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vie_app.volume_alert_targets_min_30(JSONB) TO vie_product_app;

ALTER TABLE vie_app.notification_preferences
  DROP CONSTRAINT IF EXISTS notification_preferences_volume_targets_min_30_ck;
ALTER TABLE vie_app.notification_preferences
  ADD CONSTRAINT notification_preferences_volume_targets_min_30_ck
  CHECK (vie_app.volume_alert_targets_min_30(alerts));

-- A grouped alert has one per-user cooldown shared across every exchange, including future venues.
-- Use a generic venue-key format rather than a hard-coded exchange allow-list.
ALTER TABLE vie_app.user_volume_alert_cooldowns
  DROP CONSTRAINT IF EXISTS user_volume_alert_cooldowns_venue_check;
ALTER TABLE vie_app.user_volume_alert_cooldowns
  ADD CONSTRAINT user_volume_alert_cooldowns_venue_format_ck
  CHECK (venue ~ '^[a-z][a-z0-9_-]{1,31}$');

COMMENT ON CONSTRAINT scan_surge_rules_min_alert_window_ck ON vie.scan_surge_rules IS
  'User-facing surge alerts start at 30 minutes; shorter scanner intervals may remain only as disabled historical rows.';
COMMENT ON CONSTRAINT user_volume_alert_cooldowns_window_min_ck ON vie_app.user_volume_alert_cooldowns IS
  'User volume cooldowns are permitted only for user-facing alert intervals of at least 30 minutes.';
COMMENT ON CONSTRAINT notification_preferences_volume_targets_min_30_ck ON vie_app.notification_preferences IS
  'Persisted user volume alert targets must use intervals of at least 30 minutes.';
COMMENT ON CONSTRAINT user_volume_alert_cooldowns_venue_format_ck ON vie_app.user_volume_alert_cooldowns IS
  'Accepts exchange venue identifiers and the reserved all_exchanges key for cross-venue notification cooldowns.';

INSERT INTO vie.schema_migrations(version) VALUES ('023_cross_exchange_alert_grouping');

              THEN (t.target->>'windowMinutes')::integer
              ELSE 0
            END < 30
   );

-- A present but non-array legacy value is corrupt preference data; normalize it to an empty
-- array so the product layer can safely complete the four supported defaults.
UPDATE vie_app.notification_preferences AS np
   SET alerts=jsonb_set(np.alerts,'{volumeTargets}','[]'::jsonb,true),
       updated_at=now()
 WHERE np.alerts ? 'volumeTargets'
   AND jsonb_typeof(np.alerts->'volumeTargets') IS DISTINCT FROM 'array';

-- Custom scanner profiles also enforce the product minimum in their own validation path.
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
     OR p_alert_multiple IS NULL OR p_alert_multiple NOT BETWEEN 1.5 AND 100
     OR p_high_multiple IS NULL OR p_high_multiple NOT BETWEEN p_alert_multiple AND 100
     OR p_cooldown_minutes IS NULL OR p_cooldown_minutes NOT BETWEEN 5 AND 10080
     OR p_min_baseline_turnover IS NULL OR p_min_baseline_turnover <= 0 THEN
    RAISE EXCEPTION 'invalid custom surge profile: interval must be at least 30 minutes' USING ERRCODE='23514';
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

-- Discard obsolete user cooldown rows belonging to the removed sub-30m alert interval.
DELETE FROM vie_app.user_volume_alert_cooldowns WHERE window_minutes < 30;

ALTER TABLE vie_app.user_volume_alert_cooldowns
  DROP CONSTRAINT IF EXISTS user_volume_alert_cooldowns_window_min_ck;
ALTER TABLE vie_app.user_volume_alert_cooldowns
  ADD CONSTRAINT user_volume_alert_cooldowns_window_min_ck
  CHECK (window_minutes >= 30);

-- Enforce the 30-minute floor on persisted user preference payloads as a database invariant as well.
CREATE OR REPLACE FUNCTION vie_app.volume_alert_targets_min_30(p_alerts JSONB)
RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path=pg_catalog,pg_temp AS $volume_targets$
  SELECT CASE
    WHEN jsonb_typeof(p_alerts->'volumeTargets') IS DISTINCT FROM 'array' THEN TRUE
    ELSE NOT EXISTS (
      SELECT 1
        FROM jsonb_array_elements(p_alerts->'volumeTargets') AS t(target)
       WHERE CASE
               WHEN jsonb_typeof(t.target)='object'
                AND COALESCE(t.target->>'windowMinutes','') ~ '^[0-9]{1,4}$'
               THEN (t.target->>'windowMinutes')::integer
               ELSE 0
             END < 30
    )
  END;
$volume_targets$;
REVOKE ALL ON FUNCTION vie_app.volume_alert_targets_min_30(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vie_app.volume_alert_targets_min_30(JSONB) TO vie_product_app;

ALTER TABLE vie_app.notification_preferences
  DROP CONSTRAINT IF EXISTS notification_preferences_volume_targets_min_30_ck;
ALTER TABLE vie_app.notification_preferences
  ADD CONSTRAINT notification_preferences_volume_targets_min_30_ck
  CHECK (vie_app.volume_alert_targets_min_30(alerts));

-- A grouped alert has one per-user cooldown shared across every exchange, including future venues.
-- Use a generic venue-key format rather than a hard-coded exchange allow-list.
ALTER TABLE vie_app.user_volume_alert_cooldowns
  DROP CONSTRAINT IF EXISTS user_volume_alert_cooldowns_venue_check;
ALTER TABLE vie_app.user_volume_alert_cooldowns
  ADD CONSTRAINT user_volume_alert_cooldowns_venue_format_ck
  CHECK (venue ~ '^[a-z][a-z0-9_-]{1,31}$');

COMMENT ON CONSTRAINT scan_surge_rules_min_alert_window_ck ON vie.scan_surge_rules IS
  'User-facing surge alerts start at 30 minutes; shorter scanner intervals may remain only as disabled historical rows.';
COMMENT ON CONSTRAINT user_volume_alert_cooldowns_window_min_ck ON vie_app.user_volume_alert_cooldowns IS
  'User volume cooldowns are permitted only for user-facing alert intervals of at least 30 minutes.';
COMMENT ON CONSTRAINT notification_preferences_volume_targets_min_30_ck ON vie_app.notification_preferences IS
  'Persisted user volume alert targets must use intervals of at least 30 minutes.';
COMMENT ON CONSTRAINT user_volume_alert_cooldowns_venue_format_ck ON vie_app.user_volume_alert_cooldowns IS
  'Accepts exchange venue identifiers and the reserved all_exchanges key for cross-venue notification cooldowns.';

INSERT INTO vie.schema_migrations(version) VALUES ('023_cross_exchange_alert_grouping');
