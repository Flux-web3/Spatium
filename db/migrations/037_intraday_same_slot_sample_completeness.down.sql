-- Restore the 036-era 1h one-sample threshold if this correction is rolled back.
UPDATE vie.scan_surge_rules SET min_baseline_samples=1,updated_at=now(),updated_by='migration_037_rollback'
 WHERE rule_id='surge_1h_1_3d';
DELETE FROM vie.schema_migrations WHERE version='037_intraday_same_slot_sample_completeness';
