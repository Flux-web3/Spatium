BEGIN;
DO $$
DECLARE
  wrong_entitlement UUID;
  old_metadata_entitlement UUID;
  newer_metadata_entitlement UUID;
  refused TEXT;
BEGIN
  IF to_regclass('vie.funding_instrument_metadata_snapshots') IS NULL THEN
    RAISE EXCEPTION 'funding-specific metadata snapshot table is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid='vie.funding_instrument_metadata_snapshots'::regclass
       AND tgname='funding_instrument_metadata_rights_gate' AND NOT tgisinternal
  ) THEN RAISE EXCEPTION 'funding-specific metadata rights gate is missing'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid='vie.funding_instrument_metadata_snapshots'::regclass
       AND tgname='funding_instrument_metadata_append_only' AND NOT tgisinternal
  ) THEN RAISE EXCEPTION 'funding-specific metadata append-only guard is missing'; END IF;

  INSERT INTO vie.provider_entitlements(
    provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status,
    evidence_uri,reviewed_at,reviewer,terms_document,terms_retrieved_at,review_due_at,
    storage_permission,historical_backtesting_permission,created_at
  ) VALUES (
    'bybit','bybit','linear_perpetual','instrument_metadata','public_rest','private_historical_research',vie.current_territory(),'smoke-040-old-metadata-v1','approved',
    'smoke://old-metadata',now(),'migration-smoke','fixture terms',now(),now()+interval '30 days','permitted','permitted',now()-interval '1 minute'
  ) RETURNING entitlement_id INTO old_metadata_entitlement;

  INSERT INTO vie.provider_entitlements(
    provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status,created_at
  ) VALUES (
    'bybit','bybit','linear_perpetual','instrument_metadata','public_rest','private_historical_research',vie.current_territory(),'smoke-040-new-pending-metadata-v1','pending_written_clarification',now()
  ) RETURNING entitlement_id INTO newer_metadata_entitlement;

  BEGIN
    INSERT INTO vie.funding_instrument_metadata_snapshots(
      symbol,funding_interval_minutes,launch_time_ms,source_endpoint,payload_sha256,entitlement_id,fetched_at
    ) VALUES ('BTCUSDT',480,1585094400000,'https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=BTCUSDT',repeat('c',64),old_metadata_entitlement,now());
    RAISE EXCEPTION 'EXPECTED_FAILURE_NOT_RAISED';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS refused = MESSAGE_TEXT;
    IF refused NOT LIKE '%latest exact-scope entitlement%' THEN RAISE; END IF;
  END;

  INSERT INTO vie.provider_entitlements(
    provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status,
    evidence_uri,reviewed_at,reviewer,terms_document,terms_retrieved_at,review_due_at,
    storage_permission,historical_backtesting_permission
  ) VALUES (
    'bybit','bybit','linear_perpetual','klines','public_rest','private_historical_research',vie.current_territory(),'smoke-040-wrong-dataset-v1','approved',
    'smoke://wrong-dataset',now(),'migration-smoke','fixture terms',now(),now()+interval '30 days','permitted','permitted'
  ) RETURNING entitlement_id INTO wrong_entitlement;

  BEGIN
    INSERT INTO vie.funding_instrument_metadata_snapshots(
      symbol,funding_interval_minutes,launch_time_ms,source_endpoint,payload_sha256,entitlement_id,fetched_at
    ) VALUES ('BTCUSDT',480,1585094400000,'https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=BTCUSDT',repeat('a',64),wrong_entitlement,now());
    RAISE EXCEPTION 'EXPECTED_FAILURE_NOT_RAISED';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS refused = MESSAGE_TEXT;
    IF refused NOT LIKE '%dataset_mismatch%' THEN RAISE; END IF;
  END;
  IF (SELECT COUNT(*) FROM vie.funding_instrument_metadata_snapshots) <> 0 THEN
    RAISE EXCEPTION 'refused metadata snapshots should not have been stored';
  END IF;
END $$;
ROLLBACK;
