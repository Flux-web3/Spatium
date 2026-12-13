-- Smoke for 041: the 50 previously mutable functions now pin search_path to
-- pg_catalog, pg_temp, none became SECURITY DEFINER, and no function in the VIE
-- schemas is left with a mutable search_path.
DO $test$
DECLARE
  pinned int;
  definer int;
  leftover int;
BEGIN
  SELECT count(*) INTO pinned FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname || '.' || p.proname = ANY (ARRAY['vie.anomaly_projection_mismatch','vie.apply_anomaly_history','vie.check_anomaly_event_started','vie.check_signal_projection','vie.current_territory','vie.endpoint_block_reason','vie.enforce_aggregate_mapping','vie.enforce_candle_series_rights','vie.enforce_candle_write_rights','vie.enforce_mapping_entitlement','vie.enforce_portfolio_event_order','vie.enforce_portfolio_ledger_balance','vie.enforce_portfolio_run_policy','vie.enforce_report_revision','vie.enforce_signal_event_sequence','vie.entitlement_refusal','vie.guard_baseline_observation','vie.guard_entitlement_change','vie.guard_experiment_result','vie.guard_feature_observation','vie.guard_notification_outbox','vie.guard_retention_policy','vie.is_permission_value','vie.jsonb_has_exact_keys','vie.portfolio_reconciliation','vie.protect_anomaly_event','vie.protect_signal_issuance','vie.protect_viewer_grant','vie.record_entitlement_history','vie.record_notification_enqueued','vie.reject_mutation','vie.reject_mutation_unless_retention','vie.scan_classify_klines','vie.scan_header','vie.scan_kline_url','vie.scan_log_event','vie.scan_parse_klines','vie.scan_rank_tickers','vie.scan_step_ms','vie.scan_ticker_url','vie.series_collection_refusal','vie.series_publication_refusal','vie.signal_event_violation','vie.signal_history_state','vie.signal_projection_mismatch','vie.timeframe_interval','vie.validate_market_candle','vie_app.guard_commercial_state','vie_app.guard_coupon_update','vie_app.guard_grant_update'])
     AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'];
  IF pinned <> 50 THEN RAISE EXCEPTION 'expected 50 pinned functions, found %', pinned; END IF;
  SELECT count(*) INTO definer FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname || '.' || p.proname = ANY (ARRAY['vie.anomaly_projection_mismatch','vie.apply_anomaly_history','vie.check_anomaly_event_started','vie.check_signal_projection','vie.current_territory','vie.endpoint_block_reason','vie.enforce_aggregate_mapping','vie.enforce_candle_series_rights','vie.enforce_candle_write_rights','vie.enforce_mapping_entitlement','vie.enforce_portfolio_event_order','vie.enforce_portfolio_ledger_balance','vie.enforce_portfolio_run_policy','vie.enforce_report_revision','vie.enforce_signal_event_sequence','vie.entitlement_refusal','vie.guard_baseline_observation','vie.guard_entitlement_change','vie.guard_experiment_result','vie.guard_feature_observation','vie.guard_notification_outbox','vie.guard_retention_policy','vie.is_permission_value','vie.jsonb_has_exact_keys','vie.portfolio_reconciliation','vie.protect_anomaly_event','vie.protect_signal_issuance','vie.protect_viewer_grant','vie.record_entitlement_history','vie.record_notification_enqueued','vie.reject_mutation','vie.reject_mutation_unless_retention','vie.scan_classify_klines','vie.scan_header','vie.scan_kline_url','vie.scan_log_event','vie.scan_parse_klines','vie.scan_rank_tickers','vie.scan_step_ms','vie.scan_ticker_url','vie.series_collection_refusal','vie.series_publication_refusal','vie.signal_event_violation','vie.signal_history_state','vie.signal_projection_mismatch','vie.timeframe_interval','vie.validate_market_candle','vie_app.guard_commercial_state','vie_app.guard_coupon_update','vie_app.guard_grant_update']) AND p.prosecdef;
  IF definer <> 0 THEN RAISE EXCEPTION 'migration 041 must not add SECURITY DEFINER (% found)', definer; END IF;
  SELECT count(*) INTO leftover FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname IN ('vie', 'vie_app', 'vie_pub') AND p.prokind IN ('f', 'p')
     AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}'::text[])) c WHERE c LIKE 'search_path=%');
  IF leftover <> 0 THEN RAISE EXCEPTION '% functions keep a mutable search_path', leftover; END IF;
  -- The pinned functions still work under a hostile caller search_path.
  PERFORM set_config('search_path', 'public', true);
  IF vie.timeframe_interval('1h') <> interval '1 hour' THEN RAISE EXCEPTION 'timeframe_interval changed behaviour'; END IF;
  IF vie.scan_step_ms('5m') <> 300000 THEN RAISE EXCEPTION 'scan_step_ms changed behaviour'; END IF;
  IF NOT vie.jsonb_has_exact_keys('{"a":1}'::jsonb, ARRAY['a']) THEN RAISE EXCEPTION 'jsonb_has_exact_keys changed behaviour'; END IF;
  PERFORM vie.current_territory();
END;
$test$;
