DO $$
DECLARE
  entitlement UUID;
  wrong_entitlement UUID;
  funding_series UUID;
  wrong_series UUID;
  refusal TEXT;
BEGIN
  IF to_regclass('vie.funding_series') IS NULL OR to_regclass('vie.funding_rates') IS NULL
     OR to_regclass('vie.funding_rate_conflicts') IS NULL THEN
    RAISE EXCEPTION 'funding history tables are missing';
  END IF;

  INSERT INTO vie.provider_entitlements(
    provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status,
    evidence_uri,reviewed_at,reviewer,terms_document,terms_retrieved_at,review_due_at,
    storage_permission,historical_backtesting_permission
  ) VALUES (
    'bybit','bybit','linear_perpetual','funding_history','public_rest','private_historical_research','NG','smoke-038-funding-v1','approved',
    'smoke://bybit-funding',now(),'migration-smoke','fixture terms',now(),now()+interval '30 days','permitted','permitted'
  ) ON CONFLICT (provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version) DO NOTHING;
  SELECT entitlement_id INTO entitlement FROM vie.provider_entitlements
   WHERE provider='bybit' AND venue='bybit' AND product_type='linear_perpetual' AND dataset='funding_history'
     AND access_channel='public_rest' AND purpose='private_historical_research' AND territory_code='NG'
     AND terms_version='smoke-038-funding-v1';

  INSERT INTO vie.funding_series(venue,product_type,symbol,provider,source_endpoint)
  VALUES ('bybit','linear_perpetual','BTCUSDT','bybit','https://api.bybit.com/v5/market/funding/history')
  ON CONFLICT (venue,product_type,symbol,provider) DO NOTHING;
  SELECT series_id INTO funding_series FROM vie.funding_series WHERE venue='bybit' AND symbol='BTCUSDT' AND provider='bybit';
  UPDATE vie.funding_series SET entitlement_id=entitlement WHERE series_id=funding_series;

  INSERT INTO vie.funding_rates(series_id,funding_time,rate,source_ref,page_sha256)
  VALUES (funding_series,'2026-01-01 00:00:00+00',0.0001,'smoke://funding-page',repeat('a',64))
  ON CONFLICT (series_id,funding_time) DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM vie.funding_rates WHERE series_id=funding_series AND funding_time='2026-01-01 00:00:00+00') THEN
    RAISE EXCEPTION 'funding rate did not persist';
  END IF;

  BEGIN
    UPDATE vie.funding_rates SET rate=0.0002 WHERE series_id=funding_series AND funding_time='2026-01-01 00:00:00+00';
    RAISE EXCEPTION 'EXPECTED_FAILURE_NOT_RAISED';
  EXCEPTION WHEN SQLSTATE '55000' THEN
    GET STACKED DIAGNOSTICS refusal = MESSAGE_TEXT;
    IF refusal NOT LIKE '%append-only%' THEN RAISE; END IF;
  END;

  IF NOT EXISTS (
    SELECT 1 FROM vie.funding_rate_conflicts
     WHERE series_id=funding_series AND funding_time='2026-01-01 00:00:00+00'
       AND existing_rate=0.0001 AND observed_rate=0.0002
  ) THEN
    INSERT INTO vie.funding_rate_conflicts(series_id,funding_time,existing_rate,observed_rate,source_ref,page_sha256)
    VALUES (funding_series,'2026-01-01 00:00:00+00',0.0001,0.0002,'smoke://conflict',repeat('b',64));
  END IF;
  INSERT INTO vie.funding_rate_conflicts(series_id,funding_time,existing_rate,observed_rate,source_ref,page_sha256)
  VALUES (funding_series,'2026-01-01 00:00:00+00',0.0001,0.0002,'smoke://conflict',repeat('b',64))
  ON CONFLICT (series_id,funding_time,existing_rate,observed_rate,page_sha256) DO NOTHING;
  IF (SELECT COUNT(*) FROM vie.funding_rate_conflicts WHERE series_id=funding_series) <> 1 THEN
    RAISE EXCEPTION 'repeated conflict page created duplicate evidence rows';
  END IF;
  BEGIN
    UPDATE vie.funding_rate_conflicts SET observed_rate=0.0003
     WHERE series_id=funding_series AND funding_time='2026-01-01 00:00:00+00' AND observed_rate=0.0002;
    RAISE EXCEPTION 'EXPECTED_FAILURE_NOT_RAISED';
  EXCEPTION WHEN SQLSTATE '55000' THEN
    GET STACKED DIAGNOSTICS refusal = MESSAGE_TEXT;
    IF refusal NOT LIKE '%append-only%' THEN RAISE; END IF;
  END;

  INSERT INTO vie.provider_entitlements(
    provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status,
    evidence_uri,reviewed_at,reviewer,terms_document,terms_retrieved_at,review_due_at,
    storage_permission,historical_backtesting_permission
  ) VALUES (
    'bybit','bybit','linear_perpetual','klines','public_rest','private_historical_research','NG','smoke-038-wrong-klines-v1','approved',
    'smoke://wrong-klines',now(),'migration-smoke','fixture terms',now(),now()+interval '30 days','permitted','permitted'
  ) ON CONFLICT (provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version) DO NOTHING;
  SELECT entitlement_id INTO wrong_entitlement FROM vie.provider_entitlements
   WHERE provider='bybit' AND venue='bybit' AND product_type='linear_perpetual' AND dataset='klines'
     AND access_channel='public_rest' AND purpose='private_historical_research' AND territory_code='NG'
     AND terms_version='smoke-038-wrong-klines-v1';
  INSERT INTO vie.funding_series(venue,product_type,symbol,provider,source_endpoint)
  VALUES ('bybit','linear_perpetual','ETHUSDT','bybit','https://api.bybit.com/v5/market/funding/history')
  ON CONFLICT (venue,product_type,symbol,provider) DO NOTHING;
  SELECT series_id INTO wrong_series FROM vie.funding_series WHERE venue='bybit' AND symbol='ETHUSDT' AND provider='bybit';
  BEGIN
    UPDATE vie.funding_series SET entitlement_id=wrong_entitlement WHERE series_id=wrong_series;
    RAISE EXCEPTION 'EXPECTED_FAILURE_NOT_RAISED';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS refusal = MESSAGE_TEXT;
    IF refusal NOT LIKE '%dataset_mismatch%' THEN RAISE; END IF;
  END;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='vie.funding_rates'::regclass AND tgname='funding_rates_append_only' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'funding rates append-only trigger is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='vie.funding_rates'::regclass AND tgname='funding_rates_rights_gate' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'funding rates rights gate is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='vie_engine') THEN
    IF NOT has_table_privilege('vie_engine','vie.funding_series','SELECT') OR
       NOT has_table_privilege('vie_engine','vie.funding_rates','SELECT') OR
       NOT has_table_privilege('vie_engine','vie.funding_rate_conflicts','SELECT') THEN
      RAISE EXCEPTION 'research engine lacks read-only funding evidence access';
    END IF;
    IF has_table_privilege('vie_engine','vie.funding_rates','INSERT') OR
       has_table_privilege('vie_engine','vie.funding_rates','UPDATE') OR
       has_table_privilege('vie_engine','vie.funding_rates','DELETE') THEN
      RAISE EXCEPTION 'research engine can mutate funding source data';
    END IF;
  END IF;
END $$;
