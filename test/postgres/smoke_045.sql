-- Migration 045 smoke (synthetic rows in the disposable validation database only, rolled back).
-- Old 5m baseline mirror rows are pruned by vie.scan_prune(); recent mirror rows, daily candles
-- and every row outside scan_prune stay append-only.
\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE
  v_market INTEGER; v_series UUID; v_old TIMESTAMPTZ; v_new TIMESTAMPTZ; v_daily BIGINT; v_daily_after BIGINT;
  v_result JSONB; v_refused BOOLEAN;
BEGIN
  IF vie.scan_mirror_retention_days() <> 10 THEN RAISE EXCEPTION 'unexpected mirror retention'; END IF;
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
    RAISE EXCEPTION 'scan_bars inside its 34-day retention was pruned';
  END IF;
  SELECT count(*) INTO v_daily_after FROM vie.market_candles mc JOIN vie.candle_series cs USING (series_id) WHERE cs.timeframe = '1d';
  IF v_daily_after <> v_daily THEN RAISE EXCEPTION 'scan_prune removed daily candles'; END IF;
  IF coalesce(current_setting('vie.scan_mirror_prune', true), '') = 'on' THEN
    RAISE EXCEPTION 'scan_prune left the prune flag on';
  END IF;
END
$test$;
ROLLBACK;
