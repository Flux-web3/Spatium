-- Migration 023 rollback.
-- Do not re-enable 5m alerts or restore removed 5m user targets: the product minimum is a deliberate
-- safety/noise policy, not a schema-only toggle. Remove only the new constraint and grouped cooldown
-- markers that the previous per-venue implementation cannot interpret.
ALTER TABLE vie.scan_surge_rules
  DROP CONSTRAINT IF EXISTS scan_surge_rules_min_alert_window_ck;

DELETE FROM vie_app.user_volume_alert_cooldowns WHERE venue NOT IN ('binance','bybit');

ALTER TABLE vie_app.user_volume_alert_cooldowns
  DROP CONSTRAINT IF EXISTS user_volume_alert_cooldowns_venue_format_ck;
ALTER TABLE vie_app.user_volume_alert_cooldowns
  ADD CONSTRAINT user_volume_alert_cooldowns_venue_check
  CHECK (venue IN ('binance','bybit'));

DELETE FROM vie.schema_migrations WHERE version='023_cross_exchange_alert_grouping';
