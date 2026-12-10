-- Persist an all-exchanges cooldown row after migration 023 and before its rollback test.
INSERT INTO vie_app.user_volume_alert_cooldowns
  (user_id,venue,product_type,symbol,window_minutes,last_sent_at,updated_at)
VALUES ('usr_000000000000000000000023','all_exchanges','spot','ETHUSDT',60,now(),now())
ON CONFLICT DO NOTHING;
