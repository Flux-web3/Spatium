-- Reverse migration 014 (disposable databases only). On Supabase, unschedule the pg_cron jobs first
-- (deploy/supabase/platform.sql lists them).
DROP FUNCTION public.spatium_telegram_intake(TEXT, JSONB);
DROP FUNCTION vie_app.retention_prune();
DROP FUNCTION vie_app.wake_if_work_due();
DROP FUNCTION vie_app.due_work();
DROP FUNCTION vie_app.intake_telegram_update(TEXT, JSONB);
DROP FUNCTION vie_app.request_wake(TEXT, INTEGER);
DROP TABLE vie_app.runtime_settings;
NOTIFY pgrst, 'reload schema';
DELETE FROM vie.schema_migrations WHERE version = '014_spatium_free_tier';
