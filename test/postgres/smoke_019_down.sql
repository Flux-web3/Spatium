-- Migration 019 rollback smoke: removing the mutable registry must not reopen non-crypto ranking.
\set ON_ERROR_STOP on
DO $$
DECLARE v_count INTEGER; v_symbols TEXT[];
BEGIN
  IF NOT vie.scan_excluded_base('NVDA') OR NOT vie.scan_excluded_base('SOXL')
     OR NOT vie.scan_excluded_base('XAU') OR NOT vie.scan_excluded_base('USDC') THEN
    RAISE EXCEPTION 'crypto-only fallback deny-list was lost during rollback';
  END IF;
  SELECT count(*),array_agg(symbol ORDER BY symbol)
    INTO v_count,v_symbols
    FROM vie.scan_rank_tickers('binance',
      '[{"symbol":"BTCUSDT","quoteVolume":"1000000","lastPrice":"90000"},
        {"symbol":"NVDAUSDT","quoteVolume":"9000000","lastPrice":"140"},
        {"symbol":"SOXLUSDT","quoteVolume":"8000000","lastPrice":"60"}]'::jsonb,0);
  IF v_count<>1 OR v_symbols<>ARRAY['BTCUSDT']::TEXT[] THEN
    RAISE EXCEPTION 'rollback reintroduced non-crypto ticker candidates: %',v_symbols;
  END IF;
END
$$;
