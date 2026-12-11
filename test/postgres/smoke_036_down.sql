DO $test$
DECLARE v_def TEXT;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_5m_6h' AND enabled=false AND baseline_lookback_minutes=360 AND min_baseline_samples=58) THEN RAISE EXCEPTION 'rollback did not restore migration-024 5m profile'; END IF;
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d' AND baseline_lookback_days=7 AND min_baseline_samples=7)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d' AND baseline_lookback_days=14 AND min_baseline_samples=14)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w' AND baseline_lookback_days=30 AND min_baseline_samples=30)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w' AND baseline_lookback_days=90 AND min_baseline_samples=68) THEN RAISE EXCEPTION 'rollback did not restore migration-024 profile defaults'; END IF;
 v_def:=pg_get_functiondef('vie.scan_dispatch(timestamptz)'::regprocedure);
 IF position('kind=''kline_5m''' IN v_def)>=position('kind=''kline_1d''' IN v_def) THEN RAISE EXCEPTION 'rollback did not restore 5m-first scheduler'; END IF;
END;
$test$;
