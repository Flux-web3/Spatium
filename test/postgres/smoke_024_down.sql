-- Migration 024 rollback smoke: migration 023 policy and cross-exchange key remain intact.
\set ON_ERROR_STOP on
DO $$
BEGIN
  IF (SELECT baseline_days FROM vie.scan_settings)<>14
     OR (SELECT bar_retention_days FROM vie.scan_settings)<>16 THEN
    RAISE EXCEPTION '024 rollback did not restore migration-023 scanner retention';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_5m_6h' AND enabled=false) THEN
    RAISE EXCEPTION '024 rollback must not re-enable 5m alerts';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d' AND baseline_lookback_days=3) THEN
    RAISE EXCEPTION '024 rollback did not restore the 023 30m baseline';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w' AND baseline_lookback_days=14) THEN
    RAISE EXCEPTION '024 rollback did not restore the 023 4h baseline';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w' AND baseline_lookback_days=90) THEN
    RAISE EXCEPTION '024 rollback did not restore the 023 daily baseline';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie_app.user_volume_alert_cooldowns
                  WHERE venue='all_exchanges') THEN
    RAISE EXCEPTION '024 rollback damaged the 023 cross-exchange cooldown key';
  END IF;
  BEGIN
    PERFORM vie_app.scan_create_surge_rule('surge_custom_15d_rollback','2h 15-day baseline',
      120,15,3,5,120,5000,'smoke_024_down');
    RAISE EXCEPTION '024 rollback did not restore the previous 14-day custom baseline ceiling';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$$;
