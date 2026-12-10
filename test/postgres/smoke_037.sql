DO $$
DECLARE
  entitlement UUID;
  wrong_entitlement UUID;
  candle_series UUID;
  wrong_series UUID;
  refusal TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vie.operating_profiles WHERE territory_code='NG') THEN
    INSERT INTO vie.operating_profiles(territory_code,location_label,location_kind,purpose,recorded_by)
    VALUES ('NG','migration smoke','test','private_research','migration-smoke');
  END IF;

  INSERT INTO vie.provider_entitlements(
    provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status,
    evidence_uri,reviewed_at,reviewer,terms_document,terms_retrieved_at,review_due_at,
    storage_permission,historical_backtesting_permission
  ) VALUES (
    'bybit-public-trades','bybit','spot','trades','archive_download','private_historical_research','NG','smoke-037-trades-v1','approved',
    'smoke://bybit-trades',now(),'migration-smoke','fixture terms',now(),now()+interval '30 days','permitted','permitted'
  ) ON CONFLICT (provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version) DO NOTHING;
  SELECT entitlement_id INTO entitlement FROM vie.provider_entitlements
   WHERE provider='bybit-public-trades' AND venue='bybit' AND product_type='spot' AND dataset='trades'
     AND access_channel='archive_download' AND purpose='private_historical_research' AND territory_code='NG'
     AND terms_version='smoke-037-trades-v1';

  INSERT INTO vie.candle_series(venue,product_type,symbol,timeframe,source_kind,provider,source_endpoint,purpose,entitlement_id)
  VALUES ('bybit','spot','BTCUSDT','1d','local_import','bybit-public-trades','https://public.bybit.com','private_historical_research',entitlement)
  ON CONFLICT (venue,product_type,symbol,timeframe,source_kind,purpose,provider) DO NOTHING;
  SELECT series_id INTO candle_series FROM vie.candle_series
   WHERE venue='bybit' AND product_type='spot' AND symbol='BTCUSDT' AND timeframe='1d'
     AND source_kind='local_import' AND purpose='private_historical_research' AND provider='bybit-public-trades';

  INSERT INTO vie.market_candles(series_id,open_time,close_time,open_price,high_price,low_price,close_price,base_volume,quote_volume,trade_count,source_endpoint,fetched_at)
  VALUES (candle_series,'2023-01-01 00:00:00+00','2023-01-02 00:00:00+00',100,102,99,101,3,302,2,
    'https://public.bybit.com/spot/BTCUSDT/BTCUSDT_2023-01-01.csv.gz',now())
  ON CONFLICT (series_id,open_time) DO NOTHING;

  IF NOT EXISTS (SELECT 1 FROM vie.market_candles WHERE series_id=candle_series AND open_time='2023-01-01 00:00:00+00') THEN
    RAISE EXCEPTION 'trades-entitled Bybit archive candle did not persist';
  END IF;

  INSERT INTO vie.provider_entitlements(
    provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status,
    evidence_uri,reviewed_at,reviewer,terms_document,terms_retrieved_at,review_due_at,
    storage_permission,historical_backtesting_permission
  ) VALUES (
    'bybit-public-trades','bybit','spot','klines','archive_download','private_historical_research','NG','smoke-037-wrong-klines-v1','approved',
    'smoke://wrong-klines',now(),'migration-smoke','fixture terms',now(),now()+interval '30 days','permitted','permitted'
  ) ON CONFLICT (provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version) DO NOTHING;
  SELECT entitlement_id INTO wrong_entitlement FROM vie.provider_entitlements
   WHERE provider='bybit-public-trades' AND venue='bybit' AND product_type='spot' AND dataset='klines'
     AND access_channel='archive_download' AND purpose='private_historical_research' AND territory_code='NG'
     AND terms_version='smoke-037-wrong-klines-v1';
  INSERT INTO vie.candle_series(venue,product_type,symbol,timeframe,source_kind,provider,source_endpoint,purpose)
  VALUES ('bybit','spot','ETHUSDT','1d','local_import','bybit-public-trades','https://public.bybit.com','private_historical_research')
  ON CONFLICT (venue,product_type,symbol,timeframe,source_kind,purpose,provider) DO NOTHING;
  SELECT series_id INTO wrong_series FROM vie.candle_series
   WHERE venue='bybit' AND product_type='spot' AND symbol='ETHUSDT' AND timeframe='1d'
     AND source_kind='local_import' AND purpose='private_historical_research' AND provider='bybit-public-trades';

  BEGIN
    UPDATE vie.candle_series SET entitlement_id=wrong_entitlement WHERE series_id=wrong_series;
    RAISE EXCEPTION 'EXPECTED_FAILURE_NOT_RAISED';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS refusal = MESSAGE_TEXT;
    IF refusal NOT LIKE '%dataset_mismatch%' THEN RAISE; END IF;
  END;
END $$;
