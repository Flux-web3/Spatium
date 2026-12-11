\set ON_ERROR_STOP on
DO $test$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d' AND baseline_lookback_days=3 AND min_baseline_samples=3)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d' AND baseline_lookback_days=3 AND min_baseline_samples=3)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w' AND baseline_lookback_days=14 AND min_baseline_samples=14) THEN
  RAISE EXCEPTION 'same-slot baselines must require one observation for every lookback day';
 END IF;
END;
$test$;
