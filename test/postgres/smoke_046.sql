-- Migration 046 smoke (synthetic rows in the disposable validation database only, rolled back).
-- New scanner bars are no longer copied into vie.market_candles, yet the 5m research series is
-- still readable through vie.market_candles_resolved; a stored row wins over a derived one; the
-- duplicate index is gone; retention under 9 days is refused; diagnostics run.
\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE
  v_market INTEGER; v_series UUID; v_t TIMESTAMPTZ; v_t2 TIMESTAMPTZ; v_n BIGINT; v_src TEXT; v_refused BOOLEAN; v_diag JSONB;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scan_bars_mirror_baseline') THEN RAISE EXCEPTION 'mirror trigger still present'; END IF;
  IF to_regclass('vie.market_candles_baseline_5m_lookup') IS NOT NULL THEN RAISE EXCEPTION 'duplicate DESC index still present'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'vie.market_candles_resolved'::regclass AND 'security_invoker=true' = ANY(reloptions)) THEN
    RAISE EXCEPTION 'resolved view must be security_invoker';
  END IF;
  IF has_table_privilege('public', 'vie.market_candles_resolved', 'SELECT') THEN RAISE EXCEPTION 'PUBLIC can read the resolved view'; END IF;

  SELECT sm.market_id, sm.series_5m_id INTO v_market, v_series
    FROM vie.scan_markets sm WHERE sm.active AND sm.series_5m_id IS NOT NULL ORDER BY sm.market_id LIMIT 1;
  IF v_series IS NULL THEN RAISE EXCEPTION 'smoke 046 needs an active market with a 5m series'; END IF;
  v_t := to_timestamp(floor(extract(epoch FROM now() - interval '2 hours') / 300) * 300);
  v_t2 := v_t - interval '5 minutes';
  INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
  VALUES (v_market, v_t, 100, 101, 99, 100.5, 10, 1005, 3, now()), (v_market, v_t2, 100, 101, 99, 100.5, 10, 1005, 3, now())
  ON CONFLICT DO NOTHING;

  IF EXISTS (SELECT 1 FROM vie.market_candles WHERE series_id = v_series AND open_time IN (v_t, v_t2)) THEN
    RAISE EXCEPTION 'scan bar was still copied into market_candles';
  END IF;
  SELECT count(*), min(storage) INTO v_n, v_src FROM vie.market_candles_resolved WHERE series_id = v_series AND open_time = v_t;
  IF v_n <> 1 OR v_src <> 'scan_bars' THEN RAISE EXCEPTION 'derived bar not readable once (n=%, storage=%)', v_n, v_src; END IF;
  IF (SELECT close_time - open_time FROM vie.market_candles_resolved WHERE series_id = v_series AND open_time = v_t) <> interval '5 minutes' THEN
    RAISE EXCEPTION 'derived close_time wrong';
  END IF;
  IF (SELECT source_endpoint FROM vie.market_candles_resolved WHERE series_id = v_series AND open_time = v_t)
     IS DISTINCT FROM (SELECT source_endpoint FROM vie.candle_series WHERE series_id = v_series) THEN
    RAISE EXCEPTION 'derived source_endpoint must be the series endpoint';
  END IF;

  -- A stored row for the same open_time wins and the bar is not read twice.
  INSERT INTO vie.market_candles (series_id, open_time, close_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, source_endpoint, fetched_at)
  SELECT v_series, v_t2, v_t2 + interval '5 minutes', 100, 101, 99, 100.5, 10, 1005, 3, cs.source_endpoint, now() FROM vie.candle_series cs WHERE cs.series_id = v_series;
  SELECT count(*), min(storage) INTO v_n, v_src FROM vie.market_candles_resolved WHERE series_id = v_series AND open_time = v_t2;
  IF v_n <> 1 OR v_src <> 'stored' THEN RAISE EXCEPTION 'stored row must win (n=%, storage=%)', v_n, v_src; END IF;

  -- Non-mirror series are unchanged: every stored row of other series is visible exactly once.
  IF (SELECT count(*) FROM vie.market_candles_resolved r WHERE r.storage = 'stored') <> (SELECT count(*) FROM vie.market_candles) THEN
    RAISE EXCEPTION 'stored rows missing from the resolved view';
  END IF;

  v_refused := false;
  BEGIN
    UPDATE vie.scan_settings SET bar_retention_days = 8;
  EXCEPTION WHEN check_violation THEN v_refused := true;
  END;
  IF NOT v_refused THEN RAISE EXCEPTION 'bar_retention_days under 9 accepted'; END IF;

  v_diag := vie.storage_diagnostics();
  IF (v_diag ->> 'mirrorTriggerPresent')::boolean THEN RAISE EXCEPTION 'diagnostics report the trigger present'; END IF;
  IF (v_diag ->> 'databaseBytes')::bigint <= 0 OR NOT (v_diag ? 'storedMirrorRowsDuplicatingScanBars') THEN RAISE EXCEPTION 'diagnostics incomplete: %', v_diag; END IF;
  IF has_function_privilege('public', 'vie.storage_diagnostics()', 'EXECUTE') THEN RAISE EXCEPTION 'PUBLIC can run storage diagnostics'; END IF;
END
$test$;
ROLLBACK;
