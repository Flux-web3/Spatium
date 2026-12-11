-- Migration 037: require one same-UTC-slot observation for each day in the 30m baseline.
-- Migration 036 already sets the 1h profile to three observations across its three-day horizon.
UPDATE vie.scan_surge_rules
   SET min_baseline_samples=baseline_lookback_days, updated_at=now(), updated_by='migration_037'
 WHERE rule_id='surge_30m_3d'
   AND baseline_mode='same_slot_daily'
   AND min_baseline_samples<>baseline_lookback_days;
INSERT INTO vie.schema_migrations(version) VALUES ('037_intraday_same_slot_sample_completeness');
