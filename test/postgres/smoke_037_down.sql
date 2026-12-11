\set ON_ERROR_STOP on
DO $test$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d' AND baseline_lookback_days=3 AND min_baseline_samples=1) THEN
  RAISE EXCEPTION 'migration037 rollback did not restore the previous 1h sample threshold';
 END IF;
END;
$test$;
