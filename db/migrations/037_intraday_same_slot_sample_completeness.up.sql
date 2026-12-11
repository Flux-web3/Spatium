-- Migration 037: require one same-UTC-slot observation for every day in the short intraday baselines.
UPDATE vie.scan_surge_rules
   SET min_baseline_samples=baseline_lookback_days, updated_at=now(), updated_by='migration_037'
 WHERE rule_id IN ('surge_30m_3d','surge_1h_1_3d')
   AND baseline_mode='same_slot_daily'
   AND min_baseline_samples<>baseline_lookback_days;
INSERT INTO vie.schema_migrations(version) VALUES ('037_intraday_same_slot_sample_completeness');
