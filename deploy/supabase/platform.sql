-- SPATIUM Supabase platform jobs (production). Applied by .github/workflows/spatium-production-database.yml (operation
-- "roles"), between migration stages, as the database owner. Idempotent: cron.schedule replaces a job of the same name.
-- scripts/release/roles.mjs runs it and accepts only statements of the forms used here.
-- Requires migrations 014 and 016. Uses only Supabase Free features: pg_net and pg_cron, no paid add-on.
\set ON_ERROR_STOP on

CREATE EXTENSION IF NOT EXISTS pg_net;
CREATE EXTENSION IF NOT EXISTS pg_cron;

-- Backstop: every minute, wake the web service only while queued Telegram updates or outbox messages are due.
-- With nothing queued it sends nothing, so it does not keep the free web service awake.
SELECT cron.schedule('spatium-wake-backstop', '* * * * *', $$SELECT vie_app.wake_if_work_due()$$);

-- Retention independent of the web service (hourly).
SELECT cron.schedule('spatium-retention', '23 * * * *', $$SELECT vie_app.retention_prune()$$);

-- Delete individual alert records once their retention period is over (migration 052), every five minutes. Counts are
-- kept. The hourly job above does the same, so retention also holds before this job exists. Skipped until 052 is applied.
SELECT cron.schedule('spatium-alert-expiry', '*/5 * * * *', $$SELECT vie_app.alert_purge()$$)
 WHERE to_regprocedure('vie_app.alert_purge(timestamptz, integer)') IS NOT NULL;

-- Live market scan (migration 016), every 30 seconds: read the pg_net responses, store closed candles, detect
-- volume surges, queue alerts and send the next public market-data requests. It requests nothing for a venue
-- and product without an approved, current rights record, and wakes the web service only when alerts wait.
SELECT cron.schedule('spatium-market-scan', '30 seconds', $$SELECT vie.scan_tick()$$);

-- Prune the scanner's working set (5m bars beyond the retention window, its log, sent alerts) hourly.
SELECT cron.schedule('spatium-market-prune', '37 * * * *', $$SELECT vie.scan_prune()$$);

-- Keep pg_cron's own run history small (the backstop runs 1,440 times a day, the scanner 2,880).
SELECT cron.schedule('spatium-cron-history', '41 4 * * *', $$DELETE FROM cron.job_run_details WHERE end_time < now() - interval '3 days'$$);

-- Report what is scheduled.
SELECT jobname, schedule, active FROM cron.job WHERE jobname LIKE 'spatium-%' ORDER BY jobname;
