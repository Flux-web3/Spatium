-- Pre-019 fixture: prove the crypto-only migration deactivates an already-active tokenized equity.
\set ON_ERROR_STOP on
DO $$
BEGIN
  PERFORM vie.scan_apply_tickers(
    'binance','spot',
    '[{"symbol":"NVDAUSDT","quoteVolume":"90000000","lastPrice":"140"},
      {"symbol":"BTCUSDT","quoteVolume":"100000000","lastPrice":"90000"}]'::jsonb,
    clock_timestamp()
  );
  IF NOT EXISTS (SELECT 1 FROM vie.scan_markets WHERE venue='binance' AND product_type='spot' AND symbol='NVDAUSDT' AND active) THEN
    RAISE EXCEPTION 'pre-019 fixture did not create an active tokenized-equity market';
  END IF;
END
$$;
