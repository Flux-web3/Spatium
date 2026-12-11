-- Restore the 036-era 30m one-observation threshold; 1h was already complete in migration 036.
UPDATE vie.scan_surge_rules
   SET min_baseline_samples=1,updated_at=now(),updated_by='migration_037_rollback'
 WHERE rule_id='surge_30m_3d'
   AND baseline_mode='same_slot_daily'
   AND baseline_lookback_days=3;
DELETE FROM vie.schema_migrations WHERE version='037_intraday_same_slot_sample_completeness';
