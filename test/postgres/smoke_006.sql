\set ON_ERROR_STOP on
-- Migration 006 rights-gate smoke fixtures. Every expected refusal is checked
-- by reason; reaching 'EXPECTED_FAILURE_MISSING' re-raises and fails the run.

INSERT INTO vie.operating_profiles (territory_code, location_label, location_kind, purpose, recorded_by)
VALUES ('ZZ', 'smoke', 'test', 'private_research', 'smoke');

-- Fully evidenced Binance Spot REST klines approval for PRIVATE HISTORICAL research only.
INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version,
  rights_status, evidence_uri, reviewed_at, terms_document, terms_retrieved_at, reviewer, review_due_at, storage_permission, retention_permission,
  historical_backtesting_permission)
VALUES ('binance', 'binance', 'spot', 'klines', 'public_rest', 'private_historical_research', 'ZZ', 'smoke-terms-v1',
  'approved', 'https://example.invalid/review', now(), 'smoke fixture terms', now(), 'smoke reviewer', now() + interval '30 days', 'permitted', 'permitted',
  'permitted');
-- Binance Vision archive approval (separate licence, historical only).
INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version,
  rights_status, evidence_uri, reviewed_at, terms_document, terms_retrieved_at, reviewer, review_due_at, storage_permission,
  historical_backtesting_permission, forward_research_permission, third_party_display_permission, redistribution_permission, commercial_use_permission)
VALUES ('binance-vision', 'binance', 'spot', 'klines', 'archive_download', 'private_historical_research', 'ZZ', 'smoke-vision-v1',
  'approved', 'https://example.invalid/vision', now(), 'smoke vision terms', now(), 'smoke reviewer', now() + interval '30 days', 'permitted',
  'permitted', 'not_permitted', 'not_permitted', 'not_permitted', 'not_permitted');

INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, purpose) VALUES
  ('binance', 'spot', 'BTCUSDT', '1d', 'exchange_rest', 'binance', 'private_historical_research'),
  ('binance', 'spot', 'BTCUSDT', '1d', 'exchange_rest', 'binance', 'private_forward_research'),
  ('binance', 'linear_perpetual', 'BTCUSDT', '1d', 'exchange_rest', 'binance', 'private_historical_research'),
  ('binance', 'spot', 'ETHUSDT', '1d', 'exchange_rest', 'binance', 'private_historical_research'),
  ('binance', 'spot', 'SOLUSDT', '1d', 'local_import', 'binance-vision', 'private_historical_research');

DO $$
DECLARE
  rest UUID := (SELECT entitlement_id FROM vie.provider_entitlements WHERE terms_version = 'smoke-terms-v1');
  archive UUID := (SELECT entitlement_id FROM vie.provider_entitlements WHERE terms_version = 'smoke-vision-v1');
  hist UUID := (SELECT series_id FROM vie.candle_series WHERE symbol = 'BTCUSDT' AND product_type = 'spot' AND purpose = 'private_historical_research');
  fwd UUID := (SELECT series_id FROM vie.candle_series WHERE symbol = 'BTCUSDT' AND product_type = 'spot' AND purpose = 'private_forward_research');
  vision_series UUID := (SELECT series_id FROM vie.candle_series WHERE symbol = 'SOLUSDT');
BEGIN
  -- Matching historical approval enables the historical series.
  UPDATE vie.candle_series SET entitlement_id = rest, collection_enabled = true WHERE series_id = hist;
  IF vie.series_collection_refusal(hist, 'historical', now()) IS NOT NULL THEN RAISE EXCEPTION 'historical collection should be permitted'; END IF;
  -- The same series cannot be used for forward collection.
  IF vie.series_collection_refusal(hist, 'forward', now()) <> 'series_purpose_not_historical' AND vie.series_collection_refusal(hist, 'forward', now()) <> 'series_purpose_not_forward' THEN
    RAISE EXCEPTION 'historical series accepted forward mode';
  END IF;
  -- A historical entitlement cannot authorise a forward series.
  BEGIN
    UPDATE vie.candle_series SET entitlement_id = rest, collection_enabled = true WHERE series_id = fwd;
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%purpose_mismatch%' THEN RAISE EXCEPTION 'unexpected refusal: %', SQLERRM; END IF;
  END;
  -- Forward shadow evaluation is never enabled on a historical series.
  BEGIN
    UPDATE vie.candle_series SET forward_evaluation_enabled = true WHERE series_id = hist;
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  -- Spot entitlement cannot authorise the perpetual series.
  BEGIN
    UPDATE vie.candle_series SET entitlement_id = rest, collection_enabled = true WHERE product_type = 'linear_perpetual';
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%product_mismatch%' THEN RAISE EXCEPTION 'unexpected refusal: %', SQLERRM; END IF;
  END;
  -- An archive licence never authorises REST collection.
  BEGIN
    UPDATE vie.candle_series SET entitlement_id = archive, collection_enabled = true WHERE symbol = 'ETHUSDT';
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%access_channel_mismatch%' AND SQLERRM NOT LIKE '%binance_vision_archive_scope%' THEN RAISE EXCEPTION 'unexpected refusal: %', SQLERRM; END IF;
  END;
  -- An archive series cannot be a forward series.
  BEGIN
    INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, purpose)
    VALUES ('binance', 'spot', 'SOLUSDT', '4h', 'local_import', 'binance-vision', 'private_forward_research');
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  -- Vision entitlements cannot carry any purpose other than private historical research.
  BEGIN
    INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version, rights_status)
    VALUES ('binance-vision', 'binance', 'spot', 'klines', 'archive_download', 'commercial_use', 'ZZ', 'vision-commercial', 'pending');
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%vision_scope%' THEN RAISE EXCEPTION 'unexpected refusal: %', SQLERRM; END IF;
  END;
  -- The Vision archive series is importable but never publishable.
  UPDATE vie.candle_series SET entitlement_id = archive WHERE series_id = vision_series;
  IF vie.series_publication_refusal(vision_series) <> 'archive_import_never_publishable' THEN RAISE EXCEPTION 'Vision archive series publishable'; END IF;
  -- Private research never authorises external publication.
  IF vie.series_publication_refusal(hist) IS NULL THEN
    RAISE EXCEPTION 'private research entitlement allowed publication';
  END IF;
  -- Scope is immutable; deletes are refused; history is recorded.
  BEGIN
    UPDATE vie.provider_entitlements SET product_type = 'linear_perpetual' WHERE entitlement_id = rest;
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  BEGIN
    DELETE FROM vie.provider_entitlements WHERE entitlement_id = rest;
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  -- Approval without retrieved terms, reviewer, review date and purpose permission is refused ("HTTP 200 is not a licence").
  BEGIN
    INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version, rights_status, evidence_uri, reviewed_at)
    VALUES ('bybit', 'bybit', 'spot', 'klines', 'public_rest', 'private_historical_research', 'ZZ', 'http-200-is-not-a-licence', 'approved', 'https://example.invalid', now());
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%approval_evidence%' THEN RAISE EXCEPTION 'unexpected refusal: %', SQLERRM; END IF;
  END;
  -- Register view speaks the permission-state vocabulary.
  IF (SELECT permission_state FROM vie.entitlement_register WHERE entitlement_id = rest) <> 'approved_private_historical_research' THEN
    RAISE EXCEPTION 'register permission_state wrong';
  END IF;
  -- Revocation stops further writes at write time.
  UPDATE vie.provider_entitlements SET rights_status = 'revoked', review_notes = 'smoke revocation' WHERE entitlement_id = rest;
  BEGIN
    INSERT INTO vie.market_candles (series_id, open_time, close_time, open_price, high_price, low_price, close_price, base_volume, source_endpoint, fetched_at)
    VALUES (hist, '2024-01-01T00:00:00Z', '2024-01-02T00:00:00Z', 1, 2, 1, 2, 1, 'https://api.binance.com/api/v3/klines', '2024-01-03T00:00:00Z');
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%entitlement_revoked%' THEN RAISE EXCEPTION 'unexpected refusal: %', SQLERRM; END IF;
  END;
  IF vie.series_collection_refusal(hist, 'historical', now()) <> 'entitlement_revoked' THEN RAISE EXCEPTION 'revoked entitlement still permits collection'; END IF;
  -- Expiry blocks too.
  UPDATE vie.provider_entitlements SET expires_at = now() - interval '1 second' WHERE entitlement_id = archive;
  IF vie.entitlement_refusal(archive, 'binance', 'spot', 'klines', 'archive_download', 'private_historical_research', now()) <> 'entitlement_expired' THEN
    RAISE EXCEPTION 'expired entitlement not refused';
  END IF;
  IF (SELECT count(*) FROM vie.entitlement_history WHERE entitlement_id = rest) < 2 THEN
    RAISE EXCEPTION 'entitlement history not recorded';
  END IF;
END;
$$;
