\\set ON_ERROR_STOP on
DO $test$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d' AND baseline_lookback_days=3 AND min_baseline_samples=3)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d' AND baseline_lookback_days=3 AND min_baseline_samples=3)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w' AND baseline_lookback_days=14 AND min_baseline_samples=14)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w' AND baseline_lookback_days=90 AND min_baseline_samples=68) THEN
  RAISE EXCEPTION 'rollback did not restore the 038-era built-in baseline profiles';
 END IF;
 IF EXISTS(SELECT 1 FROM vie.schema_migrations WHERE version='039_volume_profile_baseline_ranges') THEN
  RAISE EXCEPTION 'rollback left the 039 migration ledger entry';
 END IF;
END;
$test$;
