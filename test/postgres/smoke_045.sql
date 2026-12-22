-- Migration 045 smoke (synthetic rows in the disposable validation database only, rolled back).
-- Old 5m baseline mirror rows are pruned by vie.scan_prune(); recent mirror rows, daily candles
-- and every row outside scan_prune stay append-only. Baseline observations older than 14 days are
-- pruned the same way; recent observations and every observation outside scan_prune stay.
\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE
  v_market INTEGER; v_series UUID; v_old TIMESTAMPTZ; v_new TIMESTAMPTZ; v_daily BIGINT; v_daily_after BIGINT;
  v_result JSONB; v_refused BOOLEAN; v_obs_old TIMESTAMPTZ; v_obs_new TIMESTAMPTZ;
BEGIN
  IF vie.scan_mirror_retention_days() <> 10 THEN RAISE EXCEPTION 'unexpected mirror retention'; END IF;
  IF vie.baseline_observation_retention_days() <> 14 THEN RAISE EXCEPTION 'unexpected observation retention'; END IF;
  SELECT sm.market_id, sm.series_5m_id INTO v_market, v_series
    FROM vie.scan_markets sm JOIN vie.candle_series cs ON cs.series_id = sm.series_5m_id
   WHERE sm.active AND cs.collection_enabled ORDER BY sm.market_id LIMIT 1;
  IF v_series IS NULL THEN RAISE EXCEPTION 'smoke 045 needs an active market with a 5m mirror series'; END IF;
  v_old := to_timestamp(floor(extract(epoch FROM now() - interval '20 days') / 300) * 300);
  v_new := to_timestamp(floor(extract(epoch FROM now() - interval '1 hour') / 300) * 300);
  INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
  VALUES (v_market, v_old, 100, 101, 99, 100.5, 10, 1005, 3, now()), (v_market, v_new, 100, 101, 99, 100.5, 10, 1005, 3, now())
  ON CONFLICT DO NOTHING;
  IF (SELECT count(*) FROM vie.market_candles WHERE series_id = v_series AND open_time IN (v_old, v_new)) <> 2 THEN
    RAISE EXCEPTION 'scan-bar mirror did not copy both fixture bars';
  END IF;
  SELECT count(*) INTO v_daily FROM vie.market_candles mc JOIN vie.candle_series cs USING (series_id) WHERE cs.timeframe = '1d';

  -- Two legacy-shaped observations (20 days and 1 hour old). The insert-time policy guard is
  -- switched off for this fixture only; this transaction rolls back.
  v_obs_old := v_old; v_obs_new := v_new;
  ALTER TABLE vie.volume_baseline_observations DISABLE TRIGGER volume_baseline_observations_guard;
  INSERT INTO vie.volume_baseline_observations (series_id, observation_open_time, policy_version, provisional, volume_field, status, sample_count, required_samples)
  VALUES (v_series, v_obs_old, 'smoke-045', true, 'quoteVolume', 'warmup', 0, 1),
         (v_series, v_obs_new, 'smoke-045', true, 'quoteVolume', 'warmup', 0, 1);
  ALTER TABLE vie.volume_baseline_observations ENABLE TRIGGER volume_baseline_observations_guard;

  -- Outside scan_prune an old observation is still append-only.
  v_refused := false;
  BEGIN
    DELETE FROM vie.volume_baseline_observations WHERE policy_version = 'smoke-045' AND observation_open_time = v_obs_old;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'old observation was deletable outside scan_prune'; END IF;
  -- The mirror flag does not open observations, and the observation flag does not open recent rows or updates.
  PERFORM set_config('vie.scan_mirror_prune', 'on', true);
  v_refused := false;
  BEGIN
    DELETE FROM vie.volume_baseline_observations WHERE policy_version = 'smoke-045' AND observation_open_time = v_obs_old;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'mirror prune flag opened baseline observations'; END IF;
  PERFORM set_config('vie.scan_mirror_prune', 'off', true);
  PERFORM set_config('vie.baseline_observation_prune', 'on', true);
  v_refused := false;
  BEGIN
    DELETE FROM vie.volume_baseline_observations WHERE policy_version = 'smoke-045' AND observation_open_time = v_obs_new;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'recent observation was deletable'; END IF;
  v_refused := false;
  BEGIN
    UPDATE vie.volume_baseline_observations SET status_reason = 'x' WHERE policy_version = 'smoke-045' AND observation_open_time = v_obs_old;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'observation was updatable'; END IF;
  v_refused := false;
  BEGIN
    DELETE FROM vie.market_candles WHERE series_id = v_series AND open_time = v_old;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'observation prune flag opened market_candles'; END IF;
  PERFORM set_config('vie.baseline_observation_prune', 'off', true);

  -- Outside scan_prune an old mirror row is still append-only.
  v_refused := false;
  BEGIN
    DELETE FROM vie.market_candles WHERE series_id = v_series AND open_time = v_old;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'old mirror row was deletable outside scan_prune'; END IF;

  -- With the prune flag, a recent mirror row is still refused, and updates are always refused.
  PERFORM set_config('vie.scan_mirror_prune', 'on', true);
  v_refused := false;
  BEGIN
    DELETE FROM vie.market_candles WHERE series_id = v_series AND open_time = v_new;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'recent mirror row was deletable'; END IF;
  v_refused := false;
  BEGIN
    UPDATE vie.market_candles SET close_price = close_price WHERE series_id = v_series AND open_time = v_old;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'mirror row was updatable'; END IF;
  v_refused := false;
  BEGIN
    DELETE FROM vie.market_candles mc USING vie.candle_series cs
     WHERE cs.series_id = mc.series_id AND cs.timeframe = '1d';
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused AND v_daily > 0 THEN RAISE EXCEPTION 'daily candles were deletable'; END IF;
  PERFORM set_config('vie.scan_mirror_prune', 'off', true);

  -- Release safety: applying 045 deletes nothing new until the owner enables each policy.
  v_result := vie.scan_prune();
  IF (v_result->>'mirrorCandles')::int <> 0 OR (v_result->>'baselineObservations')::int <> 0
     OR (v_result->>'mirrorRetention')::boolean OR (v_result->>'observationRetention')::boolean THEN
    RAISE EXCEPTION 'scan_prune deleted mirror rows or observations with retention disabled: %', v_result;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.market_candles WHERE series_id = v_series AND open_time = v_old)
     OR NOT EXISTS (SELECT 1 FROM vie.volume_baseline_observations WHERE policy_version = 'smoke-045' AND observation_open_time = v_obs_old) THEN
    RAISE EXCEPTION 'a disabled retention policy deleted rows';
  END IF;
  -- The prune flag alone does not open the guard while the policy is disabled.
  PERFORM set_config('vie.scan_mirror_prune', 'on', true);
  v_refused := false;
  BEGIN
    DELETE FROM vie.market_candles WHERE series_id = v_series AND open_time = v_old;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'prune flag opened the mirror guard with the policy disabled'; END IF;
  PERFORM set_config('vie.scan_mirror_prune', 'off', true);
  -- Enabling requires backup evidence; the decision log is append-only.
  v_refused := false;
  BEGIN
    PERFORM vie.set_retention_policy('scan_mirror_5m', true, 'smoke-045', 'smoke: enable without evidence', NULL);
  EXCEPTION WHEN check_violation THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'retention was enabled without backup evidence'; END IF;
  PERFORM vie.set_retention_policy('scan_mirror_5m', true, 'smoke-045', 'smoke: enable mirror retention', 'backup smoke-045 verified');
  PERFORM vie.set_retention_policy('baseline_observations', true, 'smoke-045', 'smoke: enable observation retention', 'backup smoke-045 verified');
  v_refused := false;
  BEGIN
    UPDATE vie.retention_policy_changes SET enabled = false;
  EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'retention decisions were updatable'; END IF;
  IF has_function_privilege('vie_product_app', 'vie.set_retention_policy(text, boolean, text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'the product role can change retention policy';
  END IF;

  v_result := vie.scan_prune();
  IF NOT (v_result ? 'mirrorCandles') OR (v_result->>'mirrorCandles')::int < 1 THEN
    RAISE EXCEPTION 'scan_prune did not report pruned mirror rows: %', v_result;
  END IF;
  IF EXISTS (SELECT 1 FROM vie.market_candles WHERE series_id = v_series AND open_time = v_old) THEN
    RAISE EXCEPTION 'old mirror row survived scan_prune';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.market_candles WHERE series_id = v_series AND open_time = v_new) THEN
    RAISE EXCEPTION 'recent mirror row was pruned';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_bars WHERE market_id = v_market AND open_time = v_old) THEN
    RAISE EXCEPTION 'scan_bars inside its retention was pruned';
  END IF;
  IF NOT (v_result ? 'baselineObservations') OR (v_result->>'baselineObservations')::int < 1 THEN
    RAISE EXCEPTION 'scan_prune did not report pruned observations: %', v_result;
  END IF;
  IF EXISTS (SELECT 1 FROM vie.volume_baseline_observations WHERE policy_version = 'smoke-045' AND observation_open_time = v_obs_old) THEN
    RAISE EXCEPTION 'old observation survived scan_prune';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.volume_baseline_observations WHERE policy_version = 'smoke-045' AND observation_open_time = v_obs_new) THEN
    RAISE EXCEPTION 'recent observation was pruned';
  END IF;
  IF coalesce(current_setting('vie.baseline_observation_prune', true), '') = 'on' THEN
    RAISE EXCEPTION 'scan_prune left the observation prune flag on';
  END IF;
  SELECT count(*) INTO v_daily_after FROM vie.market_candles mc JOIN vie.candle_series cs USING (series_id) WHERE cs.timeframe = '1d';
  IF v_daily_after <> v_daily THEN RAISE EXCEPTION 'scan_prune removed daily candles'; END IF;
  IF coalesce(current_setting('vie.scan_mirror_prune', true), '') = 'on' THEN
    RAISE EXCEPTION 'scan_prune left the prune flag on';
  END IF;
END
$test$;
ROLLBACK;
