-- Migration 046 rollback smoke: the 031 mirror trigger and lookup index are back, the view,
-- diagnostics and constraint are gone, and a new scanner bar is mirrored again (rolled back).
\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE v_market INTEGER; v_series UUID; v_t TIMESTAMPTZ;
BEGIN
  IF to_regclass('vie.market_candles_resolved') IS NOT NULL THEN RAISE EXCEPTION 'resolved view still present'; END IF;
  IF to_regprocedure('vie.storage_diagnostics()') IS NOT NULL THEN RAISE EXCEPTION 'diagnostics still present'; END IF;
  IF to_regclass('vie.market_candles_baseline_5m_lookup') IS NULL THEN RAISE EXCEPTION 'lookup index not restored'; END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scan_settings_bar_retention_covers_baseline_ck') THEN RAISE EXCEPTION 'constraint still present'; END IF;
  SELECT sm.market_id, sm.series_5m_id INTO v_market, v_series
    FROM vie.scan_markets sm WHERE sm.active AND sm.series_5m_id IS NOT NULL ORDER BY sm.market_id LIMIT 1;
  v_t := to_timestamp(floor(extract(epoch FROM now() - interval '3 hours') / 300) * 300);
  INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
  VALUES (v_market, v_t, 100, 101, 99, 100.5, 10, 1005, 3, now()) ON CONFLICT DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM vie.market_candles WHERE series_id = v_series AND open_time = v_t) THEN RAISE EXCEPTION 'mirror trigger not restored'; END IF;
END
$test$;
ROLLBACK;
