-- Migration 022 smoke: per-user UTC-hour budgets enforce bounds and support digest state.
\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE v_count INTEGER;
BEGIN
  INSERT INTO vie_app.users(user_id,display_name) VALUES
    ('usr_000000000000000000000011','Budget fixture A'),
    ('usr_000000000000000000000012','Budget fixture B');
  INSERT INTO vie_app.user_volume_alert_budget
    (user_id,hour_bucket,sent_count,suppressed_count,created_at,updated_at)
  VALUES
    ('usr_000000000000000000000011',date_trunc('hour',now()),3,2,now(),now()),
    ('usr_000000000000000000000012',date_trunc('hour',now()),3,2,now(),now());
  SELECT count(*) INTO v_count FROM vie_app.user_volume_alert_budget;
  IF v_count<>2 THEN RAISE EXCEPTION 'hourly budgets are not isolated by user'; END IF;
  IF NOT has_table_privilege('vie_product_app','vie_app.user_volume_alert_budget','SELECT')
     OR NOT has_table_privilege('vie_product_app','vie_app.user_volume_alert_budget','INSERT')
     OR NOT has_table_privilege('vie_product_app','vie_app.user_volume_alert_budget','UPDATE') THEN
    RAISE EXCEPTION 'product role lacks required budget access';
  END IF;
  BEGIN
    INSERT INTO vie_app.user_volume_alert_budget
      (user_id,hour_bucket,sent_count,suppressed_count,created_at,updated_at)
    VALUES ('usr_000000000000000000000011',date_trunc('hour',now())+interval '1 hour',101,0,now(),now());
    RAISE EXCEPTION 'hourly alert budget accepted more than 100 alerts';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO vie_app.user_volume_alert_budget
      (user_id,hour_bucket,sent_count,suppressed_count,created_at,updated_at)
    VALUES ('usr_000000000000000000000011',date_trunc('hour',now())+interval '2 hours',0,-1,now(),now());
    RAISE EXCEPTION 'negative suppressed count was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$$;
ROLLBACK;
