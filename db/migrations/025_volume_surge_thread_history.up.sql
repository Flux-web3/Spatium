-- Keep recent per-user surge-thread lookups bounded and index-backed.
-- The notification body contains only the venue observations that user was eligible to receive.
CREATE INDEX bot_messages_volume_surge_thread_idx
  ON vie_app.bot_messages (user_id, created_at DESC, message_id DESC)
  WHERE event = 'market.volume_surge'
    AND state IN ('pending', 'sending', 'sent');

INSERT INTO vie.schema_migrations(version) VALUES ('025_volume_surge_thread_history');
