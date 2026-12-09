-- Seed a legacy saved 5m target so migration 023 proves it removes it without changing other targets.
INSERT INTO vie_app.users(user_id,display_name)
VALUES ('usr_000000000000000000000023','Migration 023 preference fixture')
ON CONFLICT (user_id) DO NOTHING;

INSERT INTO vie_app.notification_preferences(user_id,alerts,display)
VALUES (
  'usr_000000000000000000000023',
  '{"signalLifecycle":true,"reports":true,"volumeSurges":true,"watchlistOnly":false,"quietHoursUtc":null,"volumeTargets":[{"windowMinutes":5,"enabled":true,"minMultiple":3,"minTurnoverUsdt":0,"minBaselineSamples":12,"scope":"all","cooldownMinutes":30},{"windowMinutes":30,"enabled":true,"minMultiple":3,"minTurnoverUsdt":0,"minBaselineSamples":3,"scope":"all","cooldownMinutes":120}],"maxVolumeAlertsPerHour":20}'::jsonb,
  '{"timezone":"UTC","compact":false}'::jsonb
)
ON CONFLICT (user_id) DO UPDATE SET alerts=EXCLUDED.alerts,display=EXCLUDED.display;

INSERT INTO vie_app.user_volume_alert_cooldowns(user_id,venue,product_type,symbol,window_minutes,last_sent_at,updated_at)
VALUES ('usr_000000000000000000000023','binance','spot','BTCUSDT',60,now(),now())
ON CONFLICT DO NOTHING;
INSERT INTO vie_app.user_volume_alert_cooldowns(user_id,venue,product_type,symbol,window_minutes,last_sent_at,updated_at)
VALUES ('usr_000000000000000000000023','bybit','spot','BTCUSDT',5,now(),now())
ON CONFLICT DO NOTHING;
