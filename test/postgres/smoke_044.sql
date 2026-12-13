-- Smoke for migration 044 (forecast research). Transactional and rolled back; synthetic fixtures only.
BEGIN;
DO $$
DECLARE run UUID := gen_random_uuid(); failed BOOLEAN;
BEGIN
  -- Labels that become available after evaluation are refused (leakage guard).
  failed := false;
  BEGIN
    INSERT INTO vie.fi_forecast_research_runs (fingerprint, model_version, methodology_version, data_class, training_ended_at, holdout_started_at,
      holdout_ended_at, labels_available_through, evaluated_at, sample_count, independent_event_clusters, source_policy_versions)
    VALUES (repeat('a', 64), 'm1', 'cfie-forecast-v1', 'SYNTHETIC', now() - interval '30 days', now() - interval '20 days', now() - interval '10 days',
      now() - interval '1 day', now() - interval '2 days', 10, 3, '[]');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'labels after evaluation accepted'; END IF;

  -- Training must end before the holdout starts.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_forecast_research_runs (fingerprint, model_version, methodology_version, data_class, training_ended_at, holdout_started_at,
      holdout_ended_at, labels_available_through, evaluated_at, sample_count, independent_event_clusters, source_policy_versions)
    VALUES (repeat('b', 64), 'm1', 'cfie-forecast-v1', 'SYNTHETIC', now() - interval '15 days', now() - interval '20 days', now() - interval '10 days',
      now() - interval '5 days', now() - interval '1 day', 10, 3, '[]');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'overlapping training/holdout accepted'; END IF;

  -- Release can never be recorded.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_forecast_research_runs (fingerprint, model_version, methodology_version, data_class, training_ended_at, holdout_started_at,
      holdout_ended_at, labels_available_through, evaluated_at, sample_count, independent_event_clusters, source_policy_versions, release_status)
    VALUES (repeat('c', 64), 'm1', 'cfie-forecast-v1', 'VENUE_API', now() - interval '30 days', now() - interval '20 days', now() - interval '10 days',
      now() - interval '5 days', now() - interval '1 day', 200, 40, '[]', 'RELEASED');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'release accepted'; END IF;

  INSERT INTO vie.fi_forecast_research_runs (run_id, fingerprint, model_version, methodology_version, data_class, training_ended_at, holdout_started_at,
    holdout_ended_at, labels_available_through, evaluated_at, sample_count, independent_event_clusters, source_policy_versions)
  VALUES (run, repeat('d', 64), 'm1', 'cfie-forecast-v1', 'SYNTHETIC', now() - interval '30 days', now() - interval '20 days', now() - interval '10 days',
    now() - interval '5 days', now() - interval '1 day', 200, 40, '[]');

  -- Synthetic data can never be marked review-eligible, whatever its metrics.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_forecast_research_target_metrics (run_id, target, sample_count, positives, negatives, independent_event_clusters,
      brier_score, expected_calibration_error, brier_skill_score, calibration_bins, review_status)
    VALUES (run, 'UPSIDE', 200, 100, 100, 40, 0.1, 0.01, 0.5, '[]', 'REVIEW_ELIGIBLE_NOT_RELEASED');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'synthetic run marked eligible'; END IF;
  INSERT INTO vie.fi_forecast_research_target_metrics (run_id, target, sample_count, positives, negatives, independent_event_clusters, calibration_bins, review_status)
  VALUES (run, 'UPSIDE', 200, 100, 100, 40, '[]', 'SYNTHETIC_ONLY_NOT_ELIGIBLE');

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app')
     AND has_table_privilege('vie_product_app', 'vie.fi_forecast_research_runs', 'SELECT') THEN
    RAISE EXCEPTION 'product role can read forecast research';
  END IF;
END
$$;
ROLLBACK;
