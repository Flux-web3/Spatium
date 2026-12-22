-- Rollback smoke for 041: the 50 functions are back to no search_path setting.
DO $test$
DECLARE
  still_pinned int;
BEGIN
  SELECT count(*) INTO still_pinned FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname || '.' || p.proname = ANY (ARRAY['vie.anomaly_projection_mismatch','vie.apply_anomaly_history','vie.check_anomaly_event_started','vie.check_signal_projection','vie.current_territory','vie.endpoint_block_reason','vie.enforce_aggregate_mapping','vie.enforce_candle_series_rights','vie.enforce_candle_write_rights','vie.enforce_mapping_entitlement','vie.enforce_portfolio_event_order','vie.enforce_portfolio_ledger_balance','vie.enforce_portfolio_run_policy','vie.enforce_report_revision','vie.enforce_signal_event_sequence','vie.entitlement_refusal','vie.guard_baseline_observation','vie.guard_entitlement_change','vie.guard_experiment_result','vie.guard_feature_observation','vie.guard_notification_outbox','vie.guard_retention_policy','vie.is_permission_value','vie.jsonb_has_exact_keys','vie.portfolio_reconciliation','vie.protect_anomaly_event','vie.protect_signal_issuance','vie.protect_viewer_grant','vie.record_entitlement_history','vie.record_notification_enqueued','vie.reject_mutation','vie.reject_mutation_unless_retention','vie.scan_classify_klines','vie.scan_header','vie.scan_kline_url','vie.scan_log_event','vie.scan_parse_klines','vie.scan_rank_tickers','vie.scan_step_ms','vie.scan_ticker_url','vie.series_collection_refusal','vie.series_publication_refusal','vie.signal_event_violation','vie.signal_history_state','vie.signal_projection_mismatch','vie.timeframe_interval','vie.validate_market_candle','vie_app.guard_commercial_state','vie_app.guard_coupon_update','vie_app.guard_grant_update'])
     AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}'::text[])) c WHERE c LIKE 'search_path=%');
  IF still_pinned <> 0 THEN RAISE EXCEPTION 'migration 041 rollback left % functions pinned', still_pinned; END IF;
END;
$test$;
