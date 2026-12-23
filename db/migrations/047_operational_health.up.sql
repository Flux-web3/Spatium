-- 047: one read-only operational health report for SPATIUM production.
--
-- Render Free has no background workers and GitHub Actions can be unavailable (billing), so health
-- must be readable from the database itself: by an operator (psql / Supabase SQL editor / the
-- `ops:health` command) or by any process holding vie_engine. Thresholds are arguments with
-- engineering defaults; none is owner-approved, and the report says so.
--
-- SECURITY INVOKER: it reads only what the caller may read. Sections the caller cannot read
-- (cron.*, vie_app.*) are reported as "not_visible", never guessed. No row is written.

CREATE FUNCTION vie.operational_health(
  p_market_stale_minutes INTEGER DEFAULT 20,
  p_ingest_error_max_per_hour INTEGER DEFAULT 30,
  p_engine_max_age_hours INTEGER DEFAULT 26,
  p_backup_max_age_hours INTEGER DEFAULT 26,
  p_storage_warn_ratio NUMERIC DEFAULT 0.8,
  p_quota_bytes BIGINT DEFAULT 500 * 1024 * 1024
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_market jsonb; v_stale INTEGER; v_active INTEGER;
  v_err INTEGER; v_warn INTEGER; v_stuck INTEGER;
  v_engine TIMESTAMPTZ; v_backup TIMESTAMPTZ; v_restore TEXT;
  v_size BIGINT;
  v_cron jsonb := jsonb_build_object('status', 'not_visible');
  v_tg jsonb := jsonb_build_object('status', 'not_visible');
  v_checks jsonb := '{}'::jsonb;
  v_overall TEXT := 'ok';
  v_rank jsonb := '{"ok":0,"not_visible":0,"degraded":1,"failing":2}';
  k TEXT;
BEGIN
  -- Market data freshness: newest closed 5m bar per active scanner market.
  SELECT count(*), count(*) FILTER (WHERE lb IS NULL OR lb < v_now - make_interval(mins => p_market_stale_minutes + 5)),
         jsonb_agg(jsonb_build_object('venue', venue, 'productType', product_type, 'lastBarOpen', lb) ORDER BY lb NULLS FIRST)
           FILTER (WHERE lb IS NULL OR lb < v_now - make_interval(mins => p_market_stale_minutes + 5))
    INTO v_active, v_stale, v_market
    FROM (SELECT m.venue, m.product_type, (SELECT max(b.open_time) FROM vie.scan_bars b WHERE b.market_id = m.market_id) AS lb
            FROM vie.scan_markets m WHERE m.active) s;
  v_checks := v_checks || jsonb_build_object('marketData', jsonb_build_object(
    'status', CASE WHEN v_active = 0 THEN 'failing' WHEN v_stale = 0 THEN 'ok' WHEN v_stale * 2 >= v_active THEN 'failing' ELSE 'degraded' END,
    'activeMarkets', v_active, 'staleMarkets', v_stale, 'staleSample', coalesce(v_market, '[]'::jsonb) -> 0));

  -- Ingestion: scanner request failures in the last hour and requests in flight for too long.
  SELECT count(*) FILTER (WHERE level = 'error'), count(*) FILTER (WHERE level = 'warn') INTO v_err, v_warn
    FROM vie.scan_log WHERE at >= v_now - interval '1 hour';
  SELECT count(*) INTO v_stuck FROM vie.scan_requests WHERE dispatched_at < v_now - interval '10 minutes';
  v_checks := v_checks || jsonb_build_object('ingestion', jsonb_build_object(
    'status', CASE WHEN v_err > p_ingest_error_max_per_hour * 3 THEN 'failing' WHEN v_err > p_ingest_error_max_per_hour OR v_stuck > 0 THEN 'degraded' ELSE 'ok' END,
    'errorsLastHour', v_err, 'warningsLastHour', v_warn, 'stuckRequests', v_stuck));

  -- Daily engine (runs from GitHub Actions; stops when Actions are unavailable).
  SELECT max(finished_at) INTO v_engine FROM vie.scan_engine_runs WHERE status = 'completed';
  v_checks := v_checks || jsonb_build_object('dailyEngine', jsonb_build_object(
    'status', CASE WHEN v_engine IS NULL OR v_engine < v_now - make_interval(hours => p_engine_max_age_hours) THEN 'degraded' ELSE 'ok' END,
    'lastCompletedAt', v_engine));

  -- Backups recorded by the backup engine (admin backup:run + backup:restore-test).
  SELECT max(created_at) INTO v_backup FROM vie.backup_manifests WHERE status = 'verified';
  SELECT result INTO v_restore FROM vie.restore_tests ORDER BY ended_at DESC LIMIT 1;
  v_checks := v_checks || jsonb_build_object('backups', jsonb_build_object(
    'status', CASE WHEN v_restore = 'failed' THEN 'failing' WHEN v_backup IS NULL OR v_backup < v_now - make_interval(hours => p_backup_max_age_hours) THEN 'failing' ELSE 'ok' END,
    'lastVerifiedBackupAt', v_backup, 'lastRestoreTest', v_restore));

  -- Storage against the Free-plan quota.
  v_size := pg_database_size(current_database());
  v_checks := v_checks || jsonb_build_object('storage', jsonb_build_object(
    'status', CASE WHEN v_size >= p_quota_bytes THEN 'failing' WHEN v_size >= p_quota_bytes * p_storage_warn_ratio THEN 'degraded' ELSE 'ok' END,
    'databaseBytes', v_size, 'quotaBytes', p_quota_bytes));

  -- pg_cron job failures in the last hour (Supabase; visible to the owner role only).
  IF to_regclass('cron.job_run_details') IS NOT NULL AND has_table_privilege('cron.job_run_details', 'SELECT') THEN
    EXECUTE $q$
      SELECT jsonb_build_object('status', CASE WHEN count(*) FILTER (WHERE d.status = 'failed') > 5 THEN 'degraded' ELSE 'ok' END,
               'failedLastHour', count(*) FILTER (WHERE d.status = 'failed'),
               'succeededLastHour', count(*) FILTER (WHERE d.status = 'succeeded'))
        FROM cron.job_run_details d WHERE d.start_time >= now() - interval '1 hour'$q$ INTO v_cron;
  END IF;
  v_checks := v_checks || jsonb_build_object('scheduler', v_cron);

  -- Telegram webhook inbox and bot outbox (dead letters, backlog).
  IF to_regclass('vie_app.telegram_updates') IS NOT NULL AND has_table_privilege('vie_app.telegram_updates', 'SELECT')
     AND has_table_privilege('vie_app.bot_messages', 'SELECT') THEN
    EXECUTE $q$
      SELECT jsonb_build_object(
        'status', CASE WHEN f.failed_updates > 0 OR f.dead_messages > 0 THEN 'degraded'
                       WHEN f.oldest_pending < now() - interval '15 minutes' OR f.oldest_message < now() - interval '15 minutes' THEN 'degraded' ELSE 'ok' END,
        'failedUpdates', f.failed_updates, 'deadMessages', f.dead_messages,
        'oldestPendingUpdate', f.oldest_pending, 'oldestPendingMessage', f.oldest_message)
        FROM (SELECT (SELECT count(*) FROM vie_app.telegram_updates WHERE state = 'failed') AS failed_updates,
                     (SELECT min(received_at) FROM vie_app.telegram_updates WHERE state IN ('pending', 'processing')) AS oldest_pending,
                     (SELECT count(*) FROM vie_app.bot_messages WHERE state = 'dead') AS dead_messages,
                     (SELECT min(not_before) FROM vie_app.bot_messages WHERE state IN ('pending', 'sending')) AS oldest_message) f$q$ INTO v_tg;
  END IF;
  v_checks := v_checks || jsonb_build_object('telegram', v_tg);

  FOR k IN SELECT jsonb_object_keys(v_checks) LOOP
    IF (v_rank ->> (v_checks -> k ->> 'status'))::int > (v_rank ->> v_overall)::int THEN v_overall := v_checks -> k ->> 'status'; END IF;
  END LOOP;

  RETURN jsonb_build_object('status', v_overall, 'checkedAt', v_now, 'checks', v_checks,
    'thresholds', jsonb_build_object('marketStaleMinutes', p_market_stale_minutes, 'ingestErrorMaxPerHour', p_ingest_error_max_per_hour,
      'engineMaxAgeHours', p_engine_max_age_hours, 'backupMaxAgeHours', p_backup_max_age_hours, 'storageWarnRatio', p_storage_warn_ratio,
      'approval', 'engineering defaults; not owner-approved'));
END;
$fn$;

REVOKE ALL ON FUNCTION vie.operational_health(INTEGER, INTEGER, INTEGER, INTEGER, NUMERIC, BIGINT) FROM PUBLIC;
DO $g$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT EXECUTE ON FUNCTION vie.operational_health(INTEGER, INTEGER, INTEGER, INTEGER, NUMERIC, BIGINT) TO vie_engine;
  END IF;
END
$g$;

INSERT INTO vie.schema_migrations(version) VALUES ('047_operational_health');
