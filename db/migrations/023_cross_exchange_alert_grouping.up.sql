-- Migration 023: remove 5-minute user-facing surge alerts and enable venue-independent grouping cooldowns.
-- Five-minute source candles remain available for building 30m/1h/4h profiles.
-- The global scanner continues to record venue-specific events; only alert emission starts at 30m.

UPDATE vie.scan_surge_rules
   SET enabled=false, updated_at=now(), updated_by='migration_023'
 WHERE window_minutes < 30 AND enabled=true;

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_min_alert_window_ck
  CHECK (window_minutes >= 30 OR enabled=false);

-- Existing saved user rules may contain the legacy 5m target. Remove it while preserving all other
-- user thresholds, custom scanner slots, quiet hours and notification preferences.
UPDATE vie_app.notification_preferences np
   SET alerts=jsonb_set(
     np.alerts,
     '{volumeTargets}',
     COALESCE((
       SELECT jsonb_agg(target ORDER BY ordinal)
         FROM jsonb_array_elements(np.alerts->'volumeTargets') WITH ORDINALITY AS t(target,ordinal)
        WHERE CASE WHEN target->>'windowMinutes' ~ '^[0-9]+
     ), '[]'::jsonb),
     true
   ),
   updated_at=now()
 WHERE jsonb_typeof(np.alerts->'volumeTargets')='array'
   AND EXISTS (
     SELECT 1 FROM jsonb_array_elements(np.alerts->'volumeTargets') target
      WHERE CASE WHEN target->>'windowMinutes' ~ '^[0-9]+
   );

-- A grouped alert has one per-user cooldown shared across every exchange, including future venues.
-- Use a generic venue-key format rather than a hard-coded exchange allow-list.
ALTER TABLE vie_app.user_volume_alert_cooldowns
  DROP CONSTRAINT IF EXISTS user_volume_alert_cooldowns_venue_check;
ALTER TABLE vie_app.user_volume_alert_cooldowns
  ADD CONSTRAINT user_volume_alert_cooldowns_venue_format_ck
  CHECK (venue ~ '^[a-z][a-z0-9_-]{1,31}$');

COMMENT ON CONSTRAINT scan_surge_rules_min_alert_window_ck ON vie.scan_surge_rules IS
  'User-facing surge alerts start at 30 minutes; shorter scanner intervals may remain only as disabled historical rows.';
COMMENT ON CONSTRAINT user_volume_alert_cooldowns_venue_format_ck ON vie_app.user_volume_alert_cooldowns IS
  'Accepts exchange venue identifiers and the reserved all_exchanges key for cross-venue notification cooldowns.';

INSERT INTO vie.schema_migrations(version) VALUES ('023_cross_exchange_alert_grouping');
 THEN (target->>'windowMinutes')::integer ELSE 0 END >= 30
     ), '[]'::jsonb),
     true
   ),
   updated_at=now()
 WHERE jsonb_typeof(np.alerts->'volumeTargets')='array'
   AND EXISTS (
     SELECT 1 FROM jsonb_array_elements(np.alerts->'volumeTargets') target
      WHERE COALESCE((target->>'windowMinutes')::integer,0) < 30
   );

-- A grouped alert has one per-user cooldown shared across every exchange, including future venues.
-- Use a generic venue-key format rather than a hard-coded exchange allow-list.
ALTER TABLE vie_app.user_volume_alert_cooldowns
  DROP CONSTRAINT IF EXISTS user_volume_alert_cooldowns_venue_check;
ALTER TABLE vie_app.user_volume_alert_cooldowns
  ADD CONSTRAINT user_volume_alert_cooldowns_venue_format_ck
  CHECK (venue ~ '^[a-z][a-z0-9_-]{1,31}$');

COMMENT ON CONSTRAINT scan_surge_rules_min_alert_window_ck ON vie.scan_surge_rules IS
  'User-facing surge alerts start at 30 minutes; shorter scanner intervals may remain only as disabled historical rows.';
COMMENT ON CONSTRAINT user_volume_alert_cooldowns_venue_format_ck ON vie_app.user_volume_alert_cooldowns IS
  'Accepts exchange venue identifiers and the reserved all_exchanges key for cross-venue notification cooldowns.';

INSERT INTO vie.schema_migrations(version) VALUES ('023_cross_exchange_alert_grouping');
 THEN (target->>'windowMinutes')::integer ELSE 0 END < 30
   );

-- A grouped alert has one per-user cooldown shared across every exchange, including future venues.
-- Use a generic venue-key format rather than a hard-coded exchange allow-list.
ALTER TABLE vie_app.user_volume_alert_cooldowns
  DROP CONSTRAINT IF EXISTS user_volume_alert_cooldowns_venue_check;
ALTER TABLE vie_app.user_volume_alert_cooldowns
  ADD CONSTRAINT user_volume_alert_cooldowns_venue_format_ck
  CHECK (venue ~ '^[a-z][a-z0-9_-]{1,31}$');

COMMENT ON CONSTRAINT scan_surge_rules_min_alert_window_ck ON vie.scan_surge_rules IS
  'User-facing surge alerts start at 30 minutes; shorter scanner intervals may remain only as disabled historical rows.';
COMMENT ON CONSTRAINT user_volume_alert_cooldowns_venue_format_ck ON vie_app.user_volume_alert_cooldowns IS
  'Accepts exchange venue identifiers and the reserved all_exchanges key for cross-venue notification cooldowns.';

INSERT INTO vie.schema_migrations(version) VALUES ('023_cross_exchange_alert_grouping');
 THEN (target->>'windowMinutes')::integer ELSE 0 END >= 30
     ), '[]'::jsonb),
     true
   ),
   updated_at=now()
 WHERE jsonb_typeof(np.alerts->'volumeTargets')='array'
   AND EXISTS (
     SELECT 1 FROM jsonb_array_elements(np.alerts->'volumeTargets') target
      WHERE COALESCE((target->>'windowMinutes')::integer,0) < 30
   );

-- A grouped alert has one per-user cooldown shared across every exchange, including future venues.
-- Use a generic venue-key format rather than a hard-coded exchange allow-list.
ALTER TABLE vie_app.user_volume_alert_cooldowns
  DROP CONSTRAINT IF EXISTS user_volume_alert_cooldowns_venue_check;
ALTER TABLE vie_app.user_volume_alert_cooldowns
  ADD CONSTRAINT user_volume_alert_cooldowns_venue_format_ck
  CHECK (venue ~ '^[a-z][a-z0-9_-]{1,31}$');

COMMENT ON CONSTRAINT scan_surge_rules_min_alert_window_ck ON vie.scan_surge_rules IS
  'User-facing surge alerts start at 30 minutes; shorter scanner intervals may remain only as disabled historical rows.';
COMMENT ON CONSTRAINT user_volume_alert_cooldowns_venue_format_ck ON vie_app.user_volume_alert_cooldowns IS
  'Accepts exchange venue identifiers and the reserved all_exchanges key for cross-venue notification cooldowns.';

INSERT INTO vie.schema_migrations(version) VALUES ('023_cross_exchange_alert_grouping');
