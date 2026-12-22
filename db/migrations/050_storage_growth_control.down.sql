-- 050 down: remove storage growth control. The guard returns to its 045 form and diagnostics to
-- their 046 form. Mirror rows retired by 050 are not restored here (the resolved view still serves
-- the identical scanner bars); use vie.rematerialize_mirror_candles BEFORE rolling back if stored
-- copies are wanted. Samples and cleanup audit rows are dropped with their tables.
DO $c$
BEGIN
  IF to_regnamespace('cron') IS NOT NULL AND to_regclass('cron.job') IS NOT NULL THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'spatium-storage-sample';
  END IF;
END
$c$;

CREATE OR REPLACE FUNCTION vie.storage_diagnostics() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object(
    'databaseBytes', pg_database_size(current_database()),
    'freePlanQuotaBytes', 500 * 1024 * 1024,
    'tables', (SELECT jsonb_object_agg(c.relname, pg_total_relation_size(c.oid))
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname IN ('vie', 'vie_app', 'vie_pub') AND c.relkind = 'r'
                  AND pg_total_relation_size(c.oid) >= 1048576),
    'mirrorTriggerPresent', EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scan_bars_mirror_baseline'),
    'storedMirrorRows', (SELECT count(*) FROM vie.market_candles mc WHERE mc.series_id IN (SELECT series_5m_id FROM vie.scan_markets WHERE series_5m_id IS NOT NULL)),
    'storedMirrorRowsDuplicatingScanBars', (SELECT count(*) FROM vie.market_candles mc
        JOIN vie.scan_markets sm ON sm.series_5m_id = mc.series_id
        JOIN vie.scan_bars b ON b.market_id = sm.market_id AND b.open_time = mc.open_time),
    'scanBarsRows', (SELECT count(*) FROM vie.scan_bars),
    'scanBarsLast24h', (SELECT count(*) FROM vie.scan_bars WHERE fetched_at >= now() - interval '1 day'),
    'baselineObservationsLast24h', (SELECT count(*) FROM vie.volume_baseline_observations WHERE observation_open_time >= now() - interval '1 day'),
    'measuredAt', now()
  )
$$;

CREATE OR REPLACE FUNCTION vie.guard_market_candle_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND coalesce(current_setting('vie.scan_mirror_prune', true), '') = 'on'
     AND vie.retention_policy_enabled('scan_mirror_5m')
     AND OLD.open_time < now() - make_interval(days => vie.scan_mirror_retention_days())
     AND EXISTS (SELECT 1 FROM vie.scan_markets sm WHERE sm.series_5m_id = OLD.series_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Rows in %.% are append-only', TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

DROP FUNCTION vie.storage_forecast(BIGINT, INTEGER, NUMERIC, TIMESTAMPTZ);
DROP FUNCTION vie.record_storage_sample(TIMESTAMPTZ);
DROP FUNCTION vie.storage_relation_sizes();
DROP FUNCTION vie.rematerialize_mirror_candles(UUID, TIMESTAMPTZ, INTEGER);
DROP FUNCTION vie.retire_redundant_mirror_candles(INTEGER, BOOLEAN);
DROP FUNCTION vie.mirror_candle_is_redundant(UUID, TIMESTAMPTZ, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, BIGINT);
DROP TABLE vie.storage_samples;
DROP TABLE vie.storage_cleanup_runs;

DELETE FROM vie.schema_migrations WHERE version = '050_storage_growth_control';
