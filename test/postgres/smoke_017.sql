-- Migration 017 smoke: owner risk acceptance is visible, scoped, revocable and distinct from provider approval.
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
  v_count INTEGER;
  v_forward UUID;
  v_public UUID;
  v_series UUID;
  v_audience TEXT;
BEGIN
  IF vie.current_territory() <> 'NG' THEN
    RAISE EXCEPTION 'migration 017 did not record the owner operating territory';
  END IF;

  SELECT count(*) INTO v_count
    FROM vie.provider_entitlements
   WHERE register_source_id IN (
     'B1-binance-spot-klines-rest', 'B4-binance-usdm-klines-rest',
     'Y1-bybit-spot-klines-rest', 'Y2-bybit-linear-klines-rest'
   )
     AND territory_code = 'NG'
     AND purpose IN ('private_forward_research', 'third_party_display')
     AND dataset = 'klines' AND access_channel = 'public_rest';
  IF v_count <> 8 THEN RAISE EXCEPTION 'expected 8 scoped pending entitlements, found %', v_count; END IF;

  IF EXISTS (
    SELECT 1 FROM vie.provider_entitlements
     WHERE register_source_id IN (
       'B1-binance-spot-klines-rest', 'B4-binance-usdm-klines-rest',
       'Y1-bybit-spot-klines-rest', 'Y2-bybit-linear-klines-rest'
     )
       AND (rights_status NOT IN ('pending_terms_review', 'pending_written_clarification')
         OR terms_document IS NOT NULL OR terms_retrieved_at IS NOT NULL OR document_hash IS NOT NULL
         OR reviewer IS NOT NULL OR storage_permission <> 'not_assessed'
         OR retention_permission <> 'not_assessed' OR third_party_display_permission <> 'not_assessed')
  ) THEN RAISE EXCEPTION 'owner risk acceptance must not fabricate provider approval or terms evidence'; END IF;

  IF EXISTS (
    SELECT 1 FROM vie.provider_entitlements e
     WHERE e.register_source_id IN (
       'B1-binance-spot-klines-rest', 'B4-binance-usdm-klines-rest',
       'Y1-bybit-spot-klines-rest', 'Y2-bybit-linear-klines-rest'
     )
       AND NOT vie.owner_risk_acceptance_active(e.entitlement_id, clock_timestamp())
  ) THEN RAISE EXCEPTION 'one or more owner risk acceptance records are missing or inactive'; END IF;

  SELECT entitlement_id INTO v_forward
    FROM vie.provider_entitlements
   WHERE register_source_id = 'B1-binance-spot-klines-rest'
     AND purpose = 'private_forward_research' AND territory_code = 'NG'
   ORDER BY created_at DESC LIMIT 1;
  SELECT entitlement_id INTO v_public
    FROM vie.provider_entitlements
   WHERE register_source_id = 'B1-binance-spot-klines-rest'
     AND purpose = 'third_party_display' AND territory_code = 'NG'
   ORDER BY created_at DESC LIMIT 1;

  IF v_forward IS NULL OR v_public IS NULL THEN RAISE EXCEPTION 'missing spot research or display entitlement'; END IF;
  IF vie.scan_entitlement('binance', 'spot', 'private_forward_research', clock_timestamp()) IS NULL THEN
    RAISE EXCEPTION 'scanner collection did not resolve the owner-risk-accepted Binance entitlement';
  END IF;
  IF vie.scan_entitlement('binance', 'spot', 'third_party_display', clock_timestamp()) IS NULL THEN
    RAISE EXCEPTION 'third-party display did not resolve the owner-risk-accepted Binance entitlement';
  END IF;
  v_audience := vie.market_alert_audience('binance', 'spot', clock_timestamp());
  IF v_audience <> 'public' THEN RAISE EXCEPTION 'market alerts should be public under the explicit owner risk decision, got %', v_audience; END IF;

  -- Exercise the normal series creation and DB collection gate, then verify the independent
  -- third-party-display scope permits publishing the scanner's SHADOW/SIMULATED series.
  PERFORM vie.scan_apply_tickers(
    'binance', 'spot',
    '[{"symbol":"BTCUSDT","quoteVolume":"100000000","lastPrice":"65000"}]'::jsonb,
    clock_timestamp()
  );
  SELECT series_1d_id INTO v_series
    FROM vie.scan_markets
   WHERE venue = 'binance' AND product_type = 'spot' AND symbol = 'BTCUSDT';
  IF v_series IS NULL THEN RAISE EXCEPTION 'scanner did not create its daily forward-research series'; END IF;
  IF vie.series_publication_refusal(v_series) IS NOT NULL THEN
    RAISE EXCEPTION 'scanner series should be publishable under the separate owner-risk-accepted display scope: %',
      vie.series_publication_refusal(v_series);
  END IF;

  -- Revoking the third-party display decision removes public alerting and publication immediately,
  -- while collection remains active until its separate private-forward decision is revoked.
  INSERT INTO vie.owner_risk_acceptance_events
    (entitlement_id, territory_code, action, actor, reason)
  VALUES (v_public, 'NG', 'revoked', 'smoke_017', 'Smoke test: revoke the public display risk decision and verify immediate denial.');
  IF vie.owner_risk_acceptance_active(v_public, clock_timestamp()) THEN RAISE EXCEPTION 'revoked public display decision is still active'; END IF;
  IF vie.market_alert_audience('binance', 'spot', clock_timestamp()) IS NOT NULL THEN
    RAISE EXCEPTION 'public alert audience must stop immediately after display decision revocation';
  END IF;
  IF vie.series_publication_refusal(v_series) IS NULL THEN
    RAISE EXCEPTION 'signal publication must stop immediately after display decision revocation';
  END IF;

  INSERT INTO vie.owner_risk_acceptance_events
    (entitlement_id, territory_code, action, actor, reason)
  VALUES (v_forward, 'NG', 'revoked', 'smoke_017', 'Smoke test: revoke the collection risk decision and verify immediate denial.');
  IF vie.scan_entitlement('binance', 'spot', 'private_forward_research', clock_timestamp()) IS NOT NULL THEN
    RAISE EXCEPTION 'scanner collection must stop immediately after collection decision revocation';
  END IF;
END;
$$;

ROLLBACK;
