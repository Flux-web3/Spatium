-- Migration 018 smoke: five independently configurable multi-timeframe surge profiles.
\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE n INTEGER;
BEGIN
  SELECT count(*) INTO n FROM vie.scan_surge_rules WHERE enabled;
  IF n<>5 THEN RAISE EXCEPTION 'expected five enabled surge profiles, found %',n; END IF;

  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_5m_6h'
      AND window_minutes=5 AND baseline_mode='rolling_5m'
      AND baseline_lookback_minutes BETWEEN 120 AND 720) THEN
    RAISE EXCEPTION '5m vs 2–12h profile missing or outside bounds';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_30m_3d'
      AND window_minutes=30 AND baseline_mode='same_slot_daily' AND baseline_lookback_days=3) THEN
    RAISE EXCEPTION '30m vs 3d profile missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d'
      AND window_minutes=60 AND baseline_mode='same_slot_daily'
      AND baseline_lookback_days BETWEEN 1 AND 3
      AND min_baseline_samples BETWEEN 1 AND baseline_lookback_days) THEN
    RAISE EXCEPTION '1h vs 1–3d profile missing or outside bounds';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w'
      AND window_minutes=240 AND source_timeframe='5m' AND baseline_mode='same_slot_daily'
      AND baseline_lookback_days BETWEEN 7 AND 14
      AND min_baseline_samples BETWEEN 7 AND baseline_lookback_days) THEN
    RAISE EXCEPTION '4h vs 1–2w profile missing or outside bounds';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1d_4w'
      AND window_minutes=1440 AND baseline_mode='rolling_daily'
      AND baseline_lookback_days BETWEEN 7 AND 28) THEN
    RAISE EXCEPTION '1d vs 1–4w profile missing or outside bounds';
  END IF;

  -- The four-hour rule is a 48-closed-bar aggregation and must accept a valid configuration.
  PERFORM vie_app.scan_update_surge_rule('surge_4h_2w',
    '{"lookback_days":7,"alert_multiple":3.5,"high_multiple":5,"cooldown_minutes":480,"min_baseline_turnover":25000}'::jsonb,
    'smoke_018');
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_4h_2w'
      AND baseline_lookback_days=7 AND min_baseline_samples=7 AND alert_multiple=3.5) THEN
    RAISE EXCEPTION '4h profile configuration update failed';
  END IF;

  PERFORM vie_app.scan_update_surge_rule('surge_1h_1_3d',
    '{"lookback_days":1,"alert_multiple":3,"high_multiple":5,"cooldown_minutes":180,"min_baseline_turnover":10000}'::jsonb,
    'smoke_018');
  IF NOT EXISTS (SELECT 1 FROM vie.scan_surge_rules WHERE rule_id='surge_1h_1_3d'
      AND baseline_lookback_days=1 AND min_baseline_samples=1) THEN
    RAISE EXCEPTION '1h profile must support a one-day baseline';
  END IF;

  -- Invalid profile combinations must be rejected by database constraints.
  BEGIN
    UPDATE vie.scan_surge_rules SET baseline_lookback_days=6 WHERE rule_id='surge_4h_2w';
    RAISE EXCEPTION '4h profile accepted a lookback below seven days';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE vie.scan_surge_rules SET window_minutes=120 WHERE rule_id='surge_4h_2w';
    RAISE EXCEPTION '4h profile accepted an unsupported 120-minute window';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$$;
ROLLBACK;
