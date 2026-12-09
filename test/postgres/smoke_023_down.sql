-- Migration 023 rollback smoke: removed 5m alerts remain disabled and grouped cooldown keys are cleaned.
\set ON_ERROR_STOP on
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE window_minutes < 30 AND enabled) THEN
    RAISE EXCEPTION 'rollback re-enabled a sub-30m alert';
  END IF;
  IF EXISTS (SELECT 1 FROM vie_app.user_volume_alert_cooldowns WHERE venue='all_exchanges') THEN
    RAISE EXCEPTION 'rollback left grouped cooldown keys for the old per-venue code';
  END IF;
END
$$;
