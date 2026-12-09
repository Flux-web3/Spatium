-- Migration 020 smoke: cooldowns are isolated by user, venue, product and scanner window.
\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE v_count INTEGER;
BEGIN
  INSERT INTO vie_app.users(user_id,display_name) VALUES
    ('usr_000000000000000000000001','Cooldown fixture A'),
    ('usr_000000000000000000000002','Cooldown fixture B');
  INSERT INTO vie_app.user_volume_alert_cooldowns
    (user_id,venue,product_type,symbol,window_minutes,last_sent_at,updated_at)
  VALUES
    ('usr_000000000000000000000001','binance','spot','BTCUSDT',60,now(),now()),
    ('usr_000000000000000000000002','binance','spot','BTCUSDT',60,now(),now()),
    ('usr_000000000000000000000001','bybit','linear_perpetual','BTCUSDT',60,now(),now()),
    ('usr_000000000000000000000001','binance','spot','BTCUSDT',240,now(),now());
  SELECT count(*) INTO v_count FROM vie_app.user_volume_alert_cooldowns;
  IF v_count<>4 THEN RAISE EXCEPTION 'cooldown keys were not isolated across users/markets/windows'; END IF;
  IF NOT has_table_privilege('vie_product_app','vie_app.user_volume_alert_cooldowns','SELECT')
     OR NOT has_table_privilege('vie_product_app','vie_app.user_volume_alert_cooldowns','INSERT')
     OR NOT has_table_privilege('vie_product_app','vie_app.user_volume_alert_cooldowns','UPDATE') THEN
    RAISE EXCEPTION 'product role lacks required cooldown access';
  END IF;
  BEGIN
    INSERT INTO vie_app.user_volume_alert_cooldowns
      (user_id,venue,product_type,symbol,window_minutes,last_sent_at,updated_at)
    VALUES ('usr_000000000000000000000001','binance','spot','BTCUSDT',7,now(),now());
    RAISE EXCEPTION 'invalid non-five-minute cooldown window was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$$;
ROLLBACK;
