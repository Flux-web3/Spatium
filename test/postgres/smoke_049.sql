-- Smoke for migration 049 (public surge feed). Transactional and rolled back; SYNTHETIC fixtures only.
\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE mk INTEGER; recent UUID := gen_random_uuid(); old UUID := gen_random_uuid(); n INTEGER; aud TEXT;
BEGIN
  IF has_table_privilege('public', 'vie_app.v_public_volume_surges', 'SELECT') THEN RAISE EXCEPTION 'PUBLIC can read the surge feed'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app')
     AND NOT has_table_privilege('vie_product_app', 'vie_app.v_public_volume_surges', 'SELECT') THEN RAISE EXCEPTION 'product role cannot read the feed'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app')
     AND has_schema_privilege('vie_product_app', 'vie', 'USAGE') THEN RAISE EXCEPTION 'product role must not gain vie USAGE'; END IF;
  INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', 'FEEDSMKUSDT', 'FEEDSMK') RETURNING market_id INTO mk;
  INSERT INTO vie.volume_surge_events (event_id, market_id, venue, product_type, symbol, window_start, window_end, window_turnover, baseline_turnover,
    multiple, severity, price_open, price_close, price_change_pct, baseline_days, settings, detected_at)
  VALUES (recent, mk, 'binance', 'spot', 'FEEDSMKUSDT', now() - interval '40 minutes', now() - interval '10 minutes', 500, 100, 5, 'high', 1, 1.02, 2, 7, '{}', now() - interval '9 minutes'),
         (old, mk, 'binance', 'spot', 'FEEDSMKUSDT', now() - interval '60 hours', now() - interval '59 hours', 500, 100, 5, 'high', 1, 1.02, 2, 7, '{}', now() - interval '59 hours');
  aud := vie.market_alert_audience('binance', 'spot', now());
  SELECT count(*) INTO n FROM vie_app.v_public_volume_surges WHERE event_id = recent;
  IF n <> (CASE WHEN aud = 'public' THEN 1 ELSE 0 END) THEN RAISE EXCEPTION 'recent public surge visibility wrong: % (audience %)', n, aud; END IF;
  SELECT count(*) INTO n FROM vie_app.v_public_volume_surges WHERE event_id = old;
  IF n <> 0 THEN RAISE EXCEPTION 'surges older than 48 hours must not be listed'; END IF;
  IF aud = 'public' AND (SELECT investigation_status FROM vie_app.v_public_volume_surges WHERE event_id = recent) IS NOT NULL THEN
    RAISE EXCEPTION 'uninvestigated surge must have a null status';
  END IF;
END
$test$;
ROLLBACK;
