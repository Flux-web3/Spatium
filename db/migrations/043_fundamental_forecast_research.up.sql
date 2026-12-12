-- Migration 043: CFIE out-of-sample forecast research evidence.
-- Provenance: adapted from Synodos PR #10 migration 0026. Added: label availability (labels must be
-- observable before evaluation) and an explicit walk-forward split record.
--
-- Research only. No forecast or probability is released to users: release_status is fixed to
-- NOT_RELEASED by CHECK, the product role has no grant, and research eligibility never implies deployment.
-- Releasing anything later needs a new migration, owner approval and the release gates in
-- docs/fundamentals/RELEASE-GATES.md.
CREATE TABLE vie.fi_forecast_research_runs (
  run_id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fingerprint                 TEXT NOT NULL UNIQUE CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  model_version               TEXT NOT NULL CHECK (length(btrim(model_version)) BETWEEN 1 AND 120),
  methodology_version         TEXT NOT NULL CHECK (length(btrim(methodology_version)) BETWEEN 1 AND 120),
  data_class                  TEXT NOT NULL CHECK (data_class IN ('SYNTHETIC', 'VENUE_API', 'MIXED')),
  training_ended_at           TIMESTAMPTZ NOT NULL,
  holdout_started_at          TIMESTAMPTZ NOT NULL,
  holdout_ended_at            TIMESTAMPTZ NOT NULL,
  labels_available_through    TIMESTAMPTZ NOT NULL,
  evaluated_at                TIMESTAMPTZ NOT NULL,
  sample_count                INTEGER NOT NULL CHECK (sample_count > 0),
  independent_event_clusters  INTEGER NOT NULL CHECK (independent_event_clusters >= 0),
  source_policy_versions      JSONB NOT NULL CHECK (jsonb_typeof(source_policy_versions) = 'array'),
  release_status              TEXT NOT NULL DEFAULT 'NOT_RELEASED' CHECK (release_status = 'NOT_RELEASED'),
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (training_ended_at < holdout_started_at),
  CHECK (holdout_ended_at > holdout_started_at),
  CHECK (labels_available_through >= holdout_ended_at),
  CHECK (labels_available_through <= evaluated_at),
  CHECK (evaluated_at <= created_at)
);
CREATE INDEX fi_forecast_research_runs_model_idx ON vie.fi_forecast_research_runs (model_version, evaluated_at DESC);

CREATE TABLE vie.fi_forecast_research_target_metrics (
  run_id                      UUID NOT NULL REFERENCES vie.fi_forecast_research_runs (run_id),
  target                      TEXT NOT NULL CHECK (target IN ('UPSIDE', 'DOWNSIDE', 'VOLATILITY_EXPANSION')),
  sample_count                INTEGER NOT NULL CHECK (sample_count >= 0),
  positives                   INTEGER NOT NULL CHECK (positives >= 0),
  negatives                   INTEGER NOT NULL CHECK (negatives >= 0),
  independent_event_clusters  INTEGER NOT NULL CHECK (independent_event_clusters >= 0),
  brier_score                 NUMERIC(16,12),
  log_loss                    NUMERIC(16,12),
  expected_calibration_error  NUMERIC(16,12),
  brier_skill_score           NUMERIC(16,12),
  roc_auc                     NUMERIC(16,12),
  calibration_bins            JSONB NOT NULL CHECK (jsonb_typeof(calibration_bins) = 'array'),
  review_status               TEXT NOT NULL CHECK (review_status IN (
    'INSUFFICIENT_OUT_OF_SAMPLE_DATA', 'SYNTHETIC_ONLY_NOT_ELIGIBLE', 'MIXED_DATA_CLASS_NOT_ELIGIBLE',
    'CALIBRATION_NOT_ACCEPTABLE', 'NO_SKILL_OVER_BASELINE', 'REVIEW_ELIGIBLE_NOT_RELEASED')),
  recorded_at                 TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id, target),
  CHECK (positives + negatives = sample_count),
  CHECK (brier_score IS NULL OR brier_score BETWEEN 0 AND 1),
  CHECK (expected_calibration_error IS NULL OR expected_calibration_error BETWEEN 0 AND 1),
  CHECK (roc_auc IS NULL OR roc_auc BETWEEN 0 AND 1)
);

-- Eligibility for human review is only possible for single-class venue data that clears every gate.
CREATE FUNCTION vie.fi_forecast_metric_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE dc TEXT;
BEGIN
  SELECT data_class INTO dc FROM vie.fi_forecast_research_runs WHERE run_id = NEW.run_id;
  IF NEW.review_status = 'REVIEW_ELIGIBLE_NOT_RELEASED' AND (
       dc <> 'VENUE_API' OR NEW.sample_count < 100 OR NEW.positives < 20 OR NEW.negatives < 20
       OR NEW.independent_event_clusters < 30 OR NEW.expected_calibration_error IS NULL OR NEW.expected_calibration_error > 0.05
       OR NEW.brier_skill_score IS NULL OR NEW.brier_skill_score <= 0) THEN
    RAISE EXCEPTION 'review eligibility contradicts the recorded gates' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_forecast_metric_guard BEFORE INSERT ON vie.fi_forecast_research_target_metrics
  FOR EACH ROW EXECUTE FUNCTION vie.fi_forecast_metric_guard();

CREATE TRIGGER fi_forecast_research_runs_append_only BEFORE UPDATE OR DELETE ON vie.fi_forecast_research_runs
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
CREATE TRIGGER fi_forecast_research_target_metrics_append_only BEFORE UPDATE OR DELETE ON vie.fi_forecast_research_target_metrics
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

REVOKE ALL ON vie.fi_forecast_research_runs, vie.fi_forecast_research_target_metrics FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT SELECT, INSERT ON vie.fi_forecast_research_runs, vie.fi_forecast_research_target_metrics TO vie_engine;
  END IF;
  -- Deliberately no grant to vie_product_app or vie_publication_reader.
END
$$;

INSERT INTO vie.schema_migrations(version) VALUES ('043_fundamental_forecast_research');
