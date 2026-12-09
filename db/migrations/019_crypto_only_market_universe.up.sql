-- Migration 019: keep the live market universe crypto-only.
-- Exchange 24h ticker payloads alone do not identify tokenized equities, ETFs or commodity contracts.
-- Maintain an explicit exclusion registry and apply it before ranking/activation.

CREATE TABLE vie.scan_excluded_bases (
  base_asset TEXT PRIMARY KEY CHECK (base_asset ~ '^[A-Z0-9]{2,26}$'),
  asset_class TEXT NOT NULL CHECK (asset_class IN ('equity','etf','tokenized_equity','commodity','stablecoin')),
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 240),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO vie.scan_excluded_bases (base_asset,asset_class,reason) VALUES
  ('NVDA','equity','NVIDIA common stock'),
  ('SNDK','equity','Sandisk common stock'),
  ('SKHYNIX','equity','SK Hynix common stock'),
  ('MU','equity','Micron Technology common stock'),
  ('TSLA','equity','Tesla common stock'),
  ('MSTR','equity','Strategy common stock'),
  ('SOXL','etf','Direxion semiconductor bull ETF'),
  ('SOXS','etf','Direxion semiconductor bear ETF'),
  ('QQQ','etf','Nasdaq-100 ETF'),
  ('KORU','etf','Korea leveraged ETF'),
  ('SPCX','tokenized_equity','SpaceX-linked tokenized equity'),
  ('SKHY','tokenized_equity','SK Hynix-linked tokenized equity'),
  ('NVDAB','tokenized_equity','NVIDIA-linked tokenized equity'),
  ('SOXLB','tokenized_equity','SOXL-linked tokenized equity'),
  ('SPCXB','tokenized_equity','SpaceX-linked tokenized equity'),
  ('COINX','tokenized_equity','Coinbase-linked tokenized equity'),
  ('HOODX','tokenized_equity','Robinhood-linked tokenized equity'),
  ('XAU','commodity','Gold-linked contract, not a crypto asset'),
  ('XAG','commodity','Silver-linked contract, not a crypto asset'),
  ('BZ','commodity','Brent crude oil contract'),
  ('CL','commodity','WTI crude oil contract'),
  ('XAUT','commodity','Gold-backed token excluded from crypto-only market universe'),
  ('RWUSD','stablecoin','USD stablecoin excluded from directional crypto market universe')
ON CONFLICT (base_asset) DO UPDATE
  SET asset_class=EXCLUDED.asset_class,reason=EXCLUDED.reason,enabled=TRUE,updated_at=now();

CREATE OR REPLACE FUNCTION vie.scan_excluded_base(p_base TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT upper(btrim(COALESCE(p_base,''))) IN (
    'USDC','FDUSD','TUSD','BUSD','DAI','USDP','USDE','USD1','PYUSD','EUR','EURI','AEUR','USDS','RLUSD',
    'USDD','GUSD','BFUSD','USD0','XUSD','EURC','UST','SUSD','LUSD','FRAX','GBP','TRY','BRL'
  )
  OR upper(btrim(COALESCE(p_base,''))) ~ '[0-9][LS]$'
  OR EXISTS (
    SELECT 1 FROM vie.scan_excluded_bases x
     WHERE x.base_asset=upper(btrim(COALESCE(p_base,''))) AND x.enabled
  );
$$;

CREATE OR REPLACE FUNCTION vie.scan_rank_tickers(p_venue TEXT, p_payload JSONB, p_min_quote_volume NUMERIC)
RETURNS TABLE (symbol TEXT, quote_volume NUMERIC, last_price NUMERIC, rnk INTEGER)
LANGUAGE sql STABLE AS $$
  SELECT raw.symbol, n.qv, n.lp, (row_number() OVER (ORDER BY n.qv DESC, raw.symbol))::integer
    FROM (
      SELECT t ->> 'symbol' AS symbol,
             CASE WHEN p_venue = 'binance' THEN t ->> 'quoteVolume' ELSE t ->> 'turnover24h' END AS qv_text,
             t ->> 'lastPrice' AS lp_text
        FROM jsonb_array_elements(CASE WHEN p_venue = 'binance' AND jsonb_typeof(p_payload) = 'array' THEN p_payload
                                       WHEN p_venue = 'bybit' AND jsonb_typeof(p_payload -> 'result' -> 'list') = 'array' THEN p_payload -> 'result' -> 'list'
                                       ELSE '[]'::jsonb END) t
    ) raw
    CROSS JOIN LATERAL (SELECT CASE WHEN raw.qv_text ~ '^[0-9]+([.][0-9]+)?$' THEN raw.qv_text::numeric END AS qv,
                               CASE WHEN raw.lp_text ~ '^[0-9]+([.][0-9]+)?$' AND raw.lp_text::numeric > 0 THEN raw.lp_text::numeric END AS lp) n
   WHERE raw.symbol ~ '^[A-Z0-9]{2,26}USDT$' AND NOT vie.scan_excluded_base(left(raw.symbol, -4))
     AND n.qv IS NOT NULL AND n.lp IS NOT NULL AND n.qv >= p_min_quote_volume;
$$;

-- Stop collecting newly excluded markets immediately. Keep historical bars/candles and surge events
-- for audit, but do not keep excluded markets active or continue their pending requests.
UPDATE vie.scan_markets m
   SET active=FALSE,rank=NULL,deactivated_at=COALESCE(deactivated_at,now())
 WHERE m.active AND EXISTS (SELECT 1 FROM vie.scan_excluded_bases x WHERE x.enabled AND x.base_asset=m.base_asset);

DELETE FROM vie.scan_requests r
 USING vie.scan_markets m
 WHERE r.market_id=m.market_id
   AND EXISTS (SELECT 1 FROM vie.scan_excluded_bases x WHERE x.enabled AND x.base_asset=m.base_asset);

UPDATE vie.candle_series s
   SET collection_enabled=FALSE,forward_evaluation_enabled=FALSE
 WHERE s.collection_enabled
   AND EXISTS (SELECT 1 FROM vie.scan_excluded_bases x WHERE x.enabled AND x.base_asset=left(s.symbol,-4));

UPDATE vie.volume_surge_events e
   SET settings=COALESCE(e.settings,'{}'::jsonb) || jsonb_build_object('assetClassExcluded',true,'exclusionMigration',19)
 WHERE EXISTS (SELECT 1 FROM vie.scan_markets m
                WHERE m.market_id=e.market_id
                  AND EXISTS (SELECT 1 FROM vie.scan_excluded_bases x WHERE x.enabled AND x.base_asset=m.base_asset));

-- Remove these alerts from public feed/fan-out. Previously sent Telegram messages cannot be recalled
-- by changing the database record; all future collection and publication is blocked for these assets.
UPDATE vie_app.market_alerts a
   SET audience='owner',
       fanned_out_at=COALESCE(a.fanned_out_at,now()),
       payload=COALESCE(a.payload,'{}'::jsonb) || jsonb_build_object('assetClassExcluded',true,'exclusionMigration',19)
 WHERE a.audience='public'
   AND EXISTS (SELECT 1 FROM vie.scan_excluded_bases x WHERE x.enabled AND x.base_asset=left(a.symbol,-4));

INSERT INTO vie.schema_migrations(version) VALUES ('019_crypto_only_market_universe');
