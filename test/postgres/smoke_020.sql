-- Migration 020 smoke: product catalogue is scanner-scoped and metadata-only.
\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE v_market INTEGER; v_series UUID; v_count INTEGER;
BEGIN
  PERFORM vie.scan_apply_tickers(
    'binance','spot',
    '[{"symbol":"CATALOGUEUSDT","quoteVolume":"100000000","lastPrice":"1"},
      {"symbol":"BTCUSDT","quoteVolume":"90000000","lastPrice":"90000"}]'::jsonb,
    clock_timestamp()
  );
  SELECT market_id,series_1d_id INTO v_market,v_series
    FROM vie.scan_markets WHERE venue='binance' AND product_type='spot' AND symbol='CATALOGUEUSDT';
  IF v_market IS NULL OR v_series IS NULL THEN RAISE EXCEPTION 'scanner catalogue fixture was not created'; END IF;
  SELECT count(*) INTO v_count FROM vie_app.v_market_catalogue
   WHERE venue='binance' AND product_type='spot' AND symbol='CATALOGUEUSDT';
  IF NOT EXISTS (SELECT 1 FROM vie_app.v_market_catalogue WHERE venue='binance' AND product_type='spot' AND symbol='BTCUSDT') THEN
    RAISE EXCEPTION 'eligible crypto market missing from catalogue';
  END IF;
  IF EXISTS (SELECT 1 FROM vie_app.v_market_catalogue WHERE venue='binance' AND product_type='spot' AND symbol='NVDAUSDT') THEN
    RAISE EXCEPTION 'crypto-only excluded market leaked into product catalogue';
  END IF;
  IF v_count<>1 THEN RAISE EXCEPTION 'eligible scanner instrument missing from product catalogue'; END IF;
  IF (SELECT count(*) FROM information_schema.columns
       WHERE table_schema='vie_app' AND table_name='v_market_catalogue')<>4 THEN
    RAISE EXCEPTION 'catalogue view must expose exactly four metadata columns';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
       WHERE table_schema='vie_app' AND table_name='v_market_catalogue'
         AND column_name IN ('price','last_price','quote_volume','turnover','open_price','high_price','low_price','close_price','base_volume')) THEN
    RAISE EXCEPTION 'catalogue view exposes prohibited market values';
  END IF;
  IF NOT has_table_privilege('vie_product_app','vie_app.v_market_catalogue','SELECT') THEN
    RAISE EXCEPTION 'product role cannot read the scanner catalogue';
  END IF;
  IF has_table_privilege('vie_product_app','vie.scan_markets','SELECT')
     OR has_table_privilege('vie_product_app','vie.scan_bars','SELECT')
     OR has_table_privilege('vie_product_app','vie.candle_series','SELECT') THEN
    RAISE EXCEPTION 'product role can bypass the restricted catalogue view';
  END IF;
  UPDATE vie.candle_series SET collection_enabled=false,forward_evaluation_enabled=false WHERE series_id=v_series;
  IF EXISTS (SELECT 1 FROM vie_app.v_market_catalogue WHERE venue='binance' AND product_type='spot' AND symbol='CATALOGUEUSDT') THEN
    RAISE EXCEPTION 'catalogue includes a market whose collection is disabled';
  END IF;
END
$$;
ROLLBACK;
