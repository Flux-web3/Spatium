-- Migration 022: per-user hourly volume-alert budgets and post-hour suppression digests.
-- The cap applies only to Telegram delivery; scanner event generation remains global and append-only.

CREATE TABLE vie_app.user_volume_alert_budget (
  user_id TEXT NOT NULL REFERENCES vie_app.users(user_id) ON DELETE CASCADE,
  hour_bucket TIMESTAMPTZ NOT NULL,
  sent_count INTEGER NOT NULL DEFAULT 0 CHECK (sent_count BETWEEN 0 AND 100),
  suppressed_count INTEGER NOT NULL DEFAULT 0 CHECK (suppressed_count >= 0),
  notice_sent_at TIMESTAMPTZ,
  digest_sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id,hour_bucket)
);

CREATE INDEX user_volume_alert_budget_digest_idx
  ON vie_app.user_volume_alert_budget(hour_bucket)
  WHERE suppressed_count > 0 AND digest_sent_at IS NULL;

REVOKE ALL ON vie_app.user_volume_alert_budget FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON vie_app.user_volume_alert_budget TO vie_product_app;

COMMENT ON TABLE vie_app.user_volume_alert_budget IS
  'Per-user UTC-hour volume alert cap and one post-hour suppression digest. Does not modify scanner-generated events.';

INSERT INTO vie.schema_migrations(version) VALUES ('022_user_volume_alert_budget');
