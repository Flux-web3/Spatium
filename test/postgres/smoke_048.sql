-- Smoke for migration 048 (market scope for surge explanations). Transactional and rolled back.
-- SYNTHETIC fixtures only: three overlapping surges, an investigation, and a non-overlapping surge.
\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE
  mk INTEGER; mk_b INTEGER; mk_c INTEGER; mk_d INTEGER; cw UUID;
  surge UUID := gen_random_uuid(); t0 TIMESTAMPTZ;
  rec jsonb; aud_b TEXT; aud_c TEXT; expect_same INTEGER; expect_venue INTEGER;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'vie_app' AND table_name = 'v_fi_surge_explanations' AND column_name = 'market_concurrency') THEN
    RAISE EXCEPTION 'market_concurrency column missing';
  END IF;
  IF EXISTS (SELECT 1 FROM vie.schema_migrations WHERE version = '048_surge_market_scope') IS NOT TRUE THEN
    RAISE EXCEPTION '048 version not recorded';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app')
     AND NOT has_table_privilege('vie_product_app', 'vie_app.v_fi_surge_explanations', 'SELECT') THEN
    RAISE EXCEPTION 'product role lost SELECT on the explanation view';
  END IF;
  IF has_table_privilege('public', 'vie_app.v_fi_surge_explanations', 'SELECT') THEN RAISE EXCEPTION 'PUBLIC can read explanations'; END IF;

  INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', 'SCOPESMKUSDT', 'SCOPESMK') RETURNING market_id INTO mk;
  INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('bybit', 'spot', 'SCOPESMKUSDT', 'SCOPESMK') RETURNING market_id INTO mk_b;
  INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', 'OTHERSMKUSDT', 'OTHERSMK') RETURNING market_id INTO mk_c;
  INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', 'NOVLPSMKUSDT', 'NOVLPSMK') RETURNING market_id INTO mk_d;
  INSERT INTO vie.fi_assets (asset_id, symbol, name, identity_status, identity_evidence, reviewer)
  VALUES ('smoke:scopesmk', 'SCOPESMK', 'Synthetic scope asset', 'VERIFIED', 'synthetic fixture', 'smoke');
  INSERT INTO vie.fi_asset_market_crosswalk (asset_id, market_id, relationship, verification_status, evidence_url, evidence_sha256, reviewer, valid_from)
  VALUES ('smoke:scopesmk', mk, 'SAME_ASSET_SPOT', 'VERIFIED', 'https://example.invalid/e', repeat('a', 64), 'smoke', now() - interval '1 day') RETURNING crosswalk_id INTO cw;
  -- The move starts after the crosswalk was recorded (investigations are point-in-time).
  PERFORM pg_sleep(0.02);
  t0 := clock_timestamp();

  INSERT INTO vie.volume_surge_events (event_id, market_id, venue, product_type, symbol, window_start, window_end, window_turnover, baseline_turnover,
    multiple, severity, price_open, price_close, price_change_pct, baseline_days, settings, detected_at)
  VALUES (surge, mk, 'binance', 'spot', 'SCOPESMKUSDT', t0, t0 + interval '30  milliseconds', 500, 100, 5, 'high', 1, 1.02, 2, 7, '{}', t0 + interval '30  milliseconds'),
         (gen_random_uuid(), mk_b, 'bybit', 'spot', 'SCOPESMKUSDT', t0 + interval '10  milliseconds', t0 + interval '40  milliseconds', 400, 100, 4, 'alert', 1, 1.01, 1, 7, '{}', t0 + interval '40  milliseconds'),
         (gen_random_uuid(), mk_c, 'binance', 'spot', 'OTHERSMKUSDT', t0 - interval '10  milliseconds', t0 + interval '20  milliseconds', 400, 100, 4, 'alert', 1, 1.01, 1, 7, '{}', t0 + interval '20  milliseconds'),
         -- Does not overlap: must not be counted.
         (gen_random_uuid(), mk_d, 'binance', 'spot', 'NOVLPSMKUSDT', t0 + interval '30  milliseconds', t0 + interval '60  milliseconds', 400, 100, 4, 'alert', 1, 1.01, 1, 7, '{}', t0 + interval '60  milliseconds');

  PERFORM pg_sleep(0.1);
  INSERT INTO vie.fi_surge_investigations (surge_event_id, market_id, crosswalk_id, asset_id, methodology_version, move_started_at, observed_at,
    attribution_as_of, status, event_count, potential_catalyst_count, source_policy_versions, input_metrics, attribution_hash)
  VALUES (surge, mk, cw, 'smoke:scopesmk', 'cfie-surge-v1', t0, t0 + interval '30  milliseconds', t0 + interval '31  milliseconds', 'NO_MATCHING_EVENT_CONTEXT', 0, 0, '[]', '{}', repeat('3', 64));

  SELECT market_concurrency INTO rec FROM vie_app.v_fi_surge_explanations WHERE surge_event_id = surge;
  IF rec IS NULL OR NOT (rec ? 'sameInstrumentOtherVenues' AND rec ? 'sameVenueOtherInstruments' AND rec ? 'otherInstruments' AND rec ? 'venuesWithSurges') THEN
    RAISE EXCEPTION 'concurrency summary incomplete: %', rec;
  END IF;
  aud_b := vie.market_alert_audience('bybit', 'spot', now());
  aud_c := vie.market_alert_audience('binance', 'spot', now());
  expect_same := CASE WHEN aud_b = 'public' THEN 1 ELSE 0 END;
  expect_venue := CASE WHEN aud_c = 'public' THEN 1 ELSE 0 END;
  IF (rec ->> 'sameInstrumentOtherVenues')::int <> expect_same THEN RAISE EXCEPTION 'cross-venue same instrument: got %, expected % (audience %)', rec, expect_same, aud_b; END IF;
  IF (rec ->> 'sameVenueOtherInstruments')::int <> expect_venue THEN RAISE EXCEPTION 'same venue other instrument: got %, expected % (audience %)', rec, expect_venue, aud_c; END IF;
  IF (rec ->> 'otherInstruments')::int <> expect_venue THEN RAISE EXCEPTION 'non-overlapping or same-instrument surge counted: %', rec; END IF;
  IF (SELECT price_change_pct FROM vie_app.v_fi_surge_explanations WHERE surge_event_id = surge) <> 2 THEN RAISE EXCEPTION 'price_change_pct not exposed'; END IF;
  RAISE NOTICE '048 smoke: concurrency % (audiences bybit=% binance=%)', rec, aud_b, aud_c;
END
$test$;
ROLLBACK;
