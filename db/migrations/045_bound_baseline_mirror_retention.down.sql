-- 045 down: market_candles is unconditionally append-only again and scan_prune no longer
-- touches it. Mirror rows already pruned are not restored: vie.scan_bars holds the same bars only
-- for scan_settings.bar_retention_days (15 on spatium-prod), so older pruned rows exist only in a backup.
-- Baseline observations are unconditionally append-only again too; pruned observations are not
-- restored (they are recomputable from candles and the registered policy).
DROP TRIGGER volume_baseline_observations_append_only ON vie.volume_baseline_observations;
CREATE TRIGGER volume_baseline_observations_append_only
  BEFORE UPDATE OR DELETE ON vie.volume_baseline_observations
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

DROP TRIGGER market_candles_append_only ON vie.market_candles;
CREATE TRIGGER market_candles_append_only
  BEFORE UPDATE OR DELETE ON vie.market_candles
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE OR REPLACE FUNCTION vie.scan_prune(p_now TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s vie.scan_settings;
  v_bars INTEGER;
  v_log INTEGER;
  v_alerts INTEGER;
  v_requests INTEGER;
BEGIN
  SELECT * INTO s FROM vie.scan_settings;
  DELETE FROM vie.scan_bars WHERE open_time < p_now - make_interval(days => s.bar_retention_days);
  GET DIAGNOSTICS v_bars = ROW_COUNT;
  DELETE FROM vie.scan_log WHERE at < p_now - interval '7 days';
  GET DIAGNOSTICS v_log = ROW_COUNT;
  DELETE FROM vie_app.market_alerts WHERE fanned_out_at < p_now - interval '30 days';
  GET DIAGNOSTICS v_alerts = ROW_COUNT;
  DELETE FROM vie.scan_requests WHERE dispatched_at < p_now - interval '1 hour';
  GET DIAGNOSTICS v_requests = ROW_COUNT;
  RETURN jsonb_build_object('bars', v_bars, 'log', v_log, 'alerts', v_alerts, 'requests', v_requests);
END;
$$;

DROP FUNCTION vie.guard_market_candle_mutation();
DROP FUNCTION vie.scan_mirror_retention_days();
DROP FUNCTION vie.guard_baseline_observation_mutation();
DROP FUNCTION vie.baseline_observation_retention_days();
DROP FUNCTION vie.set_retention_policy(TEXT, BOOLEAN, TEXT, TEXT, TEXT);
DROP FUNCTION vie.retention_policy_enabled(TEXT);
DROP TABLE vie.retention_policy_changes;
DELETE FROM vie.schema_migrations WHERE version = '045_bound_baseline_mirror_retention';
