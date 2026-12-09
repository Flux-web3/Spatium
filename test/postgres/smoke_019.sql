BEGIN;

DO $$
DECLARE
  v_count INTEGER;
  v_symbols TEXT[];
  v_market INTEGER; v_series UUID;
  v_payload JSONB := jsonb_build_array(
    jsonb_build_object('symbol','BTCUSDT','quoteVolume','1000000','lastPrice','90000'),
    jsonb_build_object('symbol','ETHUSDT','quoteVolume','500000','lastPrice','3000'),
    jsonb_build_object('symbol','NVDAUSDT','quoteVolume','9000000','lastPrice','140'),
    jsonb_build_object('symbol','SOXLUSDT','quoteVolume','8000000','lastPrice','60'),
    jsonb_build_object('symbol','XAUUSDT','quoteVolume','7000000','lastPrice','2600'),
    jsonb_build_object('symbol','NVDABUSDT','quoteVolume','6000000','lastPrice','140'),
    jsonb_build_object('symbol','COINXUSDT','quoteVolume','5000000','lastPrice','200'),
    jsonb_build_object('symbol','RWUSDUSDT','quoteVolume','4000000','lastPrice','1'),
    jsonb_build_object('symbol','USDCUSDT','quoteVolume','3000000','lastPrice','1')
  );
BEGIN
  SELECT market_id,series_1d_id INTO v_market,v_series FROM vie.scan_markets
   WHERE venue='binance' AND product_type='spot' AND symbol='NVDAUSDT';
  IF v_market IS NULL OR v_series IS NULL THEN RAISE EXCEPTION 'pre-existing excluded market fixture missing'; END IF;
  IF EXISTS (SELECT 1 FROM vie.scan_markets WHERE market_id=v_market AND active) THEN
    RAISE EXCEPTION 'migration 019 did not deactivate the pre-existing non-crypto market';
  END IF;
  IF EXISTS (SELECT 1 FROM vie.candle_series WHERE series_id=v_series AND (collection_enabled OR forward_evaluation_enabled)) THEN
    RAISE EXCEPTION 'migration 019 did not disable collection and forward evaluation for the excluded market';
  END IF;

  IF NOT vie.scan_excluded_base('NVDA') OR NOT vie.scan_excluded_base('SOXL')
     OR NOT vie.scan_excluded_base('XAU') OR NOT vie.scan_excluded_base('NVDAB')
     OR NOT vie.scan_excluded_base('COINX') OR NOT vie.scan_excluded_base('RWUSD')
     OR NOT vie.scan_excluded_base('USDC') THEN
    RAISE EXCEPTION 'known non-crypto assets and stablecoins must be excluded';
  END IF;
  IF vie.scan_excluded_base('BTC') OR vie.scan_excluded_base('ETH') THEN
    RAISE EXCEPTION 'major crypto assets must remain eligible';
  END IF;

  SELECT count(*),array_agg(symbol ORDER BY symbol)
    INTO v_count,v_symbols
    FROM vie.scan_rank_tickers('binance',v_payload,0);
  IF v_count<>2 OR v_symbols<>ARRAY['BTCUSDT','ETHUSDT']::TEXT[] THEN
    RAISE EXCEPTION 'crypto-only ticker ranking returned unexpected symbols: %',v_symbols;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM vie.scan_excluded_bases WHERE base_asset='TSLA' AND asset_class='equity' AND enabled)
     OR NOT EXISTS (SELECT 1 FROM vie.scan_excluded_bases WHERE base_asset='QQQ' AND asset_class='etf' AND enabled)
     OR NOT EXISTS (SELECT 1 FROM vie.scan_excluded_bases WHERE base_asset='XAG' AND asset_class='commodity' AND enabled) THEN
    RAISE EXCEPTION 'exclusion registry is missing required asset classifications';
  END IF;
END
$$;

ROLLBACK;
