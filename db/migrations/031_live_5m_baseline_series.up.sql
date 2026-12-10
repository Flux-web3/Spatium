-- Migration 031: persist the live scanner's closed 5m candles as a provenance-tagged
-- research series so the VIE-001 v2 engine can compute and hash same-UTC-slot baselines.
ALTER TABLE vie.scan_markets
  ADD COLUMN series_5m_id UUID REFERENCES vie.candle_series(series_id);

INSERT INTO vie.candle_series (
  venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint,
  entitlement_id, purpose, collection_enabled, forward_evaluation_enabled
)
SELECT sm.venue, sm.product_type, sm.symbol, '5m', 'exchange_rest', daily.provider,
       CASE sm.venue || ':' || sm.product_type
         WHEN 'binance:spot' THEN 'https://api.binance.com/api/v3/klines'
         WHEN 'binance:linear_perpetual' THEN 'https://fapi.binance.com/fapi/v1/klines'
         WHEN 'bybit:spot' THEN 'https://api.bybit.com/v5/market/kline'
         WHEN 'bybit:linear_perpetual' THEN 'https://api.bybit.com/v5/market/kline'
       END,
       vie.scan_entitlement(sm.venue, sm.product_type, 'private_forward_research'),
       'private_forward_research', false, false
  FROM vie.scan_markets sm
  JOIN vie.candle_series daily ON daily.series_id = sm.series_1d_id
 WHERE sm.active
   AND vie.scan_entitlement(sm.venue, sm.product_type, 'private_forward_research') IS NOT NULL
ON CONFLICT (venue, product_type, symbol, timeframe, source_kind, purpose) DO NOTHING;

UPDATE vie.scan_markets sm
   SET series_5m_id = cs.series_id
  FROM vie.candle_series cs
 WHERE cs.venue = sm.venue AND cs.product_type = sm.product_type AND cs.symbol = sm.symbol
   AND cs.timeframe = '5m' AND cs.source_kind = 'exchange_rest'
   AND cs.purpose = 'private_forward_research'
   AND sm.active AND sm.series_5m_id IS NULL;

-- Automatically attach a 5m research mirror when a scanner market is added or activated.
CREATE OR REPLACE FUNCTION vie.scan_ensure_baseline_series() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  daily vie.candle_series;
  entitlement UUID;
  endpoint TEXT;
  sid UUID;
BEGIN
  IF NOT NEW.active OR NEW.series_5m_id IS NOT NULL OR NEW.series_1d_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO daily FROM vie.candle_series WHERE series_id=NEW.series_1d_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  entitlement:=vie.scan_entitlement(NEW.venue,NEW.product_type,'private_forward_research');
  IF entitlement IS NULL THEN RETURN NEW; END IF;
  endpoint:=CASE NEW.venue || ':' || NEW.product_type
    WHEN 'binance:spot' THEN 'https://api.binance.com/api/v3/klines'
    WHEN 'binance:linear_perpetual' THEN 'https://fapi.binance.com/fapi/v1/klines'
    WHEN 'bybit:spot' THEN 'https://api.bybit.com/v5/market/kline'
    WHEN 'bybit:linear_perpetual' THEN 'https://api.bybit.com/v5/market/kline'
  END;
  INSERT INTO vie.candle_series (
    venue,product_type,symbol,timeframe,source_kind,provider,source_endpoint,entitlement_id,
    purpose,collection_enabled,forward_evaluation_enabled
  ) VALUES (
    NEW.venue,NEW.product_type,NEW.symbol,'5m','exchange_rest',daily.provider,endpoint,entitlement,
    'private_forward_research',false,false
  ) ON CONFLICT (venue,product_type,symbol,timeframe,source_kind,purpose) DO NOTHING;
  SELECT series_id INTO sid FROM vie.candle_series
   WHERE venue=NEW.venue AND product_type=NEW.product_type AND symbol=NEW.symbol
     AND timeframe='5m' AND source_kind='exchange_rest' AND purpose='private_forward_research';
  UPDATE vie.scan_markets SET series_5m_id=sid WHERE market_id=NEW.market_id AND series_5m_id IS NULL;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION vie.scan_ensure_baseline_series() FROM PUBLIC;

CREATE TRIGGER scan_markets_ensure_baseline_series
AFTER INSERT OR UPDATE OF active, series_1d_id ON vie.scan_markets
FOR EACH ROW EXECUTE FUNCTION vie.scan_ensure_baseline_series();

CREATE OR REPLACE FUNCTION vie.scan_mirror_baseline_candle() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  m RECORD;
  endpoint TEXT;
BEGIN
  SELECT series_5m_id, venue, product_type INTO m
    FROM vie.scan_markets WHERE market_id = NEW.market_id;
  IF m.series_5m_id IS NULL THEN RETURN NEW; END IF;
  endpoint := CASE m.venue || ':' || m.product_type
    WHEN 'binance:spot' THEN 'https://api.binance.com/api/v3/klines'
    WHEN 'binance:linear_perpetual' THEN 'https://fapi.binance.com/fapi/v1/klines'
    WHEN 'bybit:spot' THEN 'https://api.bybit.com/v5/market/kline'
    WHEN 'bybit:linear_perpetual' THEN 'https://api.bybit.com/v5/market/kline'
  END;
  INSERT INTO vie.market_candles (
    series_id, open_time, close_time, open_price, high_price, low_price, close_price,
    base_volume, quote_volume, trade_count, source_endpoint, fetched_at
  ) VALUES (
    m.series_5m_id, NEW.open_time, NEW.open_time + interval '5 minutes',
    NEW.open_price, NEW.high_price, NEW.low_price, NEW.close_price,
    NEW.base_volume, NEW.quote_volume, NEW.trade_count, endpoint, NEW.fetched_at
  ) ON CONFLICT (series_id, open_time) DO NOTHING;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION vie.scan_mirror_baseline_candle() FROM PUBLIC;

CREATE TRIGGER scan_bars_mirror_baseline
AFTER INSERT OR UPDATE OF open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at
ON vie.scan_bars FOR EACH ROW EXECUTE FUNCTION vie.scan_mirror_baseline_candle();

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

-- Register the V2 proposal as provisional. This is not an owner/provider approval.
INSERT INTO vie.baseline_policies (
  policy_hash, policy_id, policy_version, policy_schema, status, purpose, document, approval, registered_by
) VALUES (
  'f7aaa033e8c30780c60f1d6062e34fd3ff7e25f0eb279ec76aa277b59c4cf547',
  'vie-baseline', 'vie-baseline-v2-proposed-1', 'vie-baseline-policy-v2',
  'provisional', 'production_candidate',
  '{
    "schema":"vie-baseline-policy-v2","policyId":"vie-baseline","version":"vie-baseline-v2-proposed-1",
    "status":"provisional","approval":null,"purpose":"production_candidate","statistic":"arithmetic_mean",
    "lookbackCalendarDays":7,"alignment":"same_utc_slot","timestamps":"utc_epoch_ms_open_time_grid",
    "minimumEligibleSamples":5,
    "timeframes":{"1m":"supported","5m":"supported","15m":"supported","1h":"supported","4h":"supported","1d":"unsupported_insufficient_sample"},
    "currentWindow":{"partial":"exclude","maxCurrentAgeMs":null},"missing":"exclude_never_zero",
    "maintenance":"exclude_with_reason","stale":"exclude_with_reason","unverifiedMapping":"exclude_with_reason",
    "measuredZero":"eligible","outliers":{"mode":"diagnostic_only","madThreshold":"5"},
    "floor":{"minimumBaselineValue":null},"volume":{"measure":"quote_turnover","provenance":"candle"},
    "zeroBaseline":"suppress_relative_volume","recalculation":"new_policy_version_never_rewrite"
  }'::jsonb,
  NULL, 'spatium-migration-031'
) ON CONFLICT (policy_version) DO NOTHING;

CREATE INDEX IF NOT EXISTS market_candles_baseline_5m_lookup
  ON vie.market_candles (series_id, open_time DESC);

INSERT INTO vie.schema_migrations(version) VALUES ('031_live_5m_baseline_series');
