-- Migration 046: align scanner daily-series upserts with provider-scoped candle_series identity from migration 039.
-- Without provider in this ON CONFLICT target, scan_apply_tickers fails with SQLSTATE 42P10
-- after migration 039 removes the old six-column unique constraint.
DO $preflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conrelid = 'vie.candle_series'::regclass
       AND conname = 'candle_series_identity'
       AND pg_get_constraintdef(oid) LIKE '%provider%'
  ) THEN
    RAISE EXCEPTION 'Migration 046 requires provider-scoped candle_series_identity from migration 039';
  END IF;
END;
$preflight$;

-- Migration 031's AFTER INSERT/UPDATE trigger also creates the 5m baseline mirror.
-- Replace its old six-column conflict target to match migration 039's provider-scoped identity.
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
    'private_forward_research',true,false
  ) ON CONFLICT (venue,product_type,symbol,timeframe,source_kind,purpose,provider) DO NOTHING;
  SELECT series_id INTO sid FROM vie.candle_series
   WHERE venue=NEW.venue AND product_type=NEW.product_type AND symbol=NEW.symbol
     AND timeframe='5m' AND source_kind='exchange_rest' AND purpose='private_forward_research';
  UPDATE vie.scan_markets SET series_5m_id=sid WHERE market_id=NEW.market_id AND series_5m_id IS NULL;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION vie.scan_ensure_baseline_series() FROM PUBLIC;

CREATE OR REPLACE FUNCTION vie.scan_apply_tickers(p_venue TEXT, p_product TEXT, p_payload JSONB, p_at TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s vie.scan_settings;
  v_entitlement UUID := vie.scan_entitlement(p_venue, p_product, 'private_forward_research', p_at);
  v_candidates INTEGER;
  v_active INTEGER;
  v_deactivated INTEGER;
  v_5m_from BIGINT;
  v_1d_from BIGINT;
  r RECORD;
  v_series UUID;
  v_endpoint TEXT;
BEGIN
  IF v_entitlement IS NULL THEN
    RAISE EXCEPTION 'Universe for %/% refused: no approved, current klines public_rest entitlement for private_forward_research', p_venue, p_product
      USING ERRCODE = '23514';
  END IF;
  SELECT * INTO s FROM vie.scan_settings;
  v_5m_from := ((extract(epoch FROM p_at) * 1000)::bigint / 300000) * 300000 - ((s.baseline_days + 1)::bigint * 86400000) - s.window_minutes::bigint * 60000;
  v_1d_from := ((extract(epoch FROM p_at) * 1000)::bigint / 86400000) * 86400000 - s.daily_history_days::bigint * 86400000;
  v_endpoint := CASE p_venue || ':' || p_product
    WHEN 'binance:spot' THEN 'https://api.binance.com/api/v3/klines'
    WHEN 'binance:linear_perpetual' THEN 'https://fapi.binance.com/fapi/v1/klines'
    WHEN 'bybit:spot' THEN 'https://api.bybit.com/v5/market/kline?category=spot'
    WHEN 'bybit:linear_perpetual' THEN 'https://api.bybit.com/v5/market/kline?category=linear' END;

  SELECT count(*) INTO v_candidates FROM vie.scan_rank_tickers(p_venue, p_payload, s.min_quote_volume_24h);

  -- Rank and price for every listed market; activation for the top N.
  UPDATE vie.scan_markets m SET rank = t.rnk, quote_volume_24h = t.quote_volume, last_price = t.last_price, ranked_at = p_at
    FROM vie.scan_rank_tickers(p_venue, p_payload, s.min_quote_volume_24h) t WHERE m.venue = p_venue AND m.product_type = p_product AND m.symbol = t.symbol;
  UPDATE vie.scan_markets m SET rank = NULL, ranked_at = p_at
   WHERE m.venue = p_venue AND m.product_type = p_product AND NOT EXISTS (SELECT 1 FROM vie.scan_rank_tickers(p_venue, p_payload, s.min_quote_volume_24h) t WHERE t.symbol = m.symbol);

  FOR r IN SELECT * FROM vie.scan_rank_tickers(p_venue, p_payload, s.min_quote_volume_24h) t WHERE t.rnk <= s.universe_size ORDER BY t.rnk LOOP
    INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset, rank, quote_volume_24h, last_price, ranked_at)
    VALUES (p_venue, p_product, r.symbol, left(r.symbol, -4), r.rnk, r.quote_volume, r.last_price, p_at)
    ON CONFLICT (venue, product_type, symbol) DO NOTHING;
    -- Daily forward-research series for S05 (rights re-checked by vie.enforce_candle_series_rights).
    INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, entitlement_id,
                                   collection_enabled, forward_evaluation_enabled, purpose)
    VALUES (p_venue, p_product, r.symbol, '1d', 'exchange_rest', p_venue, v_endpoint, v_entitlement, true, true, 'private_forward_research')
    ON CONFLICT (venue, product_type, symbol, timeframe, source_kind, purpose, provider)
      DO UPDATE SET entitlement_id = EXCLUDED.entitlement_id, collection_enabled = true, forward_evaluation_enabled = true,
                    source_endpoint = EXCLUDED.source_endpoint
    RETURNING series_id INTO v_series;
    UPDATE vie.scan_markets SET
        active = true,
        activated_at = CASE WHEN active THEN activated_at ELSE p_at END,
        deactivated_at = NULL,
        series_1d_id = v_series,
        next_5m_ms = greatest(COALESCE(next_5m_ms, v_5m_from), v_5m_from),
        next_1d_ms = COALESCE(next_1d_ms, v_1d_from)
     WHERE venue = p_venue AND product_type = p_product AND symbol = r.symbol;
  END LOOP;
  SELECT count(*) INTO v_active FROM vie.scan_markets WHERE venue = p_venue AND product_type = p_product AND active AND rank <= s.universe_size;

  UPDATE vie.scan_markets SET active = false, deactivated_at = p_at
   WHERE venue = p_venue AND product_type = p_product AND active AND (rank IS NULL OR rank > s.universe_size);
  GET DIAGNOSTICS v_deactivated = ROW_COUNT;

  UPDATE vie.scan_venues SET last_universe_at = p_at, updated_at = now() WHERE venue = p_venue AND product_type = p_product;
  PERFORM vie.scan_log_event(p_venue, p_product, 'info', 'universe',
    jsonb_build_object('eligible', v_candidates, 'active', v_active, 'deactivated', v_deactivated, 'size', s.universe_size,
                       'minQuoteVolume24h', s.min_quote_volume_24h));
  RETURN jsonb_build_object('eligible', v_candidates, 'active', v_active, 'deactivated', v_deactivated);
END;
$$;

COMMENT ON FUNCTION vie.scan_apply_tickers(TEXT,TEXT,JSONB,TIMESTAMPTZ) IS
  'Updates scanner universe and daily series using provider-scoped candle_series identity; exchange REST provider equals venue.';

INSERT INTO vie.schema_migrations(version) VALUES ('046_provider_scoped_scanner_series_upsert');
