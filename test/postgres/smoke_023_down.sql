-- Migration 023 rollback smoke: removed 5m alerts remain disabled and grouped cooldown keys are cleaned.
\\set ON_ERROR_STOP on
DO $$
BEGIN
  BEGIN
    PERFORM vie_app.scan_create_surge_rule('surge_bad_high_023_down','2h invalid high threshold',
      120,7,3,4,120,5000,'smoke_023_down');
    RAISE EXCEPTION 'rollback custom profile function weakened the fixed 5x high boundary';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  IF EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE window_minutes < 30 AND enabled) THEN
    RAISE EXCEPTION 'rollback re-enabled a sub-30m alert';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid='vie.scan_surge_rules'::regclass
       AND conname='scan_surge_rules_min_alert_window_ck'
  ) THEN
    RAISE EXCEPTION 'rollback removed the permanent 30m alert minimum constraint';
  END IF;
  BEGIN
    UPDATE vie.scan_surge_rules SET enabled=true WHERE window_minutes < 30;
    RAISE EXCEPTION 'rollback allowed a sub-30m scanner alert to be re-enabled';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  IF EXISTS (SELECT 1 FROM vie_app.user_volume_alert_cooldowns WHERE venue='all_exchanges') THEN
    RAISE EXCEPTION 'rollback left grouped cooldown keys for the old per-venue code';
  END IF;

  BEGIN
    PERFORM vie_app.scan_create_surge_rule('smoke_15m_023_down','Invalid 15m profile',15,3,3,5,30,1000,'smoke_023_down');
    RAISE EXCEPTION 'rollback made a sub-30m custom profile possible';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO vie_app.user_volume_alert_cooldowns
      (user_id,venue,product_type,symbol,window_minutes,last_sent_at,updated_at)
    VALUES ('usr_000000000000000000000023','binance','spot','ETHUSDT',5,now(),now());
    RAISE EXCEPTION 'rollback made a sub-30m user cooldown possible';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    UPDATE vie_app.notification_preferences
       SET alerts=jsonb_set(alerts,'{volumeTargets}',
         (alerts->'volumeTargets') || '[{\"windowMinutes\":5,\"enabled\":true}]'::jsonb)
     WHERE user_id='usr_000000000000000000000023';
    RAISE EXCEPTION 'rollback made a sub-30m user preference possible';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    PERFORM vie_app.scan_create_surge_rule('rollback_15m_test','Rejected 15m rollback rule',15,3,3,5,120,25000,'migration_023_down_smoke');
    RAISE EXCEPTION 'rollback allowed a custom interval below 30 minutes';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$$;
