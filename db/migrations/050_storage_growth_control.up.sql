-- 050: storage growth control (Build 23).
-- destructive-reviewed: deletes nothing at apply time. DELETE appears only inside vie.retire_redundant_mirror_candles (owner-run, dry-run by default, refuses while the 031 mirror trigger exists, removes only rows byte-identical to vie.scan_bars, audited, reversible via vie.rematerialize_mirror_candles) and in vie.record_storage_sample (prunes its own samples older than 400 days). Reviewed in Build 23.
--
-- Measured on spatium-prod (20 Dec 2026 06:10 UTC, read-only): 650 MB against the Supabase Free
-- 500 MB database-size quota (read-only mode above it). 771,529 of 884,621 vie.market_candles rows
-- are 5m mirror rows copied from vie.scan_bars by the 031 trigger; 046 stops the copy and serves the
-- same bars through vie.market_candles_resolved. Those stored copies are redundant once 046 is in:
-- where an identical scan_bars row exists, the resolved view returns the same OHLCV values.
--
-- What this adds:
--   1. vie.retire_redundant_mirror_candles(limit, dry_run): deletes ONLY mirror rows that have a
--      byte-identical (OHLCV + trade count) scan_bars row, in bounded batches, dry-run by default.
--      Every call is recorded in vie.storage_cleanup_runs (append-only). Rows without an identical
--      scanner bar (older than the scanner window, or different values) are never touched here.
--   2. The market_candles mutation guard (045) additionally admits exactly those deletes, and only
--      while the mirror trigger is absent (so a deleted copy cannot be re-created behind it).
--   3. vie.rematerialize_mirror_candles(series, since): the reversal. Re-inserts stored copies from
--      scan_bars for the window the scanner still holds. Writes go through the normal candle
--      validation and rights triggers.
--   4. Growth monitoring: vie.storage_samples (one row per UTC day, append-only, pruned after
--      400 days), vie.record_storage_sample(), vie.storage_forecast(quota, window_days).
--   5. vie.storage_diagnostics() is extended with per-relation heap/index/TOAST/dead-tuple bytes,
--      retention verification and the forecast.
--
-- Space is returned to the quota only after the table is rewritten (VACUUM FULL / pg_repack):
-- see docs/runbooks/storage-growth-control.md. Nothing runs automatically except the daily sample,
-- and only where pg_cron exists. Not applied to production: owner approval required.

DO $pre$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vie.schema_migrations WHERE version = '046_derive_baseline_5m_from_scan_bars') THEN
    RAISE EXCEPTION '050 requires 046 (resolved candle read path) to be applied first';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scan_bars_mirror_baseline') THEN
    RAISE EXCEPTION '050 precondition: the 031 mirror trigger is still present';
  END IF;
END
$pre$;

-- (1)(2) Redundant mirror cleanup -------------------------------------------------------------

CREATE TABLE vie.storage_cleanup_runs (
  run_id BIGSERIAL PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN ('retire_redundant_mirror', 'rematerialize_mirror')),
  dry_run BOOLEAN NOT NULL,
  requested_limit INTEGER NOT NULL CHECK (requested_limit BETWEEN 1 AND 200000),
  candidate_rows BIGINT NOT NULL CHECK (candidate_rows >= 0),
  affected_rows BIGINT NOT NULL CHECK (affected_rows >= 0),
  earliest TIMESTAMPTZ,
  latest TIMESTAMPTZ,
  executed_by TEXT NOT NULL DEFAULT current_user,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (NOT dry_run OR affected_rows = 0)
);
CREATE TRIGGER storage_cleanup_runs_append_only BEFORE UPDATE OR DELETE ON vie.storage_cleanup_runs
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
REVOKE ALL ON vie.storage_cleanup_runs FROM PUBLIC;

-- True when a stored 5m mirror row has an identical scanner bar (so the resolved view loses nothing).
CREATE FUNCTION vie.mirror_candle_is_redundant(p_series UUID, p_open TIMESTAMPTZ, p_o NUMERIC, p_h NUMERIC, p_l NUMERIC, p_c NUMERIC,
                                               p_bv NUMERIC, p_qv NUMERIC, p_tc BIGINT) RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM vie.scan_markets sm JOIN vie.scan_bars b ON b.market_id = sm.market_id AND b.open_time = p_open
     WHERE sm.series_5m_id = p_series
       AND b.open_price = p_o AND b.high_price = p_h AND b.low_price = p_l AND b.close_price = p_c
       AND b.base_volume IS NOT DISTINCT FROM p_bv AND b.quote_volume IS NOT DISTINCT FROM p_qv
       AND b.trade_count IS NOT DISTINCT FROM p_tc)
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
  -- 050: a stored mirror copy may be retired when the scanner holds the identical bar and the
  -- mirror trigger is gone (046), so the resolved read path returns the same values.
  IF TG_OP = 'DELETE'
     AND coalesce(current_setting('vie.mirror_dedup', true), '') = 'on'
     AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scan_bars_mirror_baseline')
     AND vie.mirror_candle_is_redundant(OLD.series_id, OLD.open_time, OLD.open_price, OLD.high_price, OLD.low_price, OLD.close_price,
                                        OLD.base_volume, OLD.quote_volume, OLD.trade_count) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Rows in %.% are append-only', TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

CREATE FUNCTION vie.retire_redundant_mirror_candles(p_limit INTEGER DEFAULT 50000, p_dry_run BOOLEAN DEFAULT true) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_candidates BIGINT; v_deleted BIGINT := 0; v_min TIMESTAMPTZ; v_max TIMESTAMPTZ; v_remaining BIGINT;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 200000 THEN RAISE EXCEPTION 'limit must be between 1 and 200000'; END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scan_bars_mirror_baseline') THEN
    RAISE EXCEPTION 'refused: the mirror trigger is present (apply 046 first)';
  END IF;
  CREATE TEMP TABLE IF NOT EXISTS pg_temp.mirror_batch (series_id UUID, open_time TIMESTAMPTZ) ON COMMIT DROP;
  TRUNCATE pg_temp.mirror_batch;
  INSERT INTO pg_temp.mirror_batch
  SELECT mc.series_id, mc.open_time
    FROM vie.market_candles mc
    JOIN vie.scan_markets sm ON sm.series_5m_id = mc.series_id
    JOIN vie.scan_bars b ON b.market_id = sm.market_id AND b.open_time = mc.open_time
   WHERE b.open_price = mc.open_price AND b.high_price = mc.high_price AND b.low_price = mc.low_price AND b.close_price = mc.close_price
     AND b.base_volume IS NOT DISTINCT FROM mc.base_volume AND b.quote_volume IS NOT DISTINCT FROM mc.quote_volume
     AND b.trade_count IS NOT DISTINCT FROM mc.trade_count
   ORDER BY mc.open_time
   LIMIT p_limit;
  SELECT count(*), min(open_time), max(open_time) INTO v_candidates, v_min, v_max FROM pg_temp.mirror_batch;
  IF NOT p_dry_run AND v_candidates > 0 THEN
    PERFORM set_config('vie.mirror_dedup', 'on', true);
    DELETE FROM vie.market_candles mc USING pg_temp.mirror_batch x
     WHERE mc.series_id = x.series_id AND mc.open_time = x.open_time;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    PERFORM set_config('vie.mirror_dedup', 'off', true);
  END IF;
  INSERT INTO vie.storage_cleanup_runs(action, dry_run, requested_limit, candidate_rows, affected_rows, earliest, latest)
  VALUES ('retire_redundant_mirror', p_dry_run, p_limit, v_candidates, v_deleted, v_min, v_max);
  SELECT count(*) INTO v_remaining FROM vie.market_candles mc WHERE mc.series_id IN (SELECT series_5m_id FROM vie.scan_markets WHERE series_5m_id IS NOT NULL);
  RETURN jsonb_build_object('dryRun', p_dry_run, 'candidates', v_candidates, 'deleted', v_deleted,
    'earliest', v_min, 'latest', v_max, 'storedMirrorRowsRemaining', v_remaining,
    'note', 'Space returns to the quota only after VACUUM FULL vie.market_candles (see runbook).');
END;
$$;

-- (3) Reversal: re-store copies from the scanner window. Normal candle triggers validate each row.
CREATE FUNCTION vie.rematerialize_mirror_candles(p_series UUID, p_since TIMESTAMPTZ, p_limit INTEGER DEFAULT 50000) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_n BIGINT;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 200000 THEN RAISE EXCEPTION 'limit must be between 1 and 200000'; END IF;
  INSERT INTO vie.market_candles (series_id, open_time, close_time, open_price, high_price, low_price, close_price,
                                  base_volume, quote_volume, trade_count, source_endpoint, fetched_at)
  SELECT sm.series_5m_id, b.open_time, b.open_time + interval '5 minutes', b.open_price, b.high_price, b.low_price, b.close_price,
         b.base_volume, b.quote_volume, b.trade_count, cs.source_endpoint, b.fetched_at
    FROM vie.scan_bars b
    JOIN vie.scan_markets sm ON sm.market_id = b.market_id
    JOIN vie.candle_series cs ON cs.series_id = sm.series_5m_id
   WHERE sm.series_5m_id = p_series AND b.open_time >= p_since
     AND NOT EXISTS (SELECT 1 FROM vie.market_candles mc WHERE mc.series_id = p_series AND mc.open_time = b.open_time)
   ORDER BY b.open_time
   LIMIT p_limit;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  INSERT INTO vie.storage_cleanup_runs(action, dry_run, requested_limit, candidate_rows, affected_rows, earliest)
  VALUES ('rematerialize_mirror', false, p_limit, v_n, v_n, p_since);
  RETURN jsonb_build_object('inserted', v_n);
END;
$$;

-- (4) Growth monitoring ------------------------------------------------------------------------

CREATE TABLE vie.storage_samples (
  sample_day DATE PRIMARY KEY,
  sampled_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  database_bytes BIGINT NOT NULL CHECK (database_bytes > 0),
  relations JSONB NOT NULL CHECK (jsonb_typeof(relations) = 'object')
);
REVOKE ALL ON vie.storage_samples FROM PUBLIC;

-- Per-relation sizes for vie / vie_app / vie_pub relations of at least 1 MiB.
CREATE FUNCTION vie.storage_relation_sizes() RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(jsonb_object_agg(n.nspname || '.' || c.relname, jsonb_build_object(
           'totalBytes', pg_total_relation_size(c.oid),
           'heapBytes', pg_relation_size(c.oid),
           'indexBytes', pg_indexes_size(c.oid),
           'toastBytes', CASE WHEN c.reltoastrelid = 0 THEN 0 ELSE pg_total_relation_size(c.reltoastrelid) END,
           'liveRows', coalesce(s.n_live_tup, 0),
           'deadRows', coalesce(s.n_dead_tup, 0))), '{}'::jsonb)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
   WHERE n.nspname IN ('vie', 'vie_app', 'vie_pub') AND c.relkind = 'r' AND pg_total_relation_size(c.oid) >= 1048576
$$;

-- One sample per UTC day (idempotent); samples older than 400 days are removed.
CREATE FUNCTION vie.record_storage_sample(p_now TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_inserted BOOLEAN;
BEGIN
  INSERT INTO vie.storage_samples(sample_day, sampled_at, database_bytes, relations)
  VALUES ((p_now AT TIME ZONE 'UTC')::date, p_now, pg_database_size(current_database()), vie.storage_relation_sizes())
  ON CONFLICT (sample_day) DO NOTHING;
  v_inserted := FOUND;
  DELETE FROM vie.storage_samples WHERE sample_day < (p_now AT TIME ZONE 'UTC')::date - 400;
  RETURN jsonb_build_object('recorded', v_inserted, 'day', (p_now AT TIME ZONE 'UTC')::date);
END;
$$;

-- Least-squares growth over the window and days until the quota. Fewer than two samples: "insufficient_samples".
CREATE FUNCTION vie.storage_forecast(p_quota_bytes BIGINT DEFAULT 500000000, p_window_days INTEGER DEFAULT 7,
                                     p_warn_ratio NUMERIC DEFAULT 0.8, p_now TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_n INTEGER; v_slope NUMERIC; v_latest BIGINT; v_days NUMERIC; v_status TEXT;
BEGIN
  IF p_quota_bytes IS NULL OR p_quota_bytes <= 0 OR p_window_days IS NULL OR p_window_days < 2 THEN
    RAISE EXCEPTION 'quota must be positive and the window at least 2 days';
  END IF;
  SELECT count(*), regr_slope(database_bytes::numeric, extract(epoch FROM sampled_at) / 86400.0)
    INTO v_n, v_slope
    FROM vie.storage_samples WHERE sampled_at >= p_now - make_interval(days => p_window_days);
  v_latest := pg_database_size(current_database());
  IF v_n < 2 OR v_slope IS NULL THEN
    v_status := CASE WHEN v_latest >= p_quota_bytes THEN 'over_quota' ELSE 'insufficient_samples' END;
    RETURN jsonb_build_object('status', v_status, 'samples', v_n, 'databaseBytes', v_latest, 'quotaBytes', p_quota_bytes,
                              'bytesPerDay', NULL, 'daysToQuota', NULL);
  END IF;
  v_days := CASE WHEN v_latest >= p_quota_bytes THEN 0 WHEN v_slope <= 0 THEN NULL ELSE round((p_quota_bytes - v_latest) / v_slope, 1) END;
  v_status := CASE
    WHEN v_latest >= p_quota_bytes THEN 'over_quota'
    WHEN v_days IS NOT NULL AND v_days < 7 THEN 'critical'
    WHEN v_latest >= p_quota_bytes * p_warn_ratio OR (v_days IS NOT NULL AND v_days < 30) THEN 'warning'
    ELSE 'ok' END;
  RETURN jsonb_build_object('status', v_status, 'samples', v_n, 'databaseBytes', v_latest, 'quotaBytes', p_quota_bytes,
                            'bytesPerDay', round(v_slope), 'daysToQuota', v_days, 'windowDays', p_window_days);
END;
$$;

-- (5) Diagnostics, extended (046's keys are kept) --------------------------------------------

CREATE OR REPLACE FUNCTION vie.storage_diagnostics() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object(
    'databaseBytes', pg_database_size(current_database()),
    'freePlanQuotaBytes', 500000000,
    'tables', (SELECT jsonb_object_agg(c.relname, pg_total_relation_size(c.oid))
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname IN ('vie', 'vie_app', 'vie_pub') AND c.relkind = 'r'
                  AND pg_total_relation_size(c.oid) >= 1048576),
    'relations', vie.storage_relation_sizes(),
    'mirrorTriggerPresent', EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scan_bars_mirror_baseline'),
    'storedMirrorRows', (SELECT count(*) FROM vie.market_candles mc WHERE mc.series_id IN (SELECT series_5m_id FROM vie.scan_markets WHERE series_5m_id IS NOT NULL)),
    'storedMirrorRowsDuplicatingScanBars', (SELECT count(*) FROM vie.market_candles mc
        JOIN vie.scan_markets sm ON sm.series_5m_id = mc.series_id
        JOIN vie.scan_bars b ON b.market_id = sm.market_id AND b.open_time = mc.open_time),
    'scanBarsRows', (SELECT count(*) FROM vie.scan_bars),
    'scanBarsLast24h', (SELECT count(*) FROM vie.scan_bars WHERE fetched_at >= now() - interval '1 day'),
    'baselineObservationsLast24h', (SELECT count(*) FROM vie.volume_baseline_observations WHERE observation_open_time >= now() - interval '1 day'),
    'retention', jsonb_build_object(
      'scanBarRetentionDays', (SELECT bar_retention_days FROM vie.scan_settings LIMIT 1),
      'scanBarsBeyondRetention', (SELECT count(*) FROM vie.scan_bars WHERE open_time < now() - make_interval(days => (SELECT bar_retention_days FROM vie.scan_settings LIMIT 1) + 1)),
      'mirrorRetentionDays', vie.scan_mirror_retention_days(),
      'mirrorRowsBeyondRetention', (SELECT count(*) FROM vie.market_candles mc
          WHERE mc.series_id IN (SELECT series_5m_id FROM vie.scan_markets WHERE series_5m_id IS NOT NULL)
            AND mc.open_time < now() - make_interval(days => vie.scan_mirror_retention_days() + 1)),
      'observationRetentionDays', vie.baseline_observation_retention_days(),
      'observationsBeyondRetention', (SELECT count(*) FROM vie.volume_baseline_observations
          WHERE observation_open_time < now() - make_interval(days => vie.baseline_observation_retention_days() + 1))),
    'forecast', vie.storage_forecast(),
    'measuredAt', now()
  )
$$;

REVOKE ALL ON FUNCTION vie.mirror_candle_is_redundant(UUID, TIMESTAMPTZ, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, BIGINT),
  vie.retire_redundant_mirror_candles(INTEGER, BOOLEAN), vie.rematerialize_mirror_candles(UUID, TIMESTAMPTZ, INTEGER),
  vie.storage_relation_sizes(), vie.record_storage_sample(TIMESTAMPTZ),
  vie.storage_forecast(BIGINT, INTEGER, NUMERIC, TIMESTAMPTZ) FROM PUBLIC;
DO $g$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    -- Read-only diagnostics for the engine role; cleanup stays with the migration/owner role.
    GRANT SELECT ON vie.storage_samples, vie.storage_cleanup_runs TO vie_engine;
    GRANT EXECUTE ON FUNCTION vie.storage_relation_sizes(), vie.storage_forecast(BIGINT, INTEGER, NUMERIC, TIMESTAMPTZ) TO vie_engine;
  END IF;
  -- Daily storage sample where pg_cron exists (Supabase). Absent elsewhere: operators call it.
  IF to_regnamespace('cron') IS NOT NULL AND to_regprocedure('cron.schedule(text,text,text)') IS NOT NULL THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'spatium-storage-sample';
    PERFORM cron.schedule('spatium-storage-sample', '17 3 * * *', $job$SELECT vie.record_storage_sample()$job$);
  END IF;
END
$g$;

INSERT INTO vie.schema_migrations(version) VALUES ('050_storage_growth_control');
