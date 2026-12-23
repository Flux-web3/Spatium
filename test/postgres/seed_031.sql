-- Pre-031 TEST FIXTURE (synthetic, test database only): one completed 5m scan bar for an
-- active market, so migration 031's eight-day mirror backfill has something to copy.
-- These rows are not market data and never leave the disposable validation container.
\set ON_ERROR_STOP on
DO $$
DECLARE v_market INTEGER; v_open TIMESTAMPTZ;
BEGIN
  -- Pick a market that migration 031 will link to a collection-enabled, rights-gated 5m series.
  SELECT sm.market_id INTO v_market
    FROM vie.scan_markets sm
    JOIN vie.candle_series daily ON daily.series_id = sm.series_1d_id
   WHERE sm.active
     AND vie.scan_entitlement(sm.venue, sm.product_type, 'private_forward_research') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM vie.candle_series c
                      WHERE c.venue = sm.venue AND c.product_type = sm.product_type AND c.symbol = sm.symbol
                        AND c.timeframe = '5m' AND c.source_kind = 'exchange_rest'
                        AND c.purpose = 'private_forward_research' AND NOT c.collection_enabled)
   ORDER BY sm.market_id LIMIT 1;
  IF v_market IS NULL THEN RAISE EXCEPTION 'pre-031 fixture needs an active scan market'; END IF;
  v_open := to_timestamp(floor(extract(epoch FROM now() - interval '1 hour') / 300) * 300);
  INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price,
                             base_volume, quote_volume, trade_count, fetched_at)
  VALUES (v_market, v_open, 100, 101, 99, 100.5, 10, 1005, 3, now())
  ON CONFLICT DO NOTHING;
END
$$;
