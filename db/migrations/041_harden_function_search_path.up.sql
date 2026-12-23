-- 041: pin search_path on the 50 functions the Supabase security advisor flags as
-- "function_search_path_mutable" (lint 0011) on spatium-prod.
--
-- Every body below already schema-qualifies the vie/vie_app objects it uses, and the
-- prosrc of each function on spatium-prod matched this repository byte for byte when
-- this migration was written (md5 compared on 13 Dec 2026), so pinning the path to
-- pg_catalog, pg_temp changes no behaviour; it only stops a caller's search_path from
-- redirecting unqualified built-ins. pg_temp is listed last so temporary objects can
-- never shadow anything.
--
-- Nothing here adds SECURITY DEFINER, changes grants, or enables RLS.
-- NUMBERING: this file is 041 on its branch only so the contiguous-from-001 loader can
-- run the suite. The fundamentals branch already uses 041-043; rename this pair to the
-- next free number (044 at the time of writing) before merging after that work.

ALTER FUNCTION vie.anomaly_projection_mismatch(p_event text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.apply_anomaly_history() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.check_anomaly_event_started() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.check_signal_projection() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.current_territory() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.endpoint_block_reason(p_origin text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.enforce_aggregate_mapping() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.enforce_candle_series_rights() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.enforce_candle_write_rights() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.enforce_mapping_entitlement() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.enforce_portfolio_event_order() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.enforce_portfolio_ledger_balance() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.enforce_portfolio_run_policy() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.enforce_report_revision() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.enforce_signal_event_sequence() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.entitlement_refusal(p_entitlement_id uuid, p_venue text, p_product text, p_dataset text, p_channel text, p_purpose text, p_at timestamp with time zone) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.guard_baseline_observation() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.guard_entitlement_change() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.guard_experiment_result() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.guard_feature_observation() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.guard_notification_outbox() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.guard_retention_policy() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.is_permission_value(v text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.jsonb_has_exact_keys(doc jsonb, allowed text[]) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.portfolio_reconciliation(p_run_id uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.protect_anomaly_event() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.protect_signal_issuance() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.protect_viewer_grant() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.record_entitlement_history() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.record_notification_enqueued() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.reject_mutation() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.reject_mutation_unless_retention() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.scan_classify_klines(p_venue text, p_payload jsonb, p_step bigint, p_fetched_ms bigint, p_start_ms bigint, p_end_ms bigint) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.scan_header(p_headers jsonb, p_name text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.scan_kline_url(p_venue text, p_product text, p_symbol text, p_interval text, p_start_ms bigint, p_end_ms bigint, p_limit integer) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.scan_log_event(p_venue text, p_product text, p_level text, p_event text, p_detail jsonb) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.scan_parse_klines(p_venue text, p_payload jsonb) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.scan_rank_tickers(p_venue text, p_payload jsonb, p_min_quote_volume numeric) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.scan_step_ms(p_interval text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.scan_ticker_url(p_venue text, p_product text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.series_collection_refusal(p_series_id uuid, p_mode text, p_at timestamp with time zone) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.series_publication_refusal(p_series_id uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.signal_event_violation(p_event vie.signal_events) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.signal_history_state(p_signal uuid, p_before_sequence integer) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.signal_projection_mismatch(p_signal uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.timeframe_interval(tf text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie.validate_market_candle() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie_app.guard_commercial_state() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie_app.guard_coupon_update() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION vie_app.guard_grant_update() SET search_path = pg_catalog, pg_temp;

DO $check$
DECLARE
  mutable_left text;
BEGIN
  SELECT string_agg(n.nspname || '.' || p.proname, ', ' ORDER BY 1) INTO mutable_left
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname IN ('vie', 'vie_app', 'vie_pub') AND p.prokind IN ('f', 'p')
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(coalesce(p.proconfig, '{}'::text[])) c WHERE c LIKE 'search_path=%');
  IF mutable_left IS NOT NULL THEN
    RAISE EXCEPTION 'functions still have a mutable search_path: %', mutable_left;
  END IF;
END;
$check$;
