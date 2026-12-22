-- Owner-run recovery after rolling back 046 (051..046 down) while the production application serves.
-- 046 down restores the scan_bars -> market_candles 5m mirror trigger for NEW bars only; bars written
-- while 046 was applied are missing for the production baseline reader. This re-mirrors the eight-day
-- window that reader uses, from scan_bars. Insert-only and idempotent (ON CONFLICT DO NOTHING): it never
-- updates or deletes, and running it twice changes nothing. Rehearsed in
-- test/integration/release-rollback.integration.mjs (RR3). Not part of a normal release.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Backfill only the eight-day window required by the seven-day baseline and current-slot evaluation.
INSERT INTO vie.market_candles (
  series_id, open_time, close_time, open_price, high_price, low_price, close_price,
  base_volume, quote_volume, trade_count, source_endpoint, fetched_at
)
SELECT sm.series_5m_id, b.open_time, b.open_time + interval '5 minutes',
       b.open_price, b.high_price, b.low_price, b.close_price,
       b.base_volume, b.quote_volume, b.trade_count,
       CASE sm.venue || ':' || sm.product_type
         WHEN 'binance:spot' THEN 'https://api.binance.com/api/v3/klines'
         WHEN 'binance:linear_perpetual' THEN 'https://fapi.binance.com/fapi/v1/klines'
         WHEN 'bybit:spot' THEN 'https://api.bybit.com/v5/market/kline'
         WHEN 'bybit:linear_perpetual' THEN 'https://api.bybit.com/v5/market/kline'
       END,
       b.fetched_at
  FROM vie.scan_bars b
  JOIN vie.scan_markets sm ON sm.market_id = b.market_id
 WHERE sm.series_5m_id IS NOT NULL
   AND b.open_time >= now() - interval '8 days'
ON CONFLICT (series_id, open_time) DO NOTHING;
COMMIT;
