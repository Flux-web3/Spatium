-- Migration 018: five concurrent, configurable volume-surge profiles.
-- All comparisons use completed 5m/daily candles and keep each venue/product series isolated.
-- 1h uses 1-3 historical daily slots; 4h uses 7-14 historical daily slots.

DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN
    SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
     WHERE conrelid='vie.scan_surge_rules'::regclass AND contype='c'
  LOOP
    IF c.definition LIKE '%window_minutes IN%' THEN
      EXECUTE format('ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT %I', c.conname);
    ELSIF c.definition LIKE '%rolling_5m%' AND c.definition LIKE '%same_slot_daily%' THEN
      EXECUTE format('ALTER TABLE vie.scan_surge_rules DROP CONSTRAINT %I', c.conname);
    END IF;
  END LOOP;
END
$$;

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_window_minutes_ck
  CHECK (window_minutes IN (5,30,60,240,1440));

-- A 14-day 4h baseline needs 14 complete days plus the active window.
-- Retain 15 days of 5m bars so the oldest same-slot comparison is not pruned prematurely.
DO $migration$
DECLARE c RECORD;
BEGIN
  FOR c IN
    SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
     WHERE conrelid='vie.scan_settings'::regclass AND contype='c'
  LOOP
    IF c.definition LIKE '%bar_retention_days BETWEEN%' THEN
      EXECUTE format('ALTER TABLE vie.scan_settings DROP CONSTRAINT %I', c.conname);
    END IF;
  END LOOP;
END
$migration$;
ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_bar_retention_days_ck CHECK (bar_retention_days BETWEEN 4 AND 16);
UPDATE vie.scan_settings SET bar_retention_days=15,updated_at=now(),updated_by='migration_018';

-- Bring the legacy hourly row into the new valid 1–3 day range before adding the stricter check.
UPDATE vie.scan_surge_rules
   SET baseline_lookback_days=3,min_baseline_samples=3,label='1h vs same UTC hour over 1–3d',
       updated_at=now(),updated_by='migration_018'
 WHERE rule_id='surge_1h_7d';

ALTER TABLE vie.scan_surge_rules
  ADD CONSTRAINT scan_surge_rules_profile_valid CHECK (
    (baseline_mode='rolling_5m' AND source_timeframe='5m' AND window_minutes=5
      AND baseline_lookback_minutes BETWEEN 120 AND 720 AND baseline_lookback_minutes % 5 = 0
      AND baseline_lookback_days IS NULL
      AND min_baseline_samples BETWEEN 12 AND baseline_lookback_minutes/5)
    OR
    (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes=30
      AND baseline_lookback_minutes IS NULL AND baseline_lookback_days=3
      AND min_baseline_samples=3)
    OR
    (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes=60
      AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 1 AND 3
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days)
    OR
    (baseline_mode='same_slot_daily' AND source_timeframe='5m' AND window_minutes=240
      AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 7 AND 14
      AND min_baseline_samples BETWEEN 7 AND baseline_lookback_days)
    OR
    (baseline_mode='rolling_daily' AND source_timeframe='1d' AND window_minutes=1440
      AND baseline_lookback_minutes IS NULL AND baseline_lookback_days BETWEEN 7 AND 28
      AND min_baseline_samples BETWEEN 7 AND baseline_lookback_days)
  );

-- Replace the old 1h/7d profile without losing its per-market evaluation cursor.
INSERT INTO vie.scan_surge_rules
  (rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
   baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
   min_baseline_turnover,max_data_age_minutes,updated_at,updated_by)
SELECT 'surge_1h_1_3d','1h vs same UTC hour over 1–3d',enabled,source_timeframe,window_minutes,
       baseline_mode,baseline_lookback_minutes,3,3,alert_multiple,high_multiple,cooldown_minutes,
       min_baseline_turnover,max_data_age_minutes,now(),'migration_018'
  FROM vie.scan_surge_rules WHERE rule_id='surge_1h_7d'
ON CONFLICT (rule_id) DO NOTHING;

INSERT INTO vie.scan_surge_rule_state
  (market_id,rule_id,last_window_end,last_eval_status,updated_at)
SELECT market_id,'surge_1h_1_3d',last_window_end,last_eval_status,updated_at
  FROM vie.scan_surge_rule_state WHERE rule_id='surge_1h_7d'
ON CONFLICT (market_id,rule_id) DO UPDATE
  SET last_window_end=greatest(vie.scan_surge_rule_state.last_window_end,EXCLUDED.last_window_end),
      last_eval_status=EXCLUDED.last_eval_status,updated_at=greatest(vie.scan_surge_rule_state.updated_at,EXCLUDED.updated_at);

DELETE FROM vie.scan_surge_rule_state WHERE rule_id='surge_1h_7d';
DELETE FROM vie.scan_surge_rules WHERE rule_id='surge_1h_7d';

UPDATE vie.scan_surge_rules
   SET label='5m vs rolling 2–12h',updated_at=now(),updated_by='migration_018'
 WHERE rule_id='surge_5m_6h';
UPDATE vie.scan_surge_rules
   SET label='30m vs same UTC slot over 3d',updated_at=now(),updated_by='migration_018'
 WHERE rule_id='surge_30m_3d';
UPDATE vie.scan_surge_rules
   SET label='1d vs previous 1–4w',updated_at=now(),updated_by='migration_018'
 WHERE rule_id='surge_1d_4w';

INSERT INTO vie.scan_surge_rules
  (rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
   baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
   min_baseline_turnover,max_data_age_minutes,updated_by)
VALUES
  ('surge_4h_2w','4h vs same UTC 4h slot over 1–2w',true,'5m',240,'same_slot_daily',
   NULL,14,14,3,5,480,25000,15,'migration_018')
ON CONFLICT (rule_id) DO NOTHING;

-- Recreate the admin view so the new 4h profile is immediately visible.
CREATE OR REPLACE VIEW vie_app.v_scan_surge_rules AS
SELECT rule_id,label,enabled,source_timeframe,window_minutes,baseline_mode,baseline_lookback_minutes,
       baseline_lookback_days,min_baseline_samples,alert_multiple,high_multiple,cooldown_minutes,
       min_baseline_turnover,max_data_age_minutes,updated_at,updated_by
  FROM vie.scan_surge_rules
 ORDER BY window_minutes,rule_id;
REVOKE ALL ON vie_app.v_scan_surge_rules FROM PUBLIC;
GRANT SELECT ON vie_app.v_scan_surge_rules TO vie_product_app;

INSERT INTO vie.schema_migrations(version) VALUES ('018_multi_timeframe_volume_profiles');
