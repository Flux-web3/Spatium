-- Migration 016: SPATIUM live market scan (Stage 13).
--
-- A collector that runs inside the database, so it keeps running while the Render Free web service sleeps:
-- pg_cron calls vie.scan_tick() every 30 seconds; scan_tick sends public GET requests to the official
-- Binance and Bybit market-data endpoints through pg_net, reads the responses on the next tick, stores
-- closed candles only, detects volume surges and queues alerts. When an alert is queued it asks pg_net to
-- wake the web service (vie_app.request_wake), which sends the Telegram messages.
--
--   universe     top N USDT spot and linear-perpetual markets per venue by 24h quote turnover
--   5m bars      vie.scan_bars, a pruned working set (9 days) used only by the volume-surge detector
--   1d candles   vie.market_candles through vie.candle_series (forward research series for S05)
--   surges       vie.volume_surge_events (append-only), separate from the research anomaly engine (012)
--   alerts       vie_app.market_alerts, the queue the web service fans out to Telegram
--
-- Rights: nothing is requested or stored for a venue and product unless an approved, current klines
-- public_rest entitlement for private_forward_research exists in vie.provider_entitlements for the
-- recorded operating territory (migration 006). Every bar and candle insert re-checks it at write time.
-- Alerts reach the owner only with an approved internal_display entitlement, and anyone else only with an
-- approved third_party_display entitlement. This migration approves nothing.
--
-- pg_net and pg_cron exist only on Supabase. Nothing here requires them: dispatch and harvest look up
-- net.http_get and net._http_response at run time and do nothing without them.

-- ---------------------------------------------------------------------------
-- Settings (one row). Editable by the owner from the admin website.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.scan_settings (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled BOOLEAN NOT NULL DEFAULT true,
  alert_multiple NUMERIC NOT NULL DEFAULT 3 CHECK (alert_multiple >= 1.5 AND alert_multiple <= 100),
  high_multiple NUMERIC NOT NULL DEFAULT 5 CHECK (high_multiple <= 100),
  window_minutes INTEGER NOT NULL DEFAULT 60 CHECK (window_minutes IN (15, 30, 60, 120, 240)),
  baseline_days INTEGER NOT NULL DEFAULT 7 CHECK (baseline_days BETWEEN 3 AND 8),
  cooldown_minutes INTEGER NOT NULL DEFAULT 120 CHECK (cooldown_minutes BETWEEN 15 AND 1440),
  min_quote_volume_24h NUMERIC NOT NULL DEFAULT 5000000 CHECK (min_quote_volume_24h >= 0),
  min_baseline_turnover NUMERIC NOT NULL DEFAULT 50000 CHECK (min_baseline_turnover > 0),
  universe_size INTEGER NOT NULL DEFAULT 30 CHECK (universe_size BETWEEN 1 AND 50),
  universe_refresh_minutes INTEGER NOT NULL DEFAULT 360 CHECK (universe_refresh_minutes BETWEEN 30 AND 1440),
  bar_retention_days INTEGER NOT NULL DEFAULT 9 CHECK (bar_retention_days BETWEEN 4 AND 14),
  daily_history_days INTEGER NOT NULL DEFAULT 400 CHECK (daily_history_days BETWEEN 30 AND 1000),
  max_age_minutes INTEGER NOT NULL DEFAULT 15 CHECK (max_age_minutes BETWEEN 5 AND 60),
  forward_start_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT NOT NULL DEFAULT 'migration_016',
  CHECK (high_multiple >= alert_multiple),
  -- The baseline needs baseline_days of history plus the window; retention must keep it.
  CHECK (bar_retention_days > baseline_days)
);
INSERT INTO vie.scan_settings DEFAULT VALUES;

-- ---------------------------------------------------------------------------
-- Venues: one row per venue and product. Per-venue switch, rate limits, backoff and health.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.scan_venues (
  venue TEXT NOT NULL CHECK (venue IN ('binance', 'bybit')),
  product_type TEXT NOT NULL CHECK (product_type IN ('spot', 'linear_perpetual')),
  enabled BOOLEAN NOT NULL DEFAULT true,
  max_requests_per_tick INTEGER NOT NULL DEFAULT 30 CHECK (max_requests_per_tick BETWEEN 1 AND 100),
  status TEXT NOT NULL DEFAULT 'not_started',
  last_universe_at TIMESTAMPTZ,
  last_ok_at TIMESTAMPTZ,
  last_error TEXT,
  last_error_at TIMESTAMPTZ,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  backoff_until TIMESTAMPTZ,
  used_weight_1m INTEGER,
  requests_sent BIGINT NOT NULL DEFAULT 0,
  responses_ok BIGINT NOT NULL DEFAULT 0,
  responses_failed BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT NOT NULL DEFAULT 'migration_016',
  PRIMARY KEY (venue, product_type)
);
INSERT INTO vie.scan_venues (venue, product_type) VALUES
  ('binance', 'spot'), ('binance', 'linear_perpetual'), ('bybit', 'spot'), ('bybit', 'linear_perpetual');

-- ---------------------------------------------------------------------------
-- Markets: every market that has been in the universe. Active markets get 5m bars; every market with a
-- daily series keeps its 1d candles (S05 positions stay evaluable after a market leaves the top N).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.scan_markets (
  market_id SERIAL PRIMARY KEY,
  venue TEXT NOT NULL,
  product_type TEXT NOT NULL,
  symbol TEXT NOT NULL CHECK (symbol ~ '^[A-Z0-9]{2,26}USDT$'),
  base_asset TEXT NOT NULL CHECK (base_asset ~ '^[A-Z0-9]{2,26}$'),
  quote_asset TEXT NOT NULL DEFAULT 'USDT' CHECK (quote_asset = 'USDT'),
  active BOOLEAN NOT NULL DEFAULT false,
  rank INTEGER CHECK (rank IS NULL OR rank >= 1),
  quote_volume_24h NUMERIC CHECK (quote_volume_24h IS NULL OR quote_volume_24h >= 0),
  last_price NUMERIC CHECK (last_price IS NULL OR last_price > 0),
  ranked_at TIMESTAMPTZ,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at TIMESTAMPTZ,
  deactivated_at TIMESTAMPTZ,
  series_1d_id UUID REFERENCES vie.candle_series (series_id),
  next_5m_ms BIGINT,
  next_1d_ms BIGINT,
  evaluated_through TIMESTAMPTZ,
  last_eval_status TEXT,
  last_error TEXT,
  last_error_at TIMESTAMPTZ,
  UNIQUE (venue, product_type, symbol),
  FOREIGN KEY (venue, product_type) REFERENCES vie.scan_venues (venue, product_type),
  CHECK (symbol = base_asset || quote_asset)
);
CREATE INDEX scan_markets_active_idx ON vie.scan_markets (venue, product_type) WHERE active;

-- 5m bars (closed only), quote turnover in USDT. A pruned working set, not research evidence.
CREATE TABLE vie.scan_bars (
  market_id INTEGER NOT NULL REFERENCES vie.scan_markets (market_id),
  open_time TIMESTAMPTZ NOT NULL,
  open_price NUMERIC NOT NULL CHECK (open_price > 0),
  high_price NUMERIC NOT NULL CHECK (high_price > 0),
  low_price NUMERIC NOT NULL CHECK (low_price > 0),
  close_price NUMERIC NOT NULL CHECK (close_price > 0),
  base_volume NUMERIC NOT NULL CHECK (base_volume >= 0),
  quote_volume NUMERIC NOT NULL CHECK (quote_volume >= 0),
  trade_count BIGINT CHECK (trade_count IS NULL OR trade_count >= 0),
  fetched_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (market_id, open_time),
  CHECK (high_price >= low_price AND high_price >= open_price AND high_price >= close_price
         AND low_price <= open_price AND low_price <= close_price),
  CHECK ((extract(epoch FROM open_time) * 1000)::bigint % 300000 = 0),
  CHECK (open_time + interval '5 minutes' <= fetched_at)
);

-- Requests sent through pg_net and not yet read. One in flight per market and kind.
CREATE TABLE vie.scan_requests (
  request_id BIGINT PRIMARY KEY,
  venue TEXT NOT NULL,
  product_type TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('tickers', 'kline_5m', 'kline_1d')),
  market_id INTEGER REFERENCES vie.scan_markets (market_id),
  start_ms BIGINT,
  end_ms BIGINT,
  url TEXT NOT NULL,
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind = 'tickers') = (market_id IS NULL)),
  CHECK (kind = 'tickers' OR (start_ms IS NOT NULL AND end_ms IS NOT NULL AND end_ms >= start_ms))
);
CREATE UNIQUE INDEX scan_requests_one_inflight ON vie.scan_requests (venue, product_type, kind, COALESCE(market_id, 0));

-- Operational log (pruned after 7 days).
CREATE TABLE vie.scan_log (
  log_id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  venue TEXT,
  product_type TEXT,
  level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
  event TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX scan_log_at_idx ON vie.scan_log (at);

-- Volume surges: rolling window turnover against the average of the same window on each of the previous
-- baseline_days days (same UTC time of day). Append-only. Separate from vie.anomaly_events (research only).
CREATE TABLE vie.volume_surge_events (
  event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id INTEGER NOT NULL REFERENCES vie.scan_markets (market_id),
  venue TEXT NOT NULL,
  product_type TEXT NOT NULL,
  symbol TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL,
  window_turnover NUMERIC NOT NULL CHECK (window_turnover >= 0),
  baseline_turnover NUMERIC NOT NULL CHECK (baseline_turnover > 0),
  multiple NUMERIC NOT NULL CHECK (multiple > 0),
  severity TEXT NOT NULL CHECK (severity IN ('alert', 'high')),
  price_open NUMERIC NOT NULL CHECK (price_open > 0),
  price_close NUMERIC NOT NULL CHECK (price_close > 0),
  price_change_pct NUMERIC NOT NULL,
  quote_volume_24h NUMERIC,
  baseline_days INTEGER NOT NULL,
  settings JSONB NOT NULL,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (market_id, window_end),
  CHECK (window_end > window_start),
  CHECK (detected_at >= window_end)
);
CREATE INDEX volume_surge_events_market_idx ON vie.volume_surge_events (market_id, window_end DESC);
CREATE TRIGGER volume_surge_events_append_only BEFORE UPDATE OR DELETE ON vie.volume_surge_events
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- Alert queue for the web service. audience: 'owner' (internal_display approved) or 'public'
-- (third_party_display approved). Fanned out once; pruned 30 days after fan-out.
CREATE TABLE vie_app.market_alerts (
  alert_id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('volume_surge', 'shadow_signal')),
  source_ref TEXT NOT NULL UNIQUE CHECK (char_length(source_ref) BETWEEN 8 AND 120),
  venue TEXT NOT NULL,
  product_type TEXT NOT NULL,
  symbol TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('owner', 'public')),
  severity TEXT NOT NULL CHECK (severity IN ('alert', 'high', 'info')),
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  fanned_out_at TIMESTAMPTZ,
  recipients INTEGER CHECK (recipients IS NULL OR recipients >= 0)
);
CREATE INDEX market_alerts_pending_idx ON vie_app.market_alerts (alert_id) WHERE fanned_out_at IS NULL;

-- ---------------------------------------------------------------------------
-- Rights
-- ---------------------------------------------------------------------------
-- The approved, current klines public_rest entitlement for a venue, product and purpose, or NULL.
-- SECURITY DEFINER: read-only, and called from the vie_app views the web service reads.
CREATE FUNCTION vie.scan_entitlement(p_venue TEXT, p_product TEXT, p_purpose TEXT, p_at TIMESTAMPTZ DEFAULT now()) RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT e.entitlement_id FROM vie.provider_entitlements e
   WHERE e.venue = p_venue AND e.product_type = p_product AND e.dataset = 'klines' AND e.access_channel = 'public_rest'
     AND e.purpose = p_purpose AND e.rights_status = 'approved'
     AND vie.entitlement_refusal(e.entitlement_id, p_venue, p_product, 'klines', 'public_rest', p_purpose, p_at) IS NULL
   ORDER BY e.reviewed_at DESC NULLS LAST, e.updated_at DESC
   LIMIT 1;
$$;

-- Publication rights for a series. Migration 006 accepts only the entitlement bound to the series, but a scanner
-- series is bound to its collection entitlement (private_forward_research, required by the collection gate), so
-- it could never be published. Same refusals as 006, plus one more way to qualify: a separate, current, approved
-- third-party-display (or commercial-use) entitlement for exactly this source (provider, venue, product, dataset,
-- channel) that passes the full entitlement gate (territory, review evidence, storage, retention, purpose
-- permission, expiry). Nothing that 006 refuses for the series itself (fixtures, archive imports, Binance Vision)
-- becomes publishable.
CREATE OR REPLACE FUNCTION vie.series_publication_refusal(p_series_id UUID) RETURNS TEXT
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  s RECORD;
  ent RECORD;
  v_reason TEXT;
BEGIN
  SELECT * INTO s FROM vie.candle_series WHERE series_id = p_series_id;
  IF NOT FOUND THEN RETURN 'unknown_series'; END IF;
  IF s.source_kind = 'fixture' THEN RETURN 'synthetic_fixture_never_publishable'; END IF;
  IF s.source_kind = 'local_import' THEN RETURN 'archive_import_never_publishable'; END IF;
  IF s.entitlement_id IS NULL THEN RETURN 'no_entitlement'; END IF;
  SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = s.entitlement_id;
  IF ent.provider = 'binance-vision' THEN RETURN 'binance_vision_archive_never_publishable'; END IF;
  IF ent.purpose NOT IN ('third_party_display', 'commercial_use') THEN v_reason := 'entitlement_purpose_' || ent.purpose;
  ELSIF ent.rights_status <> 'approved' THEN v_reason := 'entitlement_' || ent.rights_status;
  ELSIF ent.third_party_display_permission <> 'permitted' THEN v_reason := 'third_party_display_' || ent.third_party_display_permission;
  ELSE RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM vie.provider_entitlements e
     WHERE e.provider = ent.provider AND e.venue = ent.venue AND e.product_type = ent.product_type AND e.dataset = ent.dataset
       AND e.access_channel = ent.access_channel AND e.purpose IN ('third_party_display', 'commercial_use') AND e.rights_status = 'approved'
       AND e.third_party_display_permission = 'permitted'
       AND vie.entitlement_refusal(e.entitlement_id, e.venue, e.product_type, e.dataset, e.access_channel, e.purpose, now()) IS NULL
  ) THEN RETURN NULL; END IF;
  RETURN v_reason;
END;
$$;

-- Who may receive alerts derived from this venue and product: 'public', 'owner' or NULL (nobody).
CREATE FUNCTION vie.market_alert_audience(p_venue TEXT, p_product TEXT, p_at TIMESTAMPTZ DEFAULT now()) RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN vie.scan_entitlement(p_venue, p_product, 'third_party_display', p_at) IS NOT NULL THEN 'public'
    WHEN vie.scan_entitlement(p_venue, p_product, 'internal_display', p_at) IS NOT NULL THEN 'owner'
  END;
$$;

-- Every 5m bar insert re-checks forward-collection rights at write time (expiry or revocation stops it).
CREATE FUNCTION vie.scan_bars_rights_gate() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  m RECORD;
BEGIN
  SELECT venue, product_type, symbol INTO m FROM vie.scan_markets WHERE market_id = NEW.market_id;
  IF vie.scan_entitlement(m.venue, m.product_type, 'private_forward_research') IS NULL THEN
    RAISE EXCEPTION 'Scan bar for %/%/% refused: no approved, current klines public_rest entitlement for private_forward_research',
      m.venue, m.product_type, m.symbol USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER scan_bars_rights_gate BEFORE INSERT ON vie.scan_bars FOR EACH ROW EXECUTE FUNCTION vie.scan_bars_rights_gate();

-- ---------------------------------------------------------------------------
-- Parsing and ingestion (pure SQL; tested in CI with exchange-format payloads)
-- ---------------------------------------------------------------------------
CREATE FUNCTION vie.scan_step_ms(p_interval TEXT) RETURNS BIGINT
LANGUAGE sql IMMUTABLE AS $$ SELECT CASE p_interval WHEN '5m' THEN 300000::bigint WHEN '1d' THEN 86400000::bigint END $$;

CREATE FUNCTION vie.scan_log_event(p_venue TEXT, p_product TEXT, p_level TEXT, p_event TEXT, p_detail JSONB DEFAULT '{}'::jsonb) RETURNS VOID
LANGUAGE sql AS $$
  INSERT INTO vie.scan_log (venue, product_type, level, event, detail) VALUES (p_venue, p_product, p_level, p_event, COALESCE(p_detail, '{}'::jsonb));
$$;

-- Klines in either exchange format, oldest first.
--   Binance: [[openTime, open, high, low, close, volume, closeTime, quoteAssetVolume, trades, ...], ...]
--   Bybit v5: {"retCode":0,"result":{"list":[[startTime, open, high, low, close, volume, turnover], ...]}} newest first
CREATE FUNCTION vie.scan_parse_klines(p_venue TEXT, p_payload JSONB)
RETURNS TABLE (open_ms BIGINT, close_ms_raw BIGINT, o NUMERIC, h NUMERIC, l NUMERIC, c NUMERIC, base_volume NUMERIC, quote_volume NUMERIC, trade_count BIGINT)
LANGUAGE sql IMMUTABLE AS $$
  SELECT (e ->> 0)::bigint, (e ->> 6)::bigint, (e ->> 1)::numeric, (e ->> 2)::numeric, (e ->> 3)::numeric, (e ->> 4)::numeric,
         (e ->> 5)::numeric, (e ->> 7)::numeric, (e ->> 8)::bigint
    FROM jsonb_array_elements(CASE WHEN p_venue = 'binance' AND jsonb_typeof(p_payload) = 'array' THEN p_payload ELSE '[]'::jsonb END) e
  UNION ALL
  SELECT (e ->> 0)::bigint, NULL::bigint, (e ->> 1)::numeric, (e ->> 2)::numeric, (e ->> 3)::numeric, (e ->> 4)::numeric,
         (e ->> 5)::numeric, (e ->> 6)::numeric, NULL::bigint
    FROM jsonb_array_elements(CASE WHEN p_venue = 'bybit' AND jsonb_typeof(p_payload -> 'result' -> 'list') = 'array'
                                   THEN p_payload -> 'result' -> 'list' ELSE '[]'::jsonb END) e
  ORDER BY 1;
$$;

-- Classify parsed klines: ok, invalid (failed a quality check), unclosed (still forming), out_of_range.
CREATE FUNCTION vie.scan_classify_klines(p_venue TEXT, p_payload JSONB, p_step BIGINT, p_fetched_ms BIGINT, p_start_ms BIGINT, p_end_ms BIGINT)
RETURNS TABLE (open_ms BIGINT, o NUMERIC, h NUMERIC, l NUMERIC, c NUMERIC, base_volume NUMERIC, quote_volume NUMERIC, trade_count BIGINT, state TEXT)
LANGUAGE sql IMMUTABLE AS $$
  SELECT k.open_ms, k.o, k.h, k.l, k.c, k.base_volume, k.quote_volume, k.trade_count,
         CASE
           WHEN k.open_ms IS NULL OR k.open_ms % p_step <> 0 OR (k.close_ms_raw IS NOT NULL AND k.close_ms_raw <> k.open_ms + p_step - 1)
             OR k.o IS NULL OR k.h IS NULL OR k.l IS NULL OR k.c IS NULL OR k.o <= 0 OR k.h <= 0 OR k.l <= 0 OR k.c <= 0
             OR k.h < greatest(k.o, k.c, k.l) OR k.l > least(k.o, k.c)
             OR k.base_volume IS NULL OR k.base_volume < 0 OR k.quote_volume IS NULL OR k.quote_volume < 0
             OR (k.trade_count IS NOT NULL AND k.trade_count < 0) THEN 'invalid'
           WHEN k.open_ms + p_step > p_fetched_ms THEN 'unclosed'
           WHEN k.open_ms < p_start_ms OR k.open_ms > p_end_ms THEN 'out_of_range'
           ELSE 'ok'
         END
    FROM vie.scan_parse_klines(p_venue, p_payload) k;
$$;

-- Store the closed candles of one kline response. Returns {inserted, invalid, unclosed, outOfRange, conflicts}.
-- Quality checks: UTC grid alignment, exact duration (Binance closeTime = open + step - 1 ms), positive prices,
-- high/low bounds, non-negative volumes, inside the requested range, closed before the response was fetched.
CREATE FUNCTION vie.scan_ingest_klines(p_market_id INTEGER, p_interval TEXT, p_payload JSONB, p_fetched_at TIMESTAMPTZ,
                                       p_start_ms BIGINT, p_end_ms BIGINT, p_endpoint TEXT) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  m RECORD;
  v_step BIGINT := vie.scan_step_ms(p_interval);
  v_fetched_ms BIGINT := (extract(epoch FROM p_fetched_at) * 1000)::bigint;
  v_total INTEGER;
  v_invalid INTEGER;
  v_unclosed INTEGER;
  v_range INTEGER;
  v_inserted INTEGER := 0;
  v_conflicts INTEGER := 0;
  v_max BIGINT;
BEGIN
  IF v_step IS NULL THEN RAISE EXCEPTION 'unsupported interval %', p_interval; END IF;
  SELECT * INTO m FROM vie.scan_markets WHERE market_id = p_market_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown market %', p_market_id; END IF;

  IF p_interval = '5m' THEN
    WITH k AS (SELECT * FROM vie.scan_classify_klines(m.venue, p_payload, v_step, v_fetched_ms, p_start_ms, p_end_ms)),
         ins AS (
           INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
           SELECT p_market_id, to_timestamp(open_ms / 1000.0), o, h, l, c, base_volume, quote_volume, trade_count, p_fetched_at FROM k WHERE state = 'ok'
           ON CONFLICT (market_id, open_time) DO NOTHING RETURNING 1)
    SELECT count(*), count(*) FILTER (WHERE state = 'invalid'), count(*) FILTER (WHERE state = 'unclosed'),
           count(*) FILTER (WHERE state = 'out_of_range'), max(open_ms) FILTER (WHERE state = 'ok'), (SELECT count(*) FROM ins), 0
      INTO v_total, v_invalid, v_unclosed, v_range, v_max, v_inserted, v_conflicts FROM k;
  ELSE
    IF m.series_1d_id IS NULL THEN RAISE EXCEPTION 'market % has no daily series', p_market_id; END IF;
    WITH k AS (SELECT * FROM vie.scan_classify_klines(m.venue, p_payload, v_step, v_fetched_ms, p_start_ms, p_end_ms)),
         -- A provider revision of a stored final candle is kept as evidence, never applied.
         conflicts AS (
           INSERT INTO vie.candle_conflicts (series_id, open_time, stored, incoming, source_endpoint)
           SELECT m.series_1d_id, mc.open_time,
                  jsonb_build_object('open', mc.open_price, 'high', mc.high_price, 'low', mc.low_price, 'close', mc.close_price, 'volume', mc.base_volume, 'quoteVolume', mc.quote_volume),
                  jsonb_build_object('open', k.o, 'high', k.h, 'low', k.l, 'close', k.c, 'volume', k.base_volume, 'quoteVolume', k.quote_volume),
                  p_endpoint
             FROM k JOIN vie.market_candles mc ON mc.series_id = m.series_1d_id AND mc.open_time = to_timestamp(k.open_ms / 1000.0)
            WHERE k.state = 'ok' AND (mc.open_price, mc.high_price, mc.low_price, mc.close_price, mc.base_volume) IS DISTINCT FROM (k.o, k.h, k.l, k.c, k.base_volume)
           ON CONFLICT DO NOTHING RETURNING 1),
         ins AS (
           INSERT INTO vie.market_candles (series_id, open_time, close_time, open_price, high_price, low_price, close_price, base_volume, quote_volume,
                                           trade_count, source_endpoint, fetched_at)
           SELECT m.series_1d_id, to_timestamp(open_ms / 1000.0), to_timestamp((open_ms + v_step) / 1000.0), o, h, l, c, base_volume, quote_volume,
                  trade_count, p_endpoint, p_fetched_at FROM k WHERE state = 'ok'
           ON CONFLICT (series_id, open_time) DO NOTHING RETURNING 1)
    SELECT count(*), count(*) FILTER (WHERE state = 'invalid'), count(*) FILTER (WHERE state = 'unclosed'),
           count(*) FILTER (WHERE state = 'out_of_range'), max(open_ms) FILTER (WHERE state = 'ok'), (SELECT count(*) FROM ins), (SELECT count(*) FROM conflicts)
      INTO v_total, v_invalid, v_unclosed, v_range, v_max, v_inserted, v_conflicts FROM k;
    IF v_inserted > 0 THEN
      UPDATE vie.candle_series SET last_success_at = p_fetched_at WHERE series_id = m.series_1d_id;
    END IF;
  END IF;

  IF v_invalid > 0 THEN
    PERFORM vie.scan_log_event(m.venue, m.product_type, 'warn', 'invalid_candles',
      jsonb_build_object('symbol', m.symbol, 'interval', p_interval, 'invalid', v_invalid, 'total', v_total));
  END IF;
  RETURN jsonb_build_object('total', v_total, 'inserted', v_inserted, 'invalid', v_invalid, 'unclosed', v_unclosed,
                            'outOfRange', v_range, 'conflicts', v_conflicts, 'maxOpenMs', v_max);
END;
$$;

-- Stablecoins and fiat-pegged bases are not scanned.
CREATE FUNCTION vie.scan_excluded_base(p_base TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_base IN ('USDC', 'FDUSD', 'TUSD', 'BUSD', 'DAI', 'USDP', 'USDE', 'USD1', 'PYUSD', 'EUR', 'EURI', 'AEUR', 'USDS', 'RLUSD',
                    'USDD', 'GUSD', 'BFUSD', 'USD0', 'XUSD', 'EURC', 'UST', 'SUSD', 'LUSD', 'FRAX', 'GBP', 'TRY', 'BRL')
      -- Leveraged tokens (e.g. Bybit BTC3LUSDT / ETH3SUSDT).
      OR p_base ~ '[0-9][LS]$';
$$;

-- Eligible USDT markets from a 24h ticker payload, ranked by quote turnover (highest first).
CREATE FUNCTION vie.scan_rank_tickers(p_venue TEXT, p_payload JSONB, p_min_quote_volume NUMERIC)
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

-- Rank one venue/product's 24h tickers and set the universe: the top universe_size USDT markets at or
-- above min_quote_volume_24h. Markets leaving the top N stop 5m collection; their daily series continue.
-- Binance: [{"symbol":"BTCUSDT","quoteVolume":"…","lastPrice":"…"}, …]
-- Bybit v5: {"retCode":0,"result":{"list":[{"symbol":"BTCUSDT","turnover24h":"…","lastPrice":"…"}, …]}}
CREATE FUNCTION vie.scan_apply_tickers(p_venue TEXT, p_product TEXT, p_payload JSONB, p_at TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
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
    ON CONFLICT (venue, product_type, symbol, timeframe, source_kind, purpose)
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

-- ---------------------------------------------------------------------------
-- Volume-surge detection
-- ---------------------------------------------------------------------------
-- Evaluate the newest window of one market once. Window: the window_minutes of closed 5m bars ending at the
-- newest stored bar's close. Baseline: the mean turnover of the same window on each of the previous
-- baseline_days days. Every one of those windows must be complete (no missing bar); otherwise no decision.
-- Returns the new event id, or NULL.
CREATE FUNCTION vie.scan_detect(p_market_id INTEGER, p_now TIMESTAMPTZ DEFAULT now()) RETURNS UUID
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s vie.scan_settings;
  m vie.scan_markets;
  v_end TIMESTAMPTZ;
  v_win INTERVAL;
  v_bars INTEGER;
  v_turnover NUMERIC;
  v_open NUMERIC;
  v_close NUMERIC;
  v_complete_days INTEGER;
  v_baseline NUMERIC;
  v_multiple NUMERIC;
  v_severity TEXT;
  v_event UUID;
  v_audience TEXT;
  v_status TEXT;
BEGIN
  SELECT * INTO s FROM vie.scan_settings;
  SELECT * INTO m FROM vie.scan_markets WHERE market_id = p_market_id;
  SELECT max(open_time) + interval '5 minutes' INTO v_end FROM vie.scan_bars WHERE market_id = p_market_id;
  IF v_end IS NULL OR (m.evaluated_through IS NOT NULL AND v_end <= m.evaluated_through) THEN RETURN NULL; END IF;
  v_win := make_interval(mins => s.window_minutes);
  v_bars := s.window_minutes / 5;

  -- Stale data is never evaluated as current (backfill windows are skipped, not alerted).
  IF v_end < p_now - make_interval(mins => s.max_age_minutes) THEN
    v_status := 'stale_window';
  ELSE
    SELECT count(*), sum(quote_volume),
           (array_agg(open_price ORDER BY open_time))[1], (array_agg(close_price ORDER BY open_time DESC))[1]
      INTO v_bars, v_turnover, v_open, v_close
      FROM vie.scan_bars WHERE market_id = p_market_id AND open_time >= v_end - v_win AND open_time < v_end;
    IF v_bars <> s.window_minutes / 5 THEN
      v_status := 'incomplete_window';
    ELSE
      SELECT count(*) FILTER (WHERE n = s.window_minutes / 5), avg(qv) FILTER (WHERE n = s.window_minutes / 5)
        INTO v_complete_days, v_baseline
        FROM (SELECT d, count(b.open_time) AS n, sum(b.quote_volume) AS qv
                FROM generate_series(1, s.baseline_days) d
                LEFT JOIN vie.scan_bars b ON b.market_id = p_market_id
                 AND b.open_time >= v_end - make_interval(days => d) - v_win AND b.open_time < v_end - make_interval(days => d)
               GROUP BY d) w;
      IF v_complete_days < s.baseline_days THEN
        v_status := 'insufficient_baseline';
      ELSIF COALESCE(m.quote_volume_24h, 0) < s.min_quote_volume_24h THEN
        v_status := 'below_liquidity_floor';
      ELSIF v_baseline < s.min_baseline_turnover THEN
        v_status := 'baseline_below_floor';
      ELSE
        v_multiple := round(v_turnover / v_baseline, 4);
        IF v_multiple < s.alert_multiple THEN
          v_status := 'normal';
        ELSIF EXISTS (SELECT 1 FROM vie.volume_surge_events e WHERE e.market_id = p_market_id
                       AND e.window_end > v_end - make_interval(mins => s.cooldown_minutes)) THEN
          v_status := 'cooldown';
        ELSE
          v_severity := CASE WHEN v_multiple >= s.high_multiple THEN 'high' ELSE 'alert' END;
          INSERT INTO vie.volume_surge_events (market_id, venue, product_type, symbol, window_start, window_end, window_turnover, baseline_turnover,
                                               multiple, severity, price_open, price_close, price_change_pct, quote_volume_24h, baseline_days, settings, detected_at)
          VALUES (p_market_id, m.venue, m.product_type, m.symbol, v_end - v_win, v_end, v_turnover, round(v_baseline, 2), v_multiple, v_severity,
                  v_open, v_close, round((v_close - v_open) / v_open * 100, 2), m.quote_volume_24h, s.baseline_days,
                  jsonb_build_object('alertMultiple', s.alert_multiple, 'highMultiple', s.high_multiple, 'windowMinutes', s.window_minutes,
                                     'baselineDays', s.baseline_days, 'cooldownMinutes', s.cooldown_minutes,
                                     'minQuoteVolume24h', s.min_quote_volume_24h, 'minBaselineTurnover', s.min_baseline_turnover),
                  greatest(p_now, v_end))
          ON CONFLICT (market_id, window_end) DO NOTHING
          RETURNING event_id INTO v_event;
          v_status := 'surge_' || v_severity;
          IF v_event IS NOT NULL THEN
            v_audience := vie.market_alert_audience(m.venue, m.product_type, p_now);
            IF v_audience IS NULL THEN
              v_status := v_status || '_not_delivered_no_display_rights';
            ELSE
              INSERT INTO vie_app.market_alerts (kind, source_ref, venue, product_type, symbol, audience, severity, payload)
              VALUES ('volume_surge', 'surge:' || v_event, m.venue, m.product_type, m.symbol, v_audience, v_severity,
                      jsonb_build_object('eventId', v_event, 'baseAsset', m.base_asset, 'windowStart', v_end - v_win, 'windowEnd', v_end,
                                         'windowMinutes', s.window_minutes, 'turnover', v_turnover, 'baseline', round(v_baseline, 2),
                                         'multiple', v_multiple, 'priceOpen', v_open, 'priceClose', v_close,
                                         'priceChangePct', round((v_close - v_open) / v_open * 100, 2), 'baselineDays', s.baseline_days,
                                         'quoteVolume24h', m.quote_volume_24h, 'rank', m.rank, 'detectedAt', greatest(p_now, v_end)))
              ON CONFLICT (source_ref) DO NOTHING;
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;
  UPDATE vie.scan_markets SET evaluated_through = v_end, last_eval_status = v_status WHERE market_id = p_market_id;
  RETURN v_event;
END;
$$;

-- Owner-only lifecycle alerts for forward-shadow (S05) signal events on scanner series whose source permits
-- internal display but not third-party display, labelled SHADOW / SIMULATED. Series with third-party display
-- rights reach every user through the rights-gated publication (the engine publishes them; the web service's
-- signal fan-out sends the lifecycle alerts), so they are not queued here twice. Re-reads the last hour so events committed late are not missed; idempotent.
CREATE FUNCTION vie.scan_signal_alerts(p_now TIMESTAMPTZ DEFAULT now()) RETURNS INTEGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_since TIMESTAMPTZ;
  v_count INTEGER;
BEGIN
  SELECT forward_start_at INTO v_since FROM vie.scan_settings;
  IF v_since IS NULL THEN RETURN 0; END IF;
  INSERT INTO vie_app.market_alerts (kind, source_ref, venue, product_type, symbol, audience, severity, payload)
  SELECT 'shadow_signal', 'signal_event:' || e.signal_event_id, cs.venue, cs.product_type, cs.symbol, aud.audience, 'info',
         jsonb_build_object('label', 'SHADOW / SIMULATED', 'signalId', sg.signal_id, 'strategyId', sg.strategy_id, 'strategyVersion', sg.strategy_version,
                            'timeframe', cs.timeframe, 'direction', sg.direction, 'eventType', e.event_type, 'fromState', e.from_state, 'toState', e.to_state,
                            'eventTime', e.event_time, 'issuedAt', sg.issued_at, 'entryType', sg.entry_type, 'entryPrice', sg.entry_price,
                            'stopPrice', sg.stop_price, 'targets', sg.target_prices, 'invalidationRule', sg.invalidation_rule_version,
                            'eventPayload', e.event_payload)
    FROM vie.signal_events e
    JOIN vie.signals sg ON sg.signal_id = e.signal_id AND sg.record_class = 'forward_shadow'
    JOIN vie.candle_series cs ON cs.series_id = sg.candle_series_id
    JOIN vie.scan_markets sm ON sm.series_1d_id = cs.series_id
    CROSS JOIN LATERAL (SELECT vie.market_alert_audience(cs.venue, cs.product_type, p_now) AS audience) aud
   WHERE e.created_at > greatest(v_since, p_now - interval '1 hour') AND e.event_time >= v_since AND aud.audience = 'owner'
  ON CONFLICT (source_ref) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- ---------------------------------------------------------------------------
-- Collector: dispatch through pg_net, harvest the responses, detect, wake
-- ---------------------------------------------------------------------------
-- Send one GET through pg_net. NULL without pg_net.
CREATE FUNCTION vie.scan_http_get(p_url TEXT) RETURNS BIGINT
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_id BIGINT;
BEGIN
  IF to_regprocedure('net.http_get(text,jsonb,jsonb,integer)') IS NULL THEN RETURN NULL; END IF;
  EXECUTE 'SELECT net.http_get(url := $1, headers := $2, timeout_milliseconds := $3)'
    INTO v_id USING p_url, jsonb_build_object('user-agent', 'spatium-scan/1', 'accept', 'application/json'), 20000;
  RETURN v_id;
END;
$$;

CREATE FUNCTION vie.scan_kline_url(p_venue TEXT, p_product TEXT, p_symbol TEXT, p_interval TEXT, p_start_ms BIGINT, p_end_ms BIGINT, p_limit INTEGER) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_venue || ':' || p_product
    WHEN 'binance:spot' THEN 'https://api.binance.com/api/v3/klines?symbol=' || p_symbol || '&interval=' || p_interval
    WHEN 'binance:linear_perpetual' THEN 'https://fapi.binance.com/fapi/v1/klines?symbol=' || p_symbol || '&interval=' || p_interval
    WHEN 'bybit:spot' THEN 'https://api.bybit.com/v5/market/kline?category=spot&symbol=' || p_symbol || '&interval=' || CASE p_interval WHEN '5m' THEN '5' ELSE 'D' END
    WHEN 'bybit:linear_perpetual' THEN 'https://api.bybit.com/v5/market/kline?category=linear&symbol=' || p_symbol || '&interval=' || CASE p_interval WHEN '5m' THEN '5' ELSE 'D' END
  END
  || CASE WHEN p_venue = 'binance' THEN '&startTime=' || p_start_ms || '&endTime=' || p_end_ms ELSE '&start=' || p_start_ms || '&end=' || p_end_ms END
  || '&limit=' || p_limit;
$$;

CREATE FUNCTION vie.scan_ticker_url(p_venue TEXT, p_product TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_venue || ':' || p_product
    WHEN 'binance:spot' THEN 'https://api.binance.com/api/v3/ticker/24hr'
    WHEN 'binance:linear_perpetual' THEN 'https://fapi.binance.com/fapi/v1/ticker/24hr'
    WHEN 'bybit:spot' THEN 'https://api.bybit.com/v5/market/tickers?category=spot'
    WHEN 'bybit:linear_perpetual' THEN 'https://api.bybit.com/v5/market/tickers?category=linear'
  END;
$$;

CREATE FUNCTION vie.scan_header(p_headers JSONB, p_name TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT value FROM jsonb_each_text(CASE WHEN jsonb_typeof(p_headers) = 'object' THEN p_headers ELSE '{}'::jsonb END) WHERE lower(key) = p_name LIMIT 1;
$$;

-- Record a failed response or timeout for a venue: exponential backoff, longer for rate limits and
-- regional refusals (403/451 are honoured, never circumvented).
CREATE FUNCTION vie.scan_venue_failure(p_venue TEXT, p_product TEXT, p_status INTEGER, p_error TEXT, p_retry_after TEXT) RETURNS VOID
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_failures INTEGER;
  v_backoff INTERVAL;
BEGIN
  UPDATE vie.scan_venues SET consecutive_failures = consecutive_failures + 1, responses_failed = responses_failed + 1,
         last_error = left(p_error, 300), last_error_at = now(), updated_at = now()
   WHERE venue = p_venue AND product_type = p_product RETURNING consecutive_failures INTO v_failures;
  v_backoff := CASE
    WHEN p_status IN (403, 451) THEN interval '1 hour'
    WHEN p_status = 418 THEN interval '30 minutes'
    WHEN p_status = 429 OR p_error LIKE 'bybit_ret_10006%' THEN
      greatest(interval '1 minute', CASE WHEN p_retry_after ~ '^[0-9]{1,5}$' THEN make_interval(secs => p_retry_after::integer) ELSE interval '0' END)
    ELSE least(interval '30 minutes', make_interval(secs => 30 * power(2, least(v_failures - 1, 6))::integer))
  END;
  UPDATE vie.scan_venues SET backoff_until = now() + v_backoff, status = 'backoff'
   WHERE venue = p_venue AND product_type = p_product;
  PERFORM vie.scan_log_event(p_venue, p_product, CASE WHEN v_failures >= 3 THEN 'error' ELSE 'warn' END, 'request_failed',
    jsonb_build_object('status', p_status, 'error', left(p_error, 300), 'backoffSeconds', extract(epoch FROM v_backoff)::integer, 'consecutiveFailures', v_failures));
END;
$$;

-- Read every pg_net response that has arrived. Returns the number processed.
CREATE FUNCTION vie.scan_harvest(p_now TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  q RECORD;
  m RECORD;
  v_status INTEGER;
  v_content TEXT;
  v_headers JSONB;
  v_timed_out BOOLEAN;
  v_error TEXT;
  v_found BOOLEAN;
  v_payload JSONB;
  v_result JSONB;
  v_processed INTEGER := 0;
  v_daily INTEGER := 0;
  v_weight TEXT;
  v_step BIGINT;
BEGIN
  IF to_regclass('net._http_response') IS NULL THEN
    RETURN jsonb_build_object('processed', 0, 'pgNet', false);
  END IF;
  FOR q IN SELECT * FROM vie.scan_requests ORDER BY request_id LOOP
    v_found := false;
    EXECUTE 'SELECT true, status_code, content, headers, COALESCE(timed_out, false), error_msg FROM net._http_response WHERE id = $1'
      INTO v_found, v_status, v_content, v_headers, v_timed_out, v_error USING q.request_id;
    IF NOT COALESCE(v_found, false) THEN
      IF q.dispatched_at < p_now - interval '3 minutes' THEN
        DELETE FROM vie.scan_requests WHERE request_id = q.request_id;
        PERFORM vie.scan_venue_failure(q.venue, q.product_type, NULL, 'no_response_after_3_minutes', NULL);
      END IF;
      CONTINUE;
    END IF;
    v_processed := v_processed + 1;
    DELETE FROM vie.scan_requests WHERE request_id = q.request_id;
    BEGIN
      IF v_timed_out OR v_status IS NULL THEN
        PERFORM vie.scan_venue_failure(q.venue, q.product_type, NULL, 'transport: ' || COALESCE(v_error, 'timed out'), NULL);
      ELSIF v_status <> 200 THEN
        IF v_status = 400 AND q.market_id IS NOT NULL THEN
          -- A market-specific refusal (e.g. delisted symbol): stop that market, not the venue.
          UPDATE vie.scan_markets SET active = false, deactivated_at = p_now, last_error = 'http_400: ' || left(COALESCE(v_content, ''), 200), last_error_at = p_now
           WHERE market_id = q.market_id;
          PERFORM vie.scan_log_event(q.venue, q.product_type, 'warn', 'market_refused', jsonb_build_object('marketId', q.market_id, 'body', left(COALESCE(v_content, ''), 200)));
        ELSE
          PERFORM vie.scan_venue_failure(q.venue, q.product_type, v_status, 'http_' || v_status || ': ' || left(COALESCE(v_content, ''), 200),
                                         vie.scan_header(v_headers, 'retry-after'));
        END IF;
      ELSE
        v_payload := v_content::jsonb;
        IF q.venue = 'bybit' AND COALESCE(v_payload ->> 'retCode', '') <> '0' THEN
          IF q.market_id IS NOT NULL AND v_payload ->> 'retCode' = '10001' THEN
            UPDATE vie.scan_markets SET active = false, deactivated_at = p_now, last_error = 'bybit_ret_10001: ' || left(COALESCE(v_payload ->> 'retMsg', ''), 200),
                   last_error_at = p_now WHERE market_id = q.market_id;
          ELSE
            PERFORM vie.scan_venue_failure(q.venue, q.product_type, v_status, 'bybit_ret_' || COALESCE(v_payload ->> 'retCode', '?') || ': ' || left(COALESCE(v_payload ->> 'retMsg', ''), 200), NULL);
          END IF;
        ELSE
          IF q.kind = 'tickers' THEN
            PERFORM vie.scan_apply_tickers(q.venue, q.product_type, v_payload, p_now);
          ELSE
            v_step := vie.scan_step_ms(CASE q.kind WHEN 'kline_5m' THEN '5m' ELSE '1d' END);
            v_result := vie.scan_ingest_klines(q.market_id, CASE q.kind WHEN 'kline_5m' THEN '5m' ELSE '1d' END, v_payload, p_now,
                                               q.start_ms, q.end_ms, split_part(q.url, '?', 1));
            -- The requested range only held closed candles, so the cursor moves past it (an exchange gap stays a gap).
            IF q.kind = 'kline_5m' THEN
              UPDATE vie.scan_markets SET next_5m_ms = greatest(COALESCE(next_5m_ms, 0), q.end_ms + v_step), last_error = NULL WHERE market_id = q.market_id;
            ELSE
              UPDATE vie.scan_markets SET next_1d_ms = greatest(COALESCE(next_1d_ms, 0), q.end_ms + v_step), last_error = NULL WHERE market_id = q.market_id;
              v_daily := v_daily + COALESCE((v_result ->> 'inserted')::integer, 0);
            END IF;
          END IF;
          v_weight := vie.scan_header(v_headers, 'x-mbx-used-weight-1m');
          UPDATE vie.scan_venues SET responses_ok = responses_ok + 1, consecutive_failures = 0, last_ok_at = p_now,
                 status = CASE WHEN backoff_until > p_now THEN status ELSE 'running' END,
                 used_weight_1m = CASE WHEN v_weight ~ '^[0-9]{1,6}$' THEN v_weight::integer ELSE used_weight_1m END,
                 -- Stay under 80% of Binance's 6,000 weight per minute.
                 backoff_until = CASE WHEN v_weight ~ '^[0-9]{1,6}$' AND v_weight::integer > 4800 THEN date_trunc('minute', p_now) + interval '1 minute' ELSE backoff_until END,
                 updated_at = now()
           WHERE venue = q.venue AND product_type = q.product_type;
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      PERFORM vie.scan_venue_failure(q.venue, q.product_type, v_status, 'processing: ' || SQLERRM, NULL);
    END;
    -- Free the response body now rather than after pg_net's TTL (it counts towards the database size).
    BEGIN
      EXECUTE 'DELETE FROM net._http_response WHERE id = $1' USING q.request_id;
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
  END LOOP;
  RETURN jsonb_build_object('processed', v_processed, 'dailyCandles', v_daily, 'pgNet', true);
END;
$$;

-- Queue the next requests: universe refresh, then 5m bars (markets that are current first, so detection
-- stays timely; backfill uses what is left), then daily candles. Per-venue cap per tick.
CREATE FUNCTION vie.scan_dispatch(p_now TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s vie.scan_settings;
  v RECORD;
  m RECORD;
  v_budget INTEGER;
  v_sent INTEGER := 0;
  v_now_ms BIGINT := (extract(epoch FROM p_now) * 1000)::bigint;
  v_last_5m BIGINT;
  v_last_1d BIGINT;
  v_end BIGINT;
  v_id BIGINT;
  v_url TEXT;
  v_refused INTEGER := 0;
BEGIN
  SELECT * INTO s FROM vie.scan_settings;
  IF NOT s.enabled THEN RETURN jsonb_build_object('sent', 0, 'reason', 'scanner_disabled'); END IF;
  IF to_regprocedure('net.http_get(text,jsonb,jsonb,integer)') IS NULL THEN RETURN jsonb_build_object('sent', 0, 'reason', 'pg_net_unavailable'); END IF;
  -- Newest bar that has closed at least 10 seconds ago (exchanges finalise a bar just after its close).
  v_last_5m := ((v_now_ms - 10000) / 300000) * 300000 - 300000;
  v_last_1d := ((v_now_ms - 60000) / 86400000) * 86400000 - 86400000;

  FOR v IN SELECT * FROM vie.scan_venues ORDER BY venue, product_type LOOP
    IF NOT v.enabled THEN
      UPDATE vie.scan_venues SET status = 'disabled' WHERE venue = v.venue AND product_type = v.product_type AND status <> 'disabled';
      CONTINUE;
    END IF;
    IF vie.scan_entitlement(v.venue, v.product_type, 'private_forward_research', p_now) IS NULL THEN
      v_refused := v_refused + 1;
      UPDATE vie.scan_venues SET status = 'rights_not_approved' WHERE venue = v.venue AND product_type = v.product_type AND status <> 'rights_not_approved';
      CONTINUE;
    END IF;
    IF v.backoff_until IS NOT NULL AND v.backoff_until > p_now THEN CONTINUE; END IF;
    v_budget := v.max_requests_per_tick;

    IF (v.last_universe_at IS NULL OR v.last_universe_at < p_now - make_interval(mins => s.universe_refresh_minutes))
       AND NOT EXISTS (SELECT 1 FROM vie.scan_requests WHERE venue = v.venue AND product_type = v.product_type AND kind = 'tickers') THEN
      v_url := vie.scan_ticker_url(v.venue, v.product_type);
      v_id := vie.scan_http_get(v_url);
      INSERT INTO vie.scan_requests (request_id, venue, product_type, kind, url, dispatched_at) VALUES (v_id, v.venue, v.product_type, 'tickers', v_url, p_now);
      v_budget := v_budget - 1;
      v_sent := v_sent + 1;
    END IF;

    FOR m IN SELECT * FROM vie.scan_markets sm
              WHERE sm.venue = v.venue AND sm.product_type = v.product_type AND sm.active AND sm.next_5m_ms IS NOT NULL AND sm.next_5m_ms <= v_last_5m
                AND NOT EXISTS (SELECT 1 FROM vie.scan_requests r WHERE r.market_id = sm.market_id AND r.kind = 'kline_5m')
              ORDER BY (sm.next_5m_ms >= v_last_5m - 3600000) DESC, sm.rank NULLS LAST, sm.next_5m_ms
              LIMIT greatest(v_budget, 0) LOOP
      v_end := least(m.next_5m_ms + 999 * 300000, v_last_5m);
      v_url := vie.scan_kline_url(v.venue, v.product_type, m.symbol, '5m', m.next_5m_ms, v_end, ((v_end - m.next_5m_ms) / 300000 + 1)::integer);
      v_id := vie.scan_http_get(v_url);
      INSERT INTO vie.scan_requests (request_id, venue, product_type, kind, market_id, start_ms, end_ms, url, dispatched_at)
      VALUES (v_id, v.venue, v.product_type, 'kline_5m', m.market_id, m.next_5m_ms, v_end, v_url, p_now);
      v_budget := v_budget - 1;
      v_sent := v_sent + 1;
    END LOOP;

    FOR m IN SELECT sm.* FROM vie.scan_markets sm JOIN vie.candle_series cs ON cs.series_id = sm.series_1d_id AND cs.collection_enabled
              WHERE sm.venue = v.venue AND sm.product_type = v.product_type AND sm.next_1d_ms IS NOT NULL AND sm.next_1d_ms <= v_last_1d
                AND NOT EXISTS (SELECT 1 FROM vie.scan_requests r WHERE r.market_id = sm.market_id AND r.kind = 'kline_1d')
              ORDER BY sm.next_1d_ms
              LIMIT greatest(v_budget, 0) LOOP
      v_end := least(m.next_1d_ms + 999 * 86400000::bigint, v_last_1d);
      v_url := vie.scan_kline_url(v.venue, v.product_type, m.symbol, '1d', m.next_1d_ms, v_end, ((v_end - m.next_1d_ms) / 86400000 + 1)::integer);
      v_id := vie.scan_http_get(v_url);
      INSERT INTO vie.scan_requests (request_id, venue, product_type, kind, market_id, start_ms, end_ms, url, dispatched_at)
      VALUES (v_id, v.venue, v.product_type, 'kline_1d', m.market_id, m.next_1d_ms, v_end, v_url, p_now);
      v_budget := v_budget - 1;
      v_sent := v_sent + 1;
    END LOOP;

    UPDATE vie.scan_venues SET requests_sent = requests_sent + (v.max_requests_per_tick - v_budget),
           status = CASE WHEN status IN ('not_started', 'rights_not_approved', 'disabled', 'backoff') THEN 'running' ELSE status END, updated_at = now()
     WHERE venue = v.venue AND product_type = v.product_type AND v_budget < v.max_requests_per_tick;
  END LOOP;
  RETURN jsonb_build_object('sent', v_sent, 'venuesWithoutRights', v_refused);
END;
$$;

-- pg_cron entry point (every 30 seconds). One run at a time; never raises.
CREATE FUNCTION vie.scan_tick() RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_harvest JSONB;
  v_dispatch JSONB;
  v_surges INTEGER := 0;
  v_signals INTEGER := 0;
  m RECORD;
  v_pending BIGINT;
  v_daily INTEGER;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('vie.scan_tick')) THEN RETURN jsonb_build_object('skipped', 'already_running'); END IF;
  v_harvest := vie.scan_harvest(now());
  FOR m IN SELECT sm.market_id, sm.venue, sm.product_type, sm.symbol FROM vie.scan_markets sm WHERE sm.active LOOP
    BEGIN
      IF vie.scan_detect(m.market_id, now()) IS NOT NULL THEN v_surges := v_surges + 1; END IF;
    EXCEPTION WHEN OTHERS THEN
      PERFORM vie.scan_log_event(m.venue, m.product_type, 'error', 'detect_failed', jsonb_build_object('symbol', m.symbol, 'error', left(SQLERRM, 300)));
    END;
  END LOOP;
  v_signals := vie.scan_signal_alerts(now());
  v_dispatch := vie.scan_dispatch(now());
  SELECT count(*) INTO v_pending FROM vie_app.market_alerts WHERE fanned_out_at IS NULL;
  v_daily := COALESCE((v_harvest ->> 'dailyCandles')::integer, 0);
  -- Wake the web service to send alerts, or to run the daily forward evaluation after new daily candles.
  IF v_pending > 0 THEN PERFORM vie_app.request_wake('market', 30);
  ELSIF v_daily > 0 THEN PERFORM vie_app.request_wake('daily', 300);
  END IF;
  RETURN jsonb_build_object('harvest', v_harvest, 'surges', v_surges, 'signalAlerts', v_signals, 'dispatch', v_dispatch, 'pendingAlerts', v_pending);
EXCEPTION WHEN OTHERS THEN
  PERFORM vie.scan_log_event(NULL, NULL, 'error', 'tick_failed', jsonb_build_object('error', left(SQLERRM, 300)));
  RETURN jsonb_build_object('error', left(SQLERRM, 300));
END;
$$;

-- Hourly pruning of the working set.
CREATE FUNCTION vie.scan_prune(p_now TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s vie.scan_settings;
  v_bars INTEGER;
  v_log INTEGER;
  v_alerts INTEGER;
  v_requests INTEGER;
BEGIN
  SELECT * INTO s FROM vie.scan_settings;
  DELETE FROM vie.scan_bars WHERE open_time < p_now - make_interval(days => s.bar_retention_days);
  GET DIAGNOSTICS v_bars = ROW_COUNT;
  DELETE FROM vie.scan_log WHERE at < p_now - interval '7 days';
  GET DIAGNOSTICS v_log = ROW_COUNT;
  DELETE FROM vie_app.market_alerts WHERE fanned_out_at < p_now - interval '30 days';
  GET DIAGNOSTICS v_alerts = ROW_COUNT;
  DELETE FROM vie.scan_requests WHERE dispatched_at < p_now - interval '1 hour';
  GET DIAGNOSTICS v_requests = ROW_COUNT;
  RETURN jsonb_build_object('bars', v_bars, 'log', v_log, 'alerts', v_alerts, 'requests', v_requests);
END;
$$;

-- The backstop also wakes the web service while market alerts wait to be sent.
CREATE OR REPLACE FUNCTION vie_app.wake_if_work_due() RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_updates BIGINT;
  v_messages BIGINT;
  v_alerts BIGINT;
BEGIN
  SELECT updates, messages INTO v_updates, v_messages FROM vie_app.due_work();
  SELECT count(*) INTO v_alerts FROM vie_app.market_alerts WHERE fanned_out_at IS NULL;
  IF v_updates = 0 AND v_messages = 0 AND v_alerts = 0 THEN RETURN 'idle'; END IF;
  RETURN CASE WHEN vie_app.request_wake('backstop', 50) THEN 'woken' ELSE 'debounced' END
         || ':updates=' || v_updates || ',messages=' || v_messages || ',alerts=' || v_alerts;
END;
$$;

-- ---------------------------------------------------------------------------
-- Forward-shadow engine (S05 on closed daily candles, then the rights-gated publication)
-- ---------------------------------------------------------------------------
-- The web service starts the engine as a short-lived child process under its own login (a member of
-- vie_engine), never under the product role. Each run is recorded here; the web service sees the record and
-- the daily-candle fingerprint through vie_app.v_engine_status and starts a run only when it changed.
CREATE TABLE vie.scan_engine_runs (
  run_id BIGSERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  -- the daily-candle fingerprint the run evaluated: newest daily open time and how many series had it
  daily_latest_open TIMESTAMPTZ,
  daily_series_at_latest INTEGER CHECK (daily_series_at_latest IS NULL OR daily_series_at_latest >= 0),
  summary JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(summary) = 'object'),
  CHECK ((status = 'running') = (finished_at IS NULL))
);
CREATE INDEX scan_engine_runs_recent_idx ON vie.scan_engine_runs (run_id DESC);

-- Daily-candle fingerprint of the scanner's forward-evaluated series.
CREATE FUNCTION vie.scan_daily_fingerprint() RETURNS TABLE (latest_open TIMESTAMPTZ, series_at_latest INTEGER, series_total INTEGER)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH s AS (
    SELECT cs.series_id, (SELECT max(mc.open_time) FROM vie.market_candles mc WHERE mc.series_id = cs.series_id) AS latest
      FROM vie.candle_series cs
     WHERE cs.forward_evaluation_enabled AND cs.timeframe = '1d'
       AND cs.series_id IN (SELECT series_1d_id FROM vie.scan_markets WHERE series_1d_id IS NOT NULL AND active)
  )
  SELECT max(latest), count(*) FILTER (WHERE latest = (SELECT max(latest) FROM s))::int, count(*)::int FROM s;
$$;

-- ---------------------------------------------------------------------------
-- What the web service (vie_product_app, no access to schema vie) may see and change
-- ---------------------------------------------------------------------------
CREATE VIEW vie_app.v_scan_venues AS
  SELECT v.venue, v.product_type, v.enabled, v.status, v.last_universe_at, v.last_ok_at, v.last_error, v.last_error_at,
         v.consecutive_failures, v.backoff_until, v.used_weight_1m, v.requests_sent, v.responses_ok, v.responses_failed,
         vie.scan_entitlement(v.venue, v.product_type, 'private_forward_research') IS NOT NULL AS collection_rights,
         vie.market_alert_audience(v.venue, v.product_type) AS alert_audience,
         (SELECT count(*) FROM vie.scan_markets m WHERE m.venue = v.venue AND m.product_type = v.product_type AND m.active) AS active_markets,
         (SELECT count(*) FROM vie.scan_markets m WHERE m.venue = v.venue AND m.product_type = v.product_type AND m.active
             AND m.evaluated_through >= now() - interval '15 minutes') AS current_markets,
         (SELECT max(m.evaluated_through) FROM vie.scan_markets m WHERE m.venue = v.venue AND m.product_type = v.product_type AND m.active) AS latest_window_end,
         (SELECT count(*) FROM vie.volume_surge_events e WHERE e.venue = v.venue AND e.product_type = v.product_type AND e.detected_at >= now() - interval '24 hours') AS surges_24h
    FROM vie.scan_venues v;

CREATE VIEW vie_app.v_scan_markets AS
  SELECT m.venue, m.product_type, m.symbol, m.base_asset, m.quote_asset, m.active, m.rank, m.quote_volume_24h, m.last_price, m.ranked_at,
         m.evaluated_through, m.last_eval_status, m.last_error
    FROM vie.scan_markets m;

-- Whether the forward-shadow engine has work: the fingerprint now against the last completed run's.
CREATE VIEW vie_app.v_engine_status AS
  SELECT st.forward_start_at, f.latest_open AS daily_latest_open, f.series_at_latest AS daily_series_at_latest, f.series_total AS daily_series_total,
         r.run_id AS last_run_id, r.status AS last_run_status, r.started_at AS last_run_started_at, r.finished_at AS last_run_finished_at,
         c.daily_latest_open AS done_latest_open, c.daily_series_at_latest AS done_series_at_latest, c.finished_at AS done_at,
         (st.forward_start_at IS NOT NULL AND f.latest_open IS NOT NULL
          AND (c.run_id IS NULL OR f.latest_open IS DISTINCT FROM c.daily_latest_open OR f.series_at_latest IS DISTINCT FROM c.daily_series_at_latest)) AS due
    FROM vie.scan_settings st
    CROSS JOIN vie.scan_daily_fingerprint() f
    LEFT JOIN LATERAL (SELECT * FROM vie.scan_engine_runs ORDER BY run_id DESC LIMIT 1) r ON true
    LEFT JOIN LATERAL (SELECT * FROM vie.scan_engine_runs WHERE status = 'completed' ORDER BY run_id DESC LIMIT 1) c ON true;

CREATE VIEW vie_app.v_scan_settings AS
  SELECT enabled, alert_multiple, high_multiple, window_minutes, baseline_days, cooldown_minutes, min_quote_volume_24h, min_baseline_turnover,
         universe_size, universe_refresh_minutes, bar_retention_days, daily_history_days, max_age_minutes, forward_start_at, updated_at, updated_by
    FROM vie.scan_settings;

CREATE VIEW vie_app.v_volume_surges AS
  SELECT event_id, venue, product_type, symbol, window_start, window_end, window_turnover, baseline_turnover, multiple, severity,
         price_open, price_close, price_change_pct, detected_at
    FROM vie.volume_surge_events;

CREATE VIEW vie_app.v_scan_log AS
  SELECT log_id, at, venue, product_type, level, event, detail FROM vie.scan_log;

-- Owner controls (the admin website records each change in vie_app.audit_log).
CREATE FUNCTION vie_app.scan_set_venue_enabled(p_venue TEXT, p_product TEXT, p_enabled BOOLEAN, p_actor TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_actor IS NULL OR char_length(p_actor) NOT BETWEEN 1 AND 128 THEN RAISE EXCEPTION 'actor required' USING ERRCODE = '22023'; END IF;
  UPDATE vie.scan_venues SET enabled = p_enabled, updated_at = now(), updated_by = p_actor,
         backoff_until = CASE WHEN p_enabled THEN NULL ELSE backoff_until END, consecutive_failures = CASE WHEN p_enabled THEN 0 ELSE consecutive_failures END
   WHERE venue = p_venue AND product_type = p_product;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown venue %/%', p_venue, p_product USING ERRCODE = '22023'; END IF;
  PERFORM vie.scan_log_event(p_venue, p_product, 'info', CASE WHEN p_enabled THEN 'venue_enabled' ELSE 'venue_disabled' END, jsonb_build_object('actor', p_actor));
  RETURN p_enabled;
END;
$$;

-- Change scanner settings. Only the keys given change; the table's CHECK constraints validate the result.
CREATE FUNCTION vie_app.scan_update_settings(p_changes JSONB, p_actor TEXT) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  k TEXT;
  v_result JSONB;
BEGIN
  IF p_actor IS NULL OR char_length(p_actor) NOT BETWEEN 1 AND 128 THEN RAISE EXCEPTION 'actor required' USING ERRCODE = '22023'; END IF;
  IF jsonb_typeof(p_changes) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'changes must be an object' USING ERRCODE = '22023'; END IF;
  FOR k IN SELECT jsonb_object_keys(p_changes) LOOP
    IF k NOT IN ('enabled', 'alert_multiple', 'high_multiple', 'window_minutes', 'baseline_days', 'cooldown_minutes', 'min_quote_volume_24h',
                 'min_baseline_turnover', 'universe_size', 'universe_refresh_minutes', 'max_age_minutes') THEN
      RAISE EXCEPTION 'setting % cannot be changed here', k USING ERRCODE = '22023';
    END IF;
  END LOOP;
  UPDATE vie.scan_settings SET
    enabled = COALESCE((p_changes ->> 'enabled')::boolean, enabled),
    alert_multiple = COALESCE((p_changes ->> 'alert_multiple')::numeric, alert_multiple),
    high_multiple = COALESCE((p_changes ->> 'high_multiple')::numeric, high_multiple),
    window_minutes = COALESCE((p_changes ->> 'window_minutes')::integer, window_minutes),
    baseline_days = COALESCE((p_changes ->> 'baseline_days')::integer, baseline_days),
    cooldown_minutes = COALESCE((p_changes ->> 'cooldown_minutes')::integer, cooldown_minutes),
    min_quote_volume_24h = COALESCE((p_changes ->> 'min_quote_volume_24h')::numeric, min_quote_volume_24h),
    min_baseline_turnover = COALESCE((p_changes ->> 'min_baseline_turnover')::numeric, min_baseline_turnover),
    universe_size = COALESCE((p_changes ->> 'universe_size')::integer, universe_size),
    universe_refresh_minutes = COALESCE((p_changes ->> 'universe_refresh_minutes')::integer, universe_refresh_minutes),
    max_age_minutes = COALESCE((p_changes ->> 'max_age_minutes')::integer, max_age_minutes),
    updated_at = now(), updated_by = p_actor;
  -- A smaller universe or a new size takes effect at the next refresh; force one.
  IF p_changes ? 'universe_size' OR p_changes ? 'min_quote_volume_24h' THEN UPDATE vie.scan_venues SET last_universe_at = NULL; END IF;
  SELECT to_jsonb(s) INTO v_result FROM vie_app.v_scan_settings s;
  PERFORM vie.scan_log_event(NULL, NULL, 'info', 'settings_changed', jsonb_build_object('actor', p_actor, 'changes', p_changes));
  RETURN v_result;
END;
$$;

-- Start forward-shadow tracking (S05 signals). Fixed once set: the start is the next 00:00 UTC after the owner's
-- decision and can never be moved, so no start date is chosen with hindsight and every signal is decided on daily
-- candles that closed after the commitment. Needs current collection rights for at least one venue and product.
CREATE FUNCTION vie_app.scan_start_forward(p_actor TEXT) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_existing TIMESTAMPTZ;
  v_start TIMESTAMPTZ;
  p_now CONSTANT TIMESTAMPTZ := now();  -- the database clock only: a caller can never backdate the start
BEGIN
  IF p_actor IS NULL OR char_length(p_actor) NOT BETWEEN 1 AND 128 THEN RAISE EXCEPTION 'actor required' USING ERRCODE = '22023'; END IF;
  SELECT forward_start_at INTO v_existing FROM vie.scan_settings FOR UPDATE;
  IF v_existing IS NOT NULL THEN RETURN jsonb_build_object('started', false, 'reason', 'already_set', 'forward_start_at', v_existing); END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_venues v WHERE vie.scan_entitlement(v.venue, v.product_type, 'private_forward_research', p_now) IS NOT NULL) THEN
    RETURN jsonb_build_object('started', false, 'reason', 'no_collection_rights', 'forward_start_at', NULL);
  END IF;
  v_start := (date_trunc('day', p_now AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC';
  UPDATE vie.scan_settings SET forward_start_at = v_start, updated_at = p_now, updated_by = p_actor;
  PERFORM vie.scan_log_event(NULL, NULL, 'info', 'forward_start_set', jsonb_build_object('actor', p_actor, 'forward_start_at', v_start));
  RETURN jsonb_build_object('started', true, 'reason', NULL, 'forward_start_at', v_start);
END;
$$;

REVOKE ALL ON FUNCTION vie_app.scan_set_venue_enabled(TEXT, TEXT, BOOLEAN, TEXT), vie_app.scan_update_settings(JSONB, TEXT),
  vie_app.scan_start_forward(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION vie.scan_tick(), vie.scan_prune(TIMESTAMPTZ), vie.scan_dispatch(TIMESTAMPTZ), vie.scan_harvest(TIMESTAMPTZ),
  vie.scan_http_get(TEXT) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    GRANT SELECT ON vie_app.v_scan_venues, vie_app.v_scan_markets, vie_app.v_scan_settings, vie_app.v_volume_surges, vie_app.v_scan_log, vie_app.v_engine_status TO vie_product_app;
    GRANT SELECT, UPDATE ON vie_app.market_alerts TO vie_product_app;
    GRANT EXECUTE ON FUNCTION vie_app.scan_set_venue_enabled(TEXT, TEXT, BOOLEAN, TEXT), vie_app.scan_update_settings(JSONB, TEXT), vie_app.scan_start_forward(TEXT) TO vie_product_app;
  END IF;
END;
$$;

INSERT INTO vie.schema_migrations (version) VALUES ('016_spatium_live_market_scan');

-- Forward-shadow engine role (NOLOGIN group; the login is created by `admin.js engine:login-role`).
-- Reads the research schema (not viewer tokens); writes only strategy, signal, evaluation, simulation and
-- publication records and its own run log. Publication stays behind the third-party-display rights gate in code
-- (buildPublication) and the database; no access to vie_app (users, chats, alerts) at all.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    BEGIN
      CREATE ROLE vie_engine NOLOGIN;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'vie_engine not created (no CREATEROLE); the forward-shadow engine stays disabled';
    END;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT USAGE ON SCHEMA vie, vie_pub TO vie_engine;
    GRANT SELECT ON ALL TABLES IN SCHEMA vie TO vie_engine;
    REVOKE SELECT ON vie.viewer_access_grants FROM vie_engine;
    GRANT SELECT ON ALL TABLES IN SCHEMA vie_pub TO vie_engine;
    GRANT INSERT, UPDATE ON vie.strategy_definitions, vie.strategy_versions, vie.signals, vie.signal_events, vie.evidence_snapshots,
      vie.strategy_evaluations, vie.signal_simulation_runs, vie.signal_simulation_legs, vie.research_runs, vie.publication_runs,
      vie.scan_engine_runs TO vie_engine;
    GRANT INSERT ON vie_pub.published_signals, vie_pub.published_snapshots, vie_pub.published_methodology TO vie_engine;
    GRANT INSERT, UPDATE ON vie_pub.current_publication TO vie_engine;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA vie, vie_pub TO vie_engine;
  END IF;
END $$;
