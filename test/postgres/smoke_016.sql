-- Migration 016 enforcement smoke: live market scan, rights gates, kline quality checks, volume-surge
-- detection, alert audience, and the pg_net dispatch/harvest path. Runs in one transaction and rolls back.
-- Exchange payloads below are built in the exchanges' documented formats from generated test values; they
-- exercise parsing only and are never stored outside this rolled-back transaction.
-- pg_net is not installed in CI: a stand-in schema "net" with the same call signature and response table
-- is created inside the transaction to drive scan_dispatch and scan_harvest.
BEGIN;

CREATE FUNCTION pg_temp.expect_reject(label TEXT, stmt TEXT, pattern TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
    RAISE EXCEPTION 'SMOKE16_NOT_REJECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'SMOKE16_NOT_REJECTED' THEN RAISE EXCEPTION 'smoke_016 [%]: accepted but must be rejected', label;
    ELSIF SQLERRM !~ pattern THEN RAISE EXCEPTION 'smoke_016 [%]: wrong reason: %', label, SQLERRM; END IF;
  END;
END;
$$;
CREATE FUNCTION pg_temp.check(label TEXT, ok BOOLEAN) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'smoke_016 [%] failed', label; END IF;
END;
$$;

-- Reference time: a 5-minute boundary; "now" for the detector is 30 seconds after it.
CREATE TEMP TABLE t AS SELECT ((extract(epoch FROM now())::bigint * 1000) / 300000) * 300000 AS ref_ms;
CREATE FUNCTION pg_temp.ref_ms() RETURNS BIGINT LANGUAGE sql AS $$ SELECT ref_ms FROM t $$;
CREATE FUNCTION pg_temp.at(p_ms BIGINT) RETURNS TIMESTAMPTZ LANGUAGE sql AS $$ SELECT to_timestamp(p_ms / 1000.0) $$;

-- Binance-format 5m klines from p_from_ms for p_count bars, quote turnover per bar p_qv (multiplied by p_mult for
-- bars at or after p_mult_from_ms).
CREATE FUNCTION pg_temp.binance_5m(p_from_ms BIGINT, p_count INTEGER, p_qv NUMERIC, p_mult NUMERIC, p_mult_from_ms BIGINT) RETURNS JSONB LANGUAGE sql AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_array(o, '100.0', '101.0', '99.0', '100.5', '10.0', o + 299999,
                    (p_qv * CASE WHEN o >= p_mult_from_ms THEN p_mult ELSE 1 END)::text, 42, '5.0', '500.0', '0') ORDER BY o), '[]'::jsonb)
    FROM generate_series(p_from_ms, p_from_ms + (p_count - 1)::bigint * 300000, 300000) o;
$$;

-- 1. Without pg_net nothing is sent; without rights nothing is collected.
SELECT pg_temp.check('dispatch without pg_net', vie.scan_dispatch(now()) ->> 'reason' = 'pg_net_unavailable');
SELECT pg_temp.check('no entitlement', vie.scan_entitlement('binance', 'spot', 'private_forward_research') IS NULL);
SELECT pg_temp.check('no audience', vie.market_alert_audience('binance', 'spot') IS NULL);
SELECT pg_temp.check('forward start needs collection rights', (vie_app.scan_start_forward('smoke') ->> 'reason') = 'no_collection_rights'
  AND (SELECT forward_start_at IS NULL FROM vie.scan_settings));
SELECT pg_temp.expect_reject('universe needs rights',
  $$SELECT vie.scan_apply_tickers('binance', 'spot', '[{"symbol":"BTCUSDT","quoteVolume":"900000000","lastPrice":"100"}]'::jsonb)$$, 'refused');

-- 2. Rights: an operating territory and an approved forward-research klines entitlement (fixture values).
INSERT INTO vie.operating_profiles (territory_code, location_label, location_kind, purpose, recorded_by)
  VALUES ('ZZ', 'smoke 016', 'test', 'private_research', 'smoke_016');
INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version,
  rights_status, evidence_uri, reviewed_at, terms_document, terms_retrieved_at, reviewer, review_due_at, storage_permission, retention_permission,
  forward_research_permission)
VALUES ('binance', 'binance', 'spot', 'klines', 'public_rest', 'private_forward_research', 'ZZ', 'smoke16-terms',
  'approved', 'https://example.invalid/review', now(), 'smoke fixture terms', now(), 'smoke reviewer', now() + interval '30 days', 'permitted', 'permitted', 'permitted');
SELECT pg_temp.check('entitlement found', vie.scan_entitlement('binance', 'spot', 'private_forward_research') IS NOT NULL);
SELECT pg_temp.check('other venue still refused', vie.scan_entitlement('bybit', 'spot', 'private_forward_research') IS NULL);
SELECT pg_temp.check('collection rights do not cover display', vie.market_alert_audience('binance', 'spot') IS NULL);

-- 3. Universe: USDT only, no stablecoins, no leveraged tokens, no dated futures, liquidity floor, top N.
UPDATE vie.scan_settings SET universe_size = 2;
SELECT pg_temp.check('universe applied', (vie.scan_apply_tickers('binance', 'spot', $$[
  {"symbol":"BTCUSDT","quoteVolume":"900000000.5","lastPrice":"100.5"},
  {"symbol":"USDCUSDT","quoteVolume":"800000000","lastPrice":"1.0001"},
  {"symbol":"ETHUSDT","quoteVolume":"500000000","lastPrice":"100.5"},
  {"symbol":"BTC3LUSDT","quoteVolume":"400000000","lastPrice":"2"},
  {"symbol":"BTCUSDT_250328","quoteVolume":"300000000","lastPrice":"100"},
  {"symbol":"ETHBTC","quoteVolume":"300000000","lastPrice":"0.03"},
  {"symbol":"SOLUSDT","quoteVolume":"100000000","lastPrice":"100"},
  {"symbol":"LOWUSDT","quoteVolume":"1000000","lastPrice":"1"},
  {"symbol":"BADUSDT","quoteVolume":"not-a-number","lastPrice":"1"}]$$::jsonb, pg_temp.at(pg_temp.ref_ms())) ->> 'active')::integer = 2);
SELECT pg_temp.check('active top 2', (SELECT array_agg(symbol ORDER BY rank) FROM vie.scan_markets WHERE active) = ARRAY['BTCUSDT', 'ETHUSDT']);
SELECT pg_temp.check('excluded symbols absent', NOT EXISTS (SELECT 1 FROM vie.scan_markets WHERE symbol IN ('USDCUSDT', 'BTC3LUSDT', 'LOWUSDT', 'BADUSDT')));
SELECT pg_temp.check('daily forward series registered',
  (SELECT count(*) FROM vie.scan_markets m JOIN vie.candle_series cs ON cs.series_id = m.series_1d_id
    WHERE cs.collection_enabled AND cs.forward_evaluation_enabled AND cs.purpose = 'private_forward_research' AND cs.timeframe = '1d') = 2);
SELECT pg_temp.check('cursors set', (SELECT bool_and(next_5m_ms % 300000 = 0 AND next_1d_ms % 86400000 = 0) FROM vie.scan_markets WHERE active));

-- 4. Kline quality: invalid and unclosed rows are never stored.
SELECT pg_temp.check('quality checks', (SELECT r ->> 'inserted' = '1' AND r ->> 'invalid' = '2' AND r ->> 'unclosed' = '1'
  FROM vie.scan_ingest_klines((SELECT market_id FROM vie.scan_markets WHERE symbol = 'BTCUSDT'), '5m',
    jsonb_build_array(
      jsonb_build_array(pg_temp.ref_ms() - 9 * 86400000, '1', '2', '0.5', '1.5', '1', pg_temp.ref_ms() - 9 * 86400000 + 299999, '10', 1),
      jsonb_build_array(pg_temp.ref_ms() - 9 * 86400000 + 300000, '1', '0.4', '0.5', '1.5', '1', pg_temp.ref_ms() - 9 * 86400000 + 599999, '10', 1),
      jsonb_build_array(pg_temp.ref_ms() - 9 * 86400000 + 600001, '1', '2', '0.5', '1.5', '1', pg_temp.ref_ms() - 9 * 86400000 + 900000, '10', 1),
      jsonb_build_array(pg_temp.ref_ms(), '1', '2', '0.5', '1.5', '1', pg_temp.ref_ms() + 299999, '10', 1)),
    pg_temp.at(pg_temp.ref_ms() + 30000), 0, pg_temp.ref_ms() + 300000, 'smoke') r));
SELECT pg_temp.expect_reject('bar must be closed',
  $$INSERT INTO vie.scan_bars VALUES ((SELECT market_id FROM vie.scan_markets WHERE symbol = 'BTCUSDT'), now(), 1, 1, 1, 1, 0, 0, 0, now())$$, 'scan_bars_check');

-- Bybit v5 format (newest first) parses oldest first; turnover is the quote volume.
SELECT pg_temp.check('bybit parse', (SELECT array_agg(quote_volume ORDER BY open_ms) = ARRAY[11::numeric, 22::numeric] AND bool_and(close_ms_raw IS NULL)
  FROM vie.scan_parse_klines('bybit', '{"retCode":0,"result":{"category":"spot","list":[["1700000300000","1","2","0.5","1.5","3","22"],["1700000000000","1","2","0.5","1.5","3","11"]]}}'::jsonb)));
SELECT pg_temp.check('wrong format parses to nothing', NOT EXISTS (SELECT 1 FROM vie.scan_parse_klines('bybit', '[[1,2]]'::jsonb)));

-- 5. Detection. 8 days + 1 hour of bars at 10,000 USDT per bar (120,000 per hour); the last hour at 4x (BTC) and 6x (ETH).
SELECT vie.scan_ingest_klines(market_id, '5m',
         pg_temp.binance_5m(pg_temp.ref_ms() - 8 * 86400000 - 3600000, 8 * 288 + 12, 10000, CASE symbol WHEN 'BTCUSDT' THEN 4 ELSE 6 END, pg_temp.ref_ms() - 3600000),
         pg_temp.at(pg_temp.ref_ms() + 20000), 0, pg_temp.ref_ms(), 'smoke')
  FROM vie.scan_markets WHERE active;
SELECT pg_temp.check('bars stored', (SELECT count(*) FROM vie.scan_bars) = 2 * (8 * 288 + 12) + 1);

SELECT pg_temp.check('BTC surge recorded', vie.scan_detect((SELECT market_id FROM vie.scan_markets WHERE symbol = 'BTCUSDT'), pg_temp.at(pg_temp.ref_ms() + 30000)) IS NOT NULL);
SELECT pg_temp.check('BTC surge values', (SELECT severity = 'alert' AND multiple = 4 AND window_turnover = 480000 AND baseline_turnover = 120000
  AND window_end = pg_temp.at(pg_temp.ref_ms()) AND window_start = pg_temp.at(pg_temp.ref_ms() - 3600000) AND price_change_pct = 0.5
  FROM vie.volume_surge_events WHERE symbol = 'BTCUSDT'));
SELECT pg_temp.check('no display rights: no alert queued',
  NOT EXISTS (SELECT 1 FROM vie_app.market_alerts) AND (SELECT last_eval_status FROM vie.scan_markets WHERE symbol = 'BTCUSDT') = 'surge_alert_not_delivered_no_display_rights');
SELECT pg_temp.check('evaluated once', vie.scan_detect((SELECT market_id FROM vie.scan_markets WHERE symbol = 'BTCUSDT'), pg_temp.at(pg_temp.ref_ms() + 60000)) IS NULL);
SELECT pg_temp.check('one event', (SELECT count(*) FROM vie.volume_surge_events) = 1);

-- Owner display rights: the ETH high-severity surge is queued for the owner only.
INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version,
  rights_status, evidence_uri, reviewed_at, terms_document, terms_retrieved_at, reviewer, review_due_at, storage_permission, retention_permission,
  internal_display_permission)
VALUES ('binance', 'binance', 'spot', 'klines', 'public_rest', 'internal_display', 'ZZ', 'smoke16-terms',
  'approved', 'https://example.invalid/review', now(), 'smoke fixture terms', now(), 'smoke reviewer', now() + interval '30 days', 'permitted', 'permitted', 'permitted');
SELECT pg_temp.check('owner audience', vie.market_alert_audience('binance', 'spot') = 'owner');
SELECT pg_temp.check('ETH surge', vie.scan_detect((SELECT market_id FROM vie.scan_markets WHERE symbol = 'ETHUSDT'), pg_temp.at(pg_temp.ref_ms() + 30000)) IS NOT NULL);
SELECT pg_temp.check('ETH high severity and owner alert', (SELECT e.severity = 'high' AND e.multiple = 6 AND a.audience = 'owner' AND a.kind = 'volume_surge'
  AND (a.payload ->> 'multiple')::numeric = 6 AND (a.payload ->> 'turnover')::numeric = 720000 AND (a.payload ->> 'baseline')::numeric = 120000
  FROM vie.volume_surge_events e JOIN vie_app.market_alerts a ON a.source_ref = 'surge:' || e.event_id WHERE e.symbol = 'ETHUSDT'));

-- Cooldown: the next window is still elevated but no second event within 120 minutes.
SELECT vie.scan_ingest_klines(market_id, '5m', pg_temp.binance_5m(pg_temp.ref_ms(), 1, 10000, 4, 0), pg_temp.at(pg_temp.ref_ms() + 320000), 0, pg_temp.ref_ms() + 300000, 'smoke')
  FROM vie.scan_markets WHERE symbol = 'BTCUSDT';
SELECT pg_temp.check('cooldown', vie.scan_detect((SELECT market_id FROM vie.scan_markets WHERE symbol = 'BTCUSDT'), pg_temp.at(pg_temp.ref_ms() + 330000)) IS NULL);
SELECT pg_temp.check('cooldown status', (SELECT last_eval_status FROM vie.scan_markets WHERE symbol = 'BTCUSDT') = 'cooldown');
-- Stale data is never evaluated as current.
SELECT vie.scan_ingest_klines(market_id, '5m', pg_temp.binance_5m(pg_temp.ref_ms() + 300000, 1, 10000, 1, 0), pg_temp.at(pg_temp.ref_ms() + 620000), 0, pg_temp.ref_ms() + 600000, 'smoke')
  FROM vie.scan_markets WHERE symbol = 'BTCUSDT';
SELECT pg_temp.check('stale window', vie.scan_detect((SELECT market_id FROM vie.scan_markets WHERE symbol = 'BTCUSDT'), pg_temp.at(pg_temp.ref_ms() + 86400000)) IS NULL);
SELECT pg_temp.check('stale status', (SELECT last_eval_status FROM vie.scan_markets WHERE symbol = 'BTCUSDT') = 'stale_window');

-- Incomplete baseline: a market with only the last hour has no decision.
INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset, active, rank, quote_volume_24h, last_price)
  VALUES ('binance', 'spot', 'NEWUSDT', 'NEW', true, 3, 900000000, 1);
SELECT vie.scan_ingest_klines(market_id, '5m', pg_temp.binance_5m(pg_temp.ref_ms() - 3600000, 12, 10000, 10, 0), pg_temp.at(pg_temp.ref_ms() + 20000), 0, pg_temp.ref_ms(), 'smoke')
  FROM vie.scan_markets WHERE symbol = 'NEWUSDT';
SELECT pg_temp.check('insufficient baseline', vie.scan_detect((SELECT market_id FROM vie.scan_markets WHERE symbol = 'NEWUSDT'), pg_temp.at(pg_temp.ref_ms() + 30000)) IS NULL);
SELECT pg_temp.check('insufficient baseline status', (SELECT last_eval_status FROM vie.scan_markets WHERE symbol = 'NEWUSDT') = 'insufficient_baseline');

-- Append-only events.
SELECT pg_temp.expect_reject('surge events are append-only', $$UPDATE vie.volume_surge_events SET multiple = 1$$, 'append-only');
SELECT pg_temp.expect_reject('surge events cannot be deleted', $$DELETE FROM vie.volume_surge_events$$, 'append-only');

-- 6. Rights are re-checked at write time: a venue without an entitlement cannot store bars.
INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('bybit', 'spot', 'XRPUSDT', 'XRP');
SELECT pg_temp.expect_reject('bar without rights',
  $$INSERT INTO vie.scan_bars VALUES ((SELECT market_id FROM vie.scan_markets WHERE venue = 'bybit'), now() - interval '1 hour' - (extract(epoch FROM now())::bigint % 300) * interval '1 second', 1, 1, 1, 1, 0, 0, 0, now())$$,
  'no approved, current klines public_rest entitlement');

-- 7. Dispatch and harvest through the pg_net stand-in.
CREATE SCHEMA net;
CREATE TABLE net.sent (id BIGSERIAL PRIMARY KEY, url TEXT NOT NULL, headers JSONB, timeout_milliseconds INTEGER);
CREATE TABLE net._http_response (id BIGINT, status_code INTEGER, content_type TEXT, headers JSONB, content TEXT, timed_out BOOLEAN, error_msg TEXT, created TIMESTAMPTZ DEFAULT now());
CREATE FUNCTION net.http_get(url TEXT, params JSONB DEFAULT '{}'::jsonb, headers JSONB DEFAULT '{}'::jsonb, timeout_milliseconds INTEGER DEFAULT 5000) RETURNS BIGINT
LANGUAGE sql AS $$ INSERT INTO net.sent (url, headers, timeout_milliseconds) VALUES (url, headers, timeout_milliseconds) RETURNING id $$;

UPDATE vie.scan_markets SET active = false WHERE symbol = 'NEWUSDT';
-- BTC's 5m bars are current; ETH is one hour behind.
UPDATE vie.scan_markets SET next_5m_ms = pg_temp.ref_ms() + 600000 WHERE symbol = 'BTCUSDT';
UPDATE vie.scan_markets SET next_5m_ms = pg_temp.ref_ms() - 3600000 WHERE symbol = 'ETHUSDT';
SELECT pg_temp.check('dispatch', (vie.scan_dispatch(pg_temp.at(pg_temp.ref_ms() + 330000)) ->> 'venuesWithoutRights')::integer = 3);
SELECT pg_temp.check('daily backfill and 5m requests queued',
  (SELECT count(*) FILTER (WHERE kind = 'kline_1d') = 2 AND count(*) FILTER (WHERE kind = 'kline_5m') = 1 AND count(*) FILTER (WHERE kind = 'tickers') = 0 FROM vie.scan_requests));
SELECT pg_temp.check('only rights-approved venue contacted', (SELECT bool_and(url LIKE 'https://api.binance.com/api/v3/klines?symbol=%') FROM net.sent));
SELECT pg_temp.check('5m request range', (SELECT q.start_ms = pg_temp.ref_ms() - 3600000 AND q.end_ms = pg_temp.ref_ms() AND q.url LIKE '%interval=5m%limit=13'
  FROM vie.scan_requests q JOIN vie.scan_markets m USING (market_id) WHERE q.kind = 'kline_5m' AND m.symbol = 'ETHUSDT'));
SELECT pg_temp.check('one request in flight per market', (vie.scan_dispatch(pg_temp.at(pg_temp.ref_ms() + 340000)) ->> 'sent')::integer = 0);

-- Responses: daily candles for BTC, a rate limit for ETH's daily request; ETH's 5m response has not arrived yet.
INSERT INTO net._http_response (id, status_code, headers, content, timed_out)
SELECT q.request_id, 200, '{"X-MBX-USED-WEIGHT-1M":"12"}'::jsonb,
       (SELECT jsonb_agg(jsonb_build_array(o, '100', '110', '90', '105', '1000', o + 86399999, '105000', 900) ORDER BY o)
          FROM generate_series(q.start_ms, q.end_ms + 86400000, 86400000) o)::text, false
  FROM vie.scan_requests q JOIN vie.scan_markets m USING (market_id) WHERE q.kind = 'kline_1d' AND m.symbol = 'BTCUSDT';
INSERT INTO net._http_response (id, status_code, headers, content, timed_out)
SELECT q.request_id, 429, '{"Retry-After":"120"}'::jsonb, '{"code":-1003,"msg":"Too many requests"}', false
  FROM vie.scan_requests q JOIN vie.scan_markets m USING (market_id) WHERE q.kind = 'kline_1d' AND m.symbol = 'ETHUSDT';
SELECT pg_temp.check('harvest', (vie.scan_harvest(pg_temp.at(pg_temp.ref_ms() + 350000)) ->> 'processed')::integer = 2);
SELECT pg_temp.check('daily candles stored through the series (closed only)', (SELECT count(*) BETWEEN 400 AND 401 FROM vie.market_candles mc
  JOIN vie.scan_markets m ON m.series_1d_id = mc.series_id WHERE m.symbol = 'BTCUSDT'));
SELECT pg_temp.check('daily cursor advanced', (SELECT m.next_1d_ms = (SELECT (extract(epoch FROM max(mc.open_time)) * 1000)::bigint + 86400000
  FROM vie.market_candles mc WHERE mc.series_id = m.series_1d_id) FROM vie.scan_markets m WHERE m.symbol = 'BTCUSDT'));
SELECT pg_temp.check('rate limit backs off the venue', (SELECT status = 'backoff' AND backoff_until >= now() + interval '119 seconds'
  FROM vie.scan_venues WHERE venue = 'binance' AND product_type = 'spot'));
SELECT pg_temp.check('responses consumed', NOT EXISTS (SELECT 1 FROM net._http_response) AND (SELECT count(*) FROM vie.scan_requests) = 1);
SELECT pg_temp.check('no dispatch during backoff', (vie.scan_dispatch(now()) ->> 'sent')::integer = 0);
-- A request with no response for three minutes is abandoned and counted as a failure.
-- (test clock: the request was dispatched at ref + 330 s; four minutes later it has timed out)
SELECT pg_temp.check('timeout', (vie.scan_harvest(pg_temp.at(pg_temp.ref_ms() + 330000 + 240000)) ->> 'processed')::integer = 0);
SELECT pg_temp.check('timed-out request dropped', NOT EXISTS (SELECT 1 FROM vie.scan_requests)
  AND (SELECT consecutive_failures FROM vie.scan_venues WHERE venue = 'binance' AND product_type = 'spot') >= 1);
-- A delisted symbol (HTTP 400) stops that market, not the venue.
UPDATE vie.scan_venues SET backoff_until = NULL, consecutive_failures = 0;
SELECT vie.scan_dispatch(pg_temp.at(pg_temp.ref_ms() + 330000));
INSERT INTO net._http_response (id, status_code, headers, content, timed_out)
SELECT q.request_id, 400, '{}'::jsonb, '{"code":-1121,"msg":"Invalid symbol."}', false
  FROM vie.scan_requests q JOIN vie.scan_markets m USING (market_id) WHERE q.kind = 'kline_1d' AND m.symbol = 'ETHUSDT';
SELECT vie.scan_harvest(pg_temp.at(pg_temp.ref_ms() + 350000));
SELECT pg_temp.check('market refused', (SELECT NOT active AND last_error LIKE 'http_400%' FROM vie.scan_markets WHERE symbol = 'ETHUSDT')
  AND (SELECT consecutive_failures = 0 FROM vie.scan_venues WHERE venue = 'binance' AND product_type = 'spot'));

-- Disabled venue: nothing is sent.
DELETE FROM vie.scan_requests;
SELECT vie_app.scan_set_venue_enabled('binance', 'spot', false, 'smoke');
SELECT pg_temp.check('disabled venue', (vie.scan_dispatch(pg_temp.at(pg_temp.ref_ms() + 900000)) ->> 'sent')::integer = 0);
SELECT pg_temp.check('disabled status', (SELECT status FROM vie.scan_venues WHERE venue = 'binance' AND product_type = 'spot') = 'disabled');
SELECT vie_app.scan_set_venue_enabled('binance', 'spot', true, 'smoke');
-- Scanner switch.
UPDATE vie.scan_settings SET enabled = false;
SELECT pg_temp.check('scanner off', vie.scan_dispatch(now()) ->> 'reason' = 'scanner_disabled');
UPDATE vie.scan_settings SET enabled = true;

-- 8. The backstop wakes the web service while alerts wait (no wake URL here, so "debounced").
SELECT pg_temp.check('backstop counts alerts', vie_app.wake_if_work_due() LIKE '%alerts=1');
SELECT pg_temp.check('no shadow-signal alerts before forward start', vie.scan_signal_alerts() = 0);
SELECT pg_temp.check('tick runs end to end', vie.scan_tick() ? 'dispatch');

-- 9. Settings validation.
SELECT pg_temp.expect_reject('unknown setting', $$SELECT vie_app.scan_update_settings('{"bar_retention_days": 1}'::jsonb, 'smoke')$$, 'cannot be changed');
SELECT pg_temp.expect_reject('high below alert', $$SELECT vie_app.scan_update_settings('{"high_multiple": 2}'::jsonb, 'smoke')$$, 'scan_settings_check');
SELECT pg_temp.check('settings change', (vie_app.scan_update_settings('{"alert_multiple": 3.5, "cooldown_minutes": 90}'::jsonb, 'smoke') ->> 'cooldown_minutes')::integer = 90);

-- 10. The web service role sees the vie_app views and alert queue, never schema vie.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    IF has_schema_privilege('vie_product_app', 'vie', 'USAGE') THEN RAISE EXCEPTION 'smoke_016: product role reaches schema vie'; END IF;
    SET LOCAL ROLE vie_product_app;
    PERFORM count(*) FROM vie_app.v_scan_venues;
    PERFORM count(*) FROM vie_app.v_scan_markets;
    PERFORM count(*) FROM vie_app.v_volume_surges;
    PERFORM count(*) FROM vie_app.v_scan_settings;
    IF (SELECT collection_rights FROM vie_app.v_scan_venues WHERE venue = 'binance' AND product_type = 'spot') IS NOT TRUE THEN
      RAISE EXCEPTION 'smoke_016: status view did not report rights';
    END IF;
    UPDATE vie_app.market_alerts SET fanned_out_at = now(), recipients = 1;
    PERFORM vie_app.scan_update_settings('{"universe_size": 30}'::jsonb, 'smoke-role');
    -- Forward start: the next 00:00 UTC by the database clock, once; a second call never moves it.
    IF (vie_app.scan_start_forward('smoke-role') ->> 'started')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'smoke_016: forward start refused with rights'; END IF;
    IF (SELECT forward_start_at FROM vie_app.v_scan_settings) <> (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC' THEN
      RAISE EXCEPTION 'smoke_016: forward start is not the next 00:00 UTC';
    END IF;
    IF vie_app.scan_start_forward('smoke-role-again') ->> 'reason' IS DISTINCT FROM 'already_set' THEN RAISE EXCEPTION 'smoke_016: forward start moved'; END IF;
    RESET ROLE;
  END IF;
END;
$$;

-- 11. Pruning keeps the baseline window.
SELECT pg_temp.check('prune', (vie.scan_prune(pg_temp.at(pg_temp.ref_ms() + 60000)) ->> 'bars')::integer = 1);

-- 12. Forward-shadow engine: due only with a forward start and a changed daily-candle fingerprint.
UPDATE vie.scan_settings SET forward_start_at = NULL;
SELECT pg_temp.check('engine idle without a forward start', (SELECT NOT due FROM vie_app.v_engine_status));
UPDATE vie.scan_settings SET forward_start_at = pg_temp.at(pg_temp.ref_ms());
SELECT pg_temp.check('engine due on new daily candles', (SELECT due AND daily_latest_open IS NOT NULL AND daily_series_at_latest >= 1 FROM vie_app.v_engine_status));
INSERT INTO vie.scan_engine_runs (status, finished_at, daily_latest_open, daily_series_at_latest)
SELECT 'completed', now(), daily_latest_open, daily_series_at_latest FROM vie_app.v_engine_status;
SELECT pg_temp.check('engine not due once the fingerprint is evaluated', (SELECT NOT due FROM vie_app.v_engine_status));
INSERT INTO vie.scan_engine_runs (status) VALUES ('running');
SELECT pg_temp.check('a running engine does not hide the last completed fingerprint', (SELECT NOT due AND last_run_status = 'running' FROM vie_app.v_engine_status));
SELECT pg_temp.expect_reject('engine run finished without a status', $$UPDATE vie.scan_engine_runs SET finished_at = now() WHERE status = 'running'$$, 'check constraint');
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    IF has_schema_privilege('vie_engine', 'vie_app', 'USAGE') THEN RAISE EXCEPTION 'smoke_016: engine role reaches vie_app (users, chats)'; END IF;
    IF has_table_privilege('vie_engine', 'vie.viewer_access_grants', 'SELECT') THEN RAISE EXCEPTION 'smoke_016: engine role reads viewer tokens'; END IF;
    IF has_table_privilege('vie_engine', 'vie.market_candles', 'INSERT') OR has_table_privilege('vie_engine', 'vie.provider_entitlements', 'UPDATE')
      THEN RAISE EXCEPTION 'smoke_016: engine role may change candles or rights'; END IF;
    SET LOCAL ROLE vie_engine;
    PERFORM count(*) FROM vie.market_candles;
    PERFORM count(*) FROM vie.candle_series;
    UPDATE vie.scan_engine_runs SET status = 'failed', finished_at = now() WHERE status = 'running';
    RESET ROLE;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    SET LOCAL ROLE vie_product_app;
    PERFORM due FROM vie_app.v_engine_status;
    RESET ROLE;
  END IF;
END;
$$;

ROLLBACK;
SELECT 'smoke_016 passed' AS result;
