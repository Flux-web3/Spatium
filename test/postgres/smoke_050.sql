-- Migration 050 smoke (synthetic rows in the disposable validation database only, rolled back).
\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE
  v_market INTEGER; v_series UUID; v_t TIMESTAMPTZ; v_t2 TIMESTAMPTZ; v_r JSONB; v_n BIGINT; v_refused BOOLEAN;
  v_before NUMERIC; v_after NUMERIC; v_f JSONB; v_db BIGINT;
BEGIN
  SELECT sm.market_id, sm.series_5m_id INTO v_market, v_series
    FROM vie.scan_markets sm WHERE sm.active AND sm.series_5m_id IS NOT NULL ORDER BY sm.market_id LIMIT 1;
  IF v_series IS NULL THEN RAISE EXCEPTION 'smoke 050 needs an active market with a 5m series'; END IF;
  v_t := to_timestamp(floor(extract(epoch FROM now() - interval '3 hours') / 300) * 300);
  v_t2 := v_t - interval '5 minutes';
  -- Two scanner bars; stored copies as the 031 trigger made them: one identical, one with a different close.
  INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
  VALUES (v_market, v_t, 100, 101, 99, 100.5, 10, 1005, 3, now()), (v_market, v_t2, 100, 101, 99, 100.5, 10, 1005, 3, now());
  INSERT INTO vie.market_candles (series_id, open_time, close_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, source_endpoint, fetched_at)
  SELECT v_series, v_t, v_t + interval '5 minutes', 100, 101, 99, 100.5, 10, 1005, 3, cs.source_endpoint, now() FROM vie.candle_series cs WHERE cs.series_id = v_series
  UNION ALL
  SELECT v_series, v_t2, v_t2 + interval '5 minutes', 100, 101, 99, 100.4, 10, 1005, 3, cs.source_endpoint, now() FROM vie.candle_series cs WHERE cs.series_id = v_series;

  -- The resolved read path before cleanup.
  SELECT sum(close_price) INTO v_before FROM vie.market_candles_resolved WHERE series_id = v_series AND open_time IN (v_t, v_t2);

  -- A direct delete is still refused.
  v_refused := false;
  BEGIN
    DELETE FROM vie.market_candles WHERE series_id = v_series AND open_time = v_t;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'direct delete of a mirror row was accepted'; END IF;

  -- Dry run: candidates counted, nothing deleted, run recorded.
  v_r := vie.retire_redundant_mirror_candles(200000, true);
  IF (v_r ->> 'deleted')::bigint <> 0 OR (v_r ->> 'candidates')::bigint < 1 THEN RAISE EXCEPTION 'dry run wrong: %', v_r; END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.market_candles WHERE series_id = v_series AND open_time = v_t) THEN RAISE EXCEPTION 'dry run deleted'; END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.storage_cleanup_runs WHERE dry_run AND action = 'retire_redundant_mirror') THEN RAISE EXCEPTION 'dry run not recorded'; END IF;

  -- Apply: only the identical copy goes; the differing copy stays; the read path returns the same values.
  v_r := vie.retire_redundant_mirror_candles(200000, false);
  IF EXISTS (SELECT 1 FROM vie.market_candles WHERE series_id = v_series AND open_time = v_t) THEN RAISE EXCEPTION 'identical copy not retired: %', v_r; END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.market_candles WHERE series_id = v_series AND open_time = v_t2) THEN RAISE EXCEPTION 'non-identical copy was deleted'; END IF;
  SELECT sum(close_price), count(*) INTO v_after, v_n FROM vie.market_candles_resolved WHERE series_id = v_series AND open_time IN (v_t, v_t2);
  IF v_after <> v_before OR v_n <> 2 THEN RAISE EXCEPTION 'read path changed (before %, after %, n %)', v_before, v_after, v_n; END IF;
  IF (SELECT storage FROM vie.market_candles_resolved WHERE series_id = v_series AND open_time = v_t) <> 'scan_bars' THEN RAISE EXCEPTION 'retired bar not served from scan_bars'; END IF;
  -- The audit log is append-only.
  v_refused := false;
  BEGIN UPDATE vie.storage_cleanup_runs SET affected_rows = 0; EXCEPTION WHEN OTHERS THEN v_refused := true; END;
  IF NOT v_refused THEN RAISE EXCEPTION 'cleanup audit is mutable'; END IF;
  -- Limits are bounded.
  v_refused := false;
  BEGIN PERFORM vie.retire_redundant_mirror_candles(0, true); EXCEPTION WHEN raise_exception THEN v_refused := true; END;
  IF NOT v_refused THEN RAISE EXCEPTION 'limit 0 accepted'; END IF;

  -- Reversal re-stores the copy through the normal candle triggers.
  v_r := vie.rematerialize_mirror_candles(v_series, v_t, 10);
  IF (v_r ->> 'inserted')::bigint < 1 OR NOT EXISTS (SELECT 1 FROM vie.market_candles WHERE series_id = v_series AND open_time = v_t AND close_price = 100.5) THEN
    RAISE EXCEPTION 'rematerialize failed: %', v_r;
  END IF;

  -- Growth monitoring: one sample per day, a least-squares forecast, capacity status.
  v_r := vie.record_storage_sample();
  IF NOT (v_r ->> 'recorded')::boolean THEN RAISE EXCEPTION 'sample not recorded'; END IF;
  IF (vie.record_storage_sample() ->> 'recorded')::boolean THEN RAISE EXCEPTION 'second sample on the same day recorded'; END IF;
  DELETE FROM vie.storage_samples;
  INSERT INTO vie.storage_samples(sample_day, sampled_at, database_bytes, relations) VALUES
    (current_date - 3, now() - interval '3 days', 100000000, '{}'), (current_date - 2, now() - interval '2 days', 110000000, '{}'),
    (current_date - 1, now() - interval '1 day', 120000000, '{}');
  v_db := pg_database_size(current_database());
  v_f := vie.storage_forecast(v_db + 30000000, 7);
  IF (v_f ->> 'bytesPerDay')::numeric <> 10000000 THEN RAISE EXCEPTION 'growth rate wrong: %', v_f; END IF;
  IF v_f ->> 'status' <> 'critical' OR (v_f ->> 'daysToQuota')::numeric <> 3.0 THEN RAISE EXCEPTION 'capacity status wrong: %', v_f; END IF;
  IF vie.storage_forecast(v_db - 1, 7) ->> 'status' <> 'over_quota' THEN RAISE EXCEPTION 'over-quota not detected'; END IF;
  IF vie.storage_forecast(v_db * 1000, 7) ->> 'status' <> 'ok' THEN RAISE EXCEPTION 'healthy quota not ok'; END IF;
  DELETE FROM vie.storage_samples;
  IF vie.storage_forecast(v_db * 1000, 7) ->> 'status' <> 'insufficient_samples' THEN RAISE EXCEPTION 'no-sample forecast must say so'; END IF;

  -- Diagnostics keep 046 keys and add relations, retention verification and the forecast.
  v_r := vie.storage_diagnostics();
  IF NOT (v_r ? 'storedMirrorRowsDuplicatingScanBars' AND v_r ? 'relations' AND v_r ? 'retention' AND v_r ? 'forecast') THEN RAISE EXCEPTION 'diagnostics incomplete: %', v_r; END IF;
  IF NOT ((v_r -> 'relations' -> 'vie.market_candles') ? 'toastBytes') THEN RAISE EXCEPTION 'relation breakdown missing: %', v_r -> 'relations'; END IF;
  IF (v_r -> 'retention' ->> 'scanBarsBeyondRetention') IS NULL THEN RAISE EXCEPTION 'retention verification missing'; END IF;

  IF has_function_privilege('public', 'vie.retire_redundant_mirror_candles(integer, boolean)', 'EXECUTE')
     OR has_function_privilege('public', 'vie.rematerialize_mirror_candles(uuid, timestamptz, integer)', 'EXECUTE')
     OR has_table_privilege('public', 'vie.storage_samples', 'SELECT') THEN
    RAISE EXCEPTION 'PUBLIC can reach storage cleanup objects';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') AND has_function_privilege('vie_engine', 'vie.retire_redundant_mirror_candles(integer, boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'vie_engine can run the cleanup';
  END IF;
END
$test$;
ROLLBACK;
