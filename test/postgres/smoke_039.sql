\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE r RECORD;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM vie.scan_settings WHERE baseline_days>=30 AND bar_retention_days>=34 AND daily_history_days>=180) THEN
  RAISE EXCEPTION 'scanner retention must cover the 30-day intraday and 180-day daily maximums';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d' AND baseline_lookback_days=7 AND min_baseline_samples=7) THEN RAISE EXCEPTION '30m default must be 7 days'; END IF;
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d' AND baseline_lookback_days=14 AND min_baseline_samples=14) THEN RAISE EXCEPTION '1h default must be 14 days'; END IF;
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w' AND baseline_lookback_days=30 AND min_baseline_samples=30) THEN RAISE EXCEPTION '4h default must be 30 days'; END IF;
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w' AND baseline_lookback_days=90 AND min_baseline_samples=68) THEN RAISE EXCEPTION 'daily default must be 90 days with 75 percent sample floor'; END IF;
 PERFORM vie_app.scan_update_surge_rule('surge_30m_3d','{"lookback_days":14}'::jsonb,'smoke_039');
 PERFORM vie_app.scan_update_surge_rule('surge_1h_1_3d','{"lookback_days":7}'::jsonb,'smoke_039');
 PERFORM vie_app.scan_update_surge_rule('surge_4h_2w','{"lookback_days":14}'::jsonb,'smoke_039');
 PERFORM vie_app.scan_update_surge_rule('surge_4h_2w','{"lookback_days":30}'::jsonb,'smoke_039');
 PERFORM vie_app.scan_update_surge_rule('surge_1d_4w','{"lookback_days":30}'::jsonb,'smoke_039');
 PERFORM vie_app.scan_update_surge_rule('surge_1d_4w','{"lookback_days":180}'::jsonb,'smoke_039');
 PERFORM vie_app.scan_create_surge_rule('smoke_custom_7d_039','Custom 45m seven-day slot',45,7,3,5,30,1000,'smoke_039');
 PERFORM vie_app.scan_create_surge_rule('smoke_custom_30d_039','Custom 45m thirty-day slot',45,30,3,5,30,1000,'smoke_039');
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='smoke_custom_7d_039' AND baseline_lookback_days=7)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='smoke_custom_30d_039' AND baseline_lookback_days=30) THEN
  RAISE EXCEPTION 'custom same-slot rules must accept the documented 7–30 day range';
 END IF;
 BEGIN
  PERFORM vie_app.scan_create_surge_rule('smoke_custom_6d_039','Invalid 45m six-day slot',45,6,3,5,30,1000,'smoke_039');
  RAISE EXCEPTION 'custom same-slot rule accepted fewer than 7 days';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  PERFORM vie_app.scan_create_surge_rule('smoke_custom_31d_039','Invalid 45m thirty-one-day slot',45,31,3,5,30,1000,'smoke_039');
  RAISE EXCEPTION 'custom same-slot rule accepted more than 30 days';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d' AND baseline_lookback_days=14)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d' AND baseline_lookback_days=7)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w' AND baseline_lookback_days=30)
 OR NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w' AND baseline_lookback_days=180) THEN
  RAISE EXCEPTION 'built-in lookback controls did not accept documented range boundaries';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_5m_6h' AND enabled=false) THEN
  RAISE EXCEPTION 'the legacy 5m alert profile must remain disabled';
 END IF;
 BEGIN
  PERFORM vie_app.scan_update_surge_rule('surge_30m_3d','{"lookback_days":6}'::jsonb,'smoke_039');
  RAISE EXCEPTION '30m profile accepted fewer than 7 days';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  PERFORM vie_app.scan_update_surge_rule('surge_1h_1_3d','{"lookback_days":15}'::jsonb,'smoke_039');
  RAISE EXCEPTION '1h profile accepted more than 14 days';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  PERFORM vie_app.scan_update_surge_rule('surge_4h_2w','{"lookback_days":31}'::jsonb,'smoke_039');
  RAISE EXCEPTION '4h profile accepted more than 30 days';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  PERFORM vie_app.scan_update_surge_rule('surge_1d_4w','{"lookback_days":29}'::jsonb,'smoke_039');
  RAISE EXCEPTION 'daily profile accepted fewer than 30 days';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  PERFORM vie_app.scan_update_surge_rule('surge_1d_4w','{"lookback_days":181}'::jsonb,'smoke_039');
  RAISE EXCEPTION 'daily profile accepted more than 180 days';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
END;
$test$;
ROLLBACK;
