\set ON_ERROR_STOP on
DO $test$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d' AND baseline_lookback_days=3 AND min_baseline_samples=1)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d' AND baseline_lookback_days=3 AND min_baseline_samples=3) THEN
  RAISE EXCEPTION 'migration037 rollback must restore the exact 036 baseline thresholds (30m=1 sample, 1h=3 samples)';
 END IF;
END;
$test$;
