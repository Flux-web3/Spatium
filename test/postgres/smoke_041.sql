BEGIN;
DO $$
DECLARE
  v_entitlement_id UUID;
  funding_series UUID;
  n INTEGER;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='vie' AND table_name='funding_rates' AND column_name='mark_price'
  ) THEN RAISE EXCEPTION 'funding_rates.mark_price column is missing'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='vie' AND table_name='funding_rate_conflicts' AND column_name='existing_mark_price'
  ) THEN RAISE EXCEPTION 'funding conflict mark-price fields are missing'; END IF;

  INSERT INTO vie.provider_entitlements(
    provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status,
    evidence_uri,reviewed_at,reviewer,terms_document,terms_retrieved_at,review_due_at,
    storage_permission,historical_backtesting_permission
  ) VALUES (
    'binance','binance','linear_perpetual','funding_history','public_rest','private_historical_research',
    vie.current_territory(),'smoke-041-funding-mark-price-v1','approved',
    'smoke://funding-mark-price',now(),'migration-smoke','fixture terms',now(),now()+interval '30 days','permitted','permitted'
  ) RETURNING entitlement_id INTO v_entitlement_id;

  INSERT INTO vie.funding_series(venue,product_type,symbol,provider,source_endpoint,entitlement_id)
  VALUES ('binance','linear_perpetual','BTCUSDT','binance','https://fapi.binance.com/fapi/v1/fundingRate',v_entitlement_id)
  RETURNING series_id INTO funding_series;

  INSERT INTO vie.funding_rates(series_id,funding_time,rate,mark_price,source_ref,page_sha256)
  VALUES (funding_series,'2026-01-01 00:00:00+00',0.0001,90000,'smoke://funding-mark-price',repeat('a',64));

  INSERT INTO vie.funding_rate_conflicts(
    series_id,funding_time,existing_rate,observed_rate,existing_mark_price,observed_mark_price,source_ref,page_sha256
  ) VALUES (
    funding_series,'2026-01-01 00:00:00+00',0.0001,0.0002,90000,90100,'smoke://funding-mark-conflict',repeat('b',64)
  )
  ON CONFLICT (series_id,funding_time,existing_rate,observed_rate,existing_mark_price,observed_mark_price,page_sha256) DO NOTHING;
  INSERT INTO vie.funding_rate_conflicts(
    series_id,funding_time,existing_rate,observed_rate,existing_mark_price,observed_mark_price,source_ref,page_sha256
  ) VALUES (
    funding_series,'2026-01-01 00:00:00+00',0.0001,0.0002,90000,90100,'smoke://funding-mark-conflict',repeat('b',64)
  )
  ON CONFLICT (series_id,funding_time,existing_rate,observed_rate,existing_mark_price,observed_mark_price,page_sha256) DO NOTHING;
  SELECT COUNT(*) INTO n FROM vie.funding_rate_conflicts WHERE series_id=funding_series;
  IF n <> 1 THEN RAISE EXCEPTION 'duplicate mark-price conflict evidence was persisted'; END IF;

  BEGIN
    UPDATE vie.funding_rates SET mark_price=91000 WHERE series_id=funding_series;
    RAISE EXCEPTION 'EXPECTED_FAILURE_NOT_RAISED';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
END $$;
ROLLBACK;
