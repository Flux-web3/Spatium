-- Migration 021: per-user volume alert preferences are stored in notification_preferences.alerts.volumeTargets.
-- Cooldown keys are isolated by user, venue, product, instrument and scanner window.
-- This changes delivery only; global scanner profiles and alert generation are not mutated.

CREATE TABLE vie_app.user_volume_alert_cooldowns (
  user_id TEXT NOT NULL REFERENCES vie_app.users(user_id) ON DELETE CASCADE,
  venue TEXT NOT NULL CHECK (venue IN ('binance','bybit')),
  product_type TEXT NOT NULL CHECK (product_type IN ('spot','linear_perpetual')),
  symbol TEXT NOT NULL CHECK (symbol ~ '^[A-Z0-9_]{2,20}$'),
  window_minutes INTEGER NOT NULL CHECK (window_minutes BETWEEN 5 AND 1440 AND window_minutes % 5 = 0),
  last_sent_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id,venue,product_type,symbol,window_minutes)
);

CREATE INDEX user_volume_alert_cooldowns_updated_idx
  ON vie_app.user_volume_alert_cooldowns(updated_at);

REVOKE ALL ON vie_app.user_volume_alert_cooldowns FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON vie_app.user_volume_alert_cooldowns TO vie_product_app;

COMMENT ON TABLE vie_app.user_volume_alert_cooldowns IS
  'Per-user volume-alert cooldown state. Never changes global scanner generation; keys isolate each user and instrument/window.';

INSERT INTO vie.schema_migrations(version) VALUES ('021_user_volume_alert_controls');
