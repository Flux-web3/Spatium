-- Roll back migration 019. Historical market data and surge events are retained.
UPDATE vie_app.market_alerts
   SET audience='public',
       payload=COALESCE(payload,'{}'::jsonb) - 'assetClassExcluded' - 'exclusionMigration'
 WHERE payload ? 'assetClassExcluded';

UPDATE vie.volume_surge_events
   SET settings=COALESCE(settings,'{}'::jsonb) - 'assetClassExcluded' - 'exclusionMigration'
 WHERE COALESCE(settings,'{}'::jsonb) ? 'assetClassExcluded';

CREATE OR REPLACE FUNCTION vie.scan_excluded_base(p_base TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_base IN ('USDC', 'FDUSD', 'TUSD', 'BUSD', 'DAI', 'USDP', 'USDE', 'USD1', 'PYUSD', 'EUR', 'EURI', 'AEUR', 'USDS', 'RLUSD',
                    'USDD', 'GUSD', 'BFUSD', 'USD0', 'XUSD', 'EURC', 'UST', 'SUSD', 'LUSD', 'FRAX', 'GBP', 'TRY', 'BRL')
      OR p_base ~ '[0-9][LS]$';
$$;

CREATE OR REPLACE FUNCTION vie.scan_rank_tickers(p_venue TEXT, p_payload JSONB, p_min_quote_volume NUMERIC)
RETURNS TABLE (symbol TEXT, quote_volume NUMERIC, last_price NUMERIC, rnk INTEGER)
LANGUAGE sql IMMUTABLE AS $$
  SELECT raw.symbol, n.qv, n.lp, (row_number() OVER (ORDER BY n.qv DESC, raw.symbol))::integer
    FROM (
      SELECT t ->> 'symbol' AS symbol,
             CASE WHEN p_venue = 'binance' THEN t ->> 'quoteVolume' ELSE t ->> 'turnover24h' END AS qv_text,
             t ->> 'lastPrice' AS lp_text
        FROM jsonb_array_elements(CASE WHEN p_venue = 'binance' AND jsonb_typeof(p_payload) = 'array' THEN p_payload
                                       WHEN p_venue = 'bybit' AND jsonb_typeof(p_payload -> 'result' -> 'list') = 'array' THEN p_payload -> 'result' -> 'list'
                                       ELSE '[]'::jsonb END) t
    ) raw
    CROSS JOIN LATERAL (SELECT CASE WHEN raw.qv_text ~ '^[0-9]+(\.[0-9]+)?$' THEN raw.qv_text::numeric END AS qv,
                               CASE WHEN raw.lp_text ~ '^[0-9]+(\.[0-9]+)?$' AND raw.lp_text::numeric > 0 THEN raw.lp_text::numeric END AS lp) n
   WHERE raw.symbol ~ '^[A-Z0-9]{2,26}USDT$' AND NOT vie.scan_excluded_base(left(raw.symbol, -4))
     AND n.qv IS NOT NULL AND n.lp IS NOT NULL AND n.qv >= p_min_quote_volume;
$$;

DROP TABLE vie.scan_excluded_bases;
DELETE FROM vie.schema_migrations WHERE version='019_crypto_only_market_universe';
