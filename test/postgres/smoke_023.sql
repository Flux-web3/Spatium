-- Migration 023 smoke: no sub-30m user-facing alerts; grouped cooldown supports generic venues.
\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE v_targets jsonb; v_venues integer;
BEGIN
  IF EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE window_minutes < 30 AND enabled) THEN
    RAISE EXCEPTION 'a sub-30m scanner alert profile remains enabled';
  END IF;

  SELECT alerts->'volumeTargets' INTO v_targets
    FROM vie_app.notification_preferences
   WHERE user_id='usr_000000000000000000000023';
  IF v_targets IS NULL OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_targets) t
     WHERE (t->>'windowMinutes')::integer < 30
  ) THEN
    RAISE EXCEPTION 'migration 023 did not remove legacy sub-30m user targets';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_targets) t WHERE (t->>'windowMinutes')::integer=30) THEN
    RAISE EXCEPTION 'migration 023 removed an unrelated 30m target';
  END IF;
  IF EXISTS (
    SELECT 1 FROM vie_app.user_volume_alert_cooldowns
     WHERE user_id='usr_000000000000000000000023' AND window_minutes < 30
  ) THEN
    RAISE EXCEPTION 'legacy sub-30m user cooldown rows were not removed';
  END IF;

  BEGIN
    INSERT INTO vie_app.user_volume_alert_cooldowns
      (user_id,venue,product_type,symbol,window_minutes,last_sent_at,updated_at)
    VALUES ('usr_000000000000000000000023','binance','spot','ETHUSDT',5,now(),now());
    RAISE EXCEPTION 'sub-30m user cooldown row was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    UPDATE vie_app.notification_preferences
       SET alerts=jsonb_set(alerts,'{volumeTargets}',
         (alerts->'volumeTargets') || '[{"windowMinutes":5,"enabled":true}]'::jsonb)
     WHERE user_id='usr_000000000000000000000023';
    RAISE EXCEPTION 'sub-30m user preference was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    UPDATE vie.scan_surge_rules SET enabled=true WHERE window_minutes < 30;
    RAISE EXCEPTION 'sub-30m scanner alert profile was re-enabled';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    PERFORM vie_app.scan_create_surge_rule('smoke_15m_023','Invalid 15m profile',15,3,3,5,30,1000,'smoke_023');
    RAISE EXCEPTION 'custom 15m profile was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  PERFORM vie_app.scan_create_surge_rule('smoke_30m_023','Valid 30m profile',30,3,3,5,30,1000,'smoke_023');
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='smoke_30m_023' AND window_minutes=30 AND enabled) THEN
    RAISE EXCEPTION 'valid 30m custom profile was not created';
  END IF;

  BEGIN
    PERFORM vie_app.scan_create_surge_rule('custom_15m_test','Rejected 15m rule',15,3,3,5,120,25000,'migration_023_smoke');
    RAISE EXCEPTION 'custom profile below 30m was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  PERFORM vie_app.scan_create_surge_rule('custom_30m_test','Accepted 30m rule',30,3,3,5,120,25000,'migration_023_smoke');
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='custom_30m_test' AND enabled AND window_minutes=30) THEN
    RAISE EXCEPTION 'custom 30m profile was not created';
  END IF;

  INSERT INTO vie_app.user_volume_alert_cooldowns
    (user_id,venue,product_type,symbol,window_minutes,last_sent_at,updated_at)
  VALUES
    ('usr_000000000000000000000023','all_exchanges','spot','BTCUSDT',60,now(),now());
  SELECT count(*) INTO v_venues FROM vie_app.user_volume_alert_cooldowns
   WHERE user_id='usr_000000000000000000000023' AND venue IN ('binance','all_exchanges');
  IF v_venues<>2 THEN RAISE EXCEPTION 'cross-exchange shared cooldown key was not accepted'; END IF;
END
$$;
ROLLBACK;
