BEGIN;
DO $$
DECLARE
  valid_entitlement UUID;
  newer_pending_entitlement UUID;
  wrong_entitlement UUID;
  v_snapshot_id UUID;
  refusal TEXT;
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
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='vie_engine') THEN
    IF NOT has_table_privilege('vie_engine','vie.funding_instrument_metadata_snapshots','SELECT') THEN
      RAISE EXCEPTION 'research engine lacks read access to funding metadata evidence';
    END IF;
    IF has_table_privilege('vie_engine','vie.funding_instrument_metadata_snapshots','INSERT') OR
       has_table_privilege('vie_engine','vie.funding_instrument_metadata_snapshots','UPDATE') OR
       has_table_privilege('vie_engine','vie.funding_instrument_metadata_snapshots','DELETE') THEN
      RAISE EXCEPTION 'research engine can mutate funding metadata evidence';
    END IF;
  END IF;

  INSERT INTO vie.provider_entitlements(
    provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status,
    evidence_uri,reviewed_at,reviewer,terms_document,terms_retrieved_at,review_due_at,
    storage_permission,historical_backtesting_permission,created_at
  ) VALUES (
    'bybit','bybit','linear_perpetual','instrument_metadata','public_rest','private_historical_research',vie.current_territory(),'smoke-040-valid-metadata-v1','approved',
    'smoke://valid-metadata',now(),'migration-smoke','fixture terms',now(),now()+interval '30 days','permitted','permitted',now()-interval '1 minute'
  ) RETURNING entitlement_id INTO valid_entitlement;

  INSERT INTO vie.funding_instrument_metadata_snapshots(
    symbol,funding_interval_minutes,launch_time_ms,source_endpoint,payload_sha256,entitlement_id,fetched_at
  ) VALUES (
    'BTCUSDT',480,1585094400000,
    'https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=BTCUSDT',
    repeat('a',64),valid_entitlement,now()
  ) RETURNING snapshot_id INTO v_snapshot_id;

  IF (SELECT COUNT(*) FROM vie.funding_instrument_metadata_snapshots WHERE snapshot_id=v_snapshot_id) <> 1 THEN
    RAISE EXCEPTION 'approved Bybit metadata snapshot was not persisted';
  END IF;

  BEGIN
    UPDATE vie.funding_instrument_metadata_snapshots SET funding_interval_minutes=60 WHERE snapshot_id=v_snapshot_id;
    RAISE EXCEPTION 'EXPECTED_FAILURE_NOT_RAISED';
  EXCEPTION WHEN SQLSTATE '55000' THEN
    NULL;
  END;

  INSERT INTO vie.provider_entitlements(
    provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status,created_at
  ) VALUES (
    'bybit','bybit','linear_perpetual','instrument_metadata','public_rest','private_historical_research',
    vie.current_territory(),'smoke-040-new-pending-metadata-v1','pending_written_clarification',now()+interval '1 second'
  ) RETURNING entitlement_id INTO newer_pending_entitlement;

  BEGIN
    INSERT INTO vie.funding_instrument_metadata_snapshots(
      symbol,funding_interval_minutes,launch_time_ms,source_endpoint,payload_sha256,entitlement_id,fetched_at
    ) VALUES (
      'ETHUSDT',480,1585094400000,
      'https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=ETHUSDT',
      repeat('b',64),valid_entitlement,now()
    );
    RAISE EXCEPTION 'EXPECTED_FAILURE_NOT_RAISED';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS refusal = MESSAGE_TEXT;
    IF refusal NOT LIKE '%latest exact-scope entitlement%' THEN RAISE; END IF;
  END;

  INSERT INTO vie.provider_entitlements(
    provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status,
    evidence_uri,reviewed_at,reviewer,terms_document,terms_retrieved_at,review_due_at,
    storage_permission,historical_backtesting_permission
  ) VALUES (
    'bybit','bybit','linear_perpetual','klines','public_rest','private_historical_research',
    vie.current_territory(),'smoke-040-wrong-dataset-v1','approved',
    'smoke://wrong-dataset',now(),'migration-smoke','fixture terms',now(),now()+interval '30 days','permitted','permitted'
  ) RETURNING entitlement_id INTO wrong_entitlement;

  BEGIN
    INSERT INTO vie.funding_instrument_metadata_snapshots(
      symbol,funding_interval_minutes,launch_time_ms,source_endpoint,payload_sha256,entitlement_id,fetched_at
    ) VALUES (
      'SOLUSDT',480,1585094400000,
      'https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=SOLUSDT',
      repeat('c',64),wrong_entitlement,now()
    );
    RAISE EXCEPTION 'EXPECTED_FAILURE_NOT_RAISED';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS refusal = MESSAGE_TEXT;
    IF refusal NOT LIKE '%dataset_mismatch%' THEN RAISE; END IF;
  END;

  IF (SELECT COUNT(*) FROM vie.funding_instrument_metadata_snapshots) <> 1 THEN
    RAISE EXCEPTION 'refused metadata snapshots were persisted';
  END IF;
END $$;
ROLLBACK;
