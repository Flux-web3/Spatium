DROP INDEX IF EXISTS vie_app.bot_messages_volume_surge_thread_idx;

DELETE FROM vie.schema_migrations WHERE version='025_volume_surge_thread_history';
