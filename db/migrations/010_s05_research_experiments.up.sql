-- SPATIUM migration 010: S05 research experiment registry. Additive.
-- Pre-registered experiment manifests and append-only results; a final
-- out-of-sample experiment result is one-shot; S05 (price-only) experiments
-- cannot use volume features; fixture results are labelled as not evidence.

-- ---------------------------------------------------------------------------
-- S05 research experiments: pre-registered manifests and append-only results.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.research_experiments (
  experiment_id TEXT PRIMARY KEY CHECK (experiment_id ~ '^[a-z0-9][a-z0-9:._-]{2,160}$'),
  manifest_hash TEXT NOT NULL UNIQUE CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  family TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('core', 'robustness', 'negative_control', 'volume_enhanced_variant')),
  strategy_id TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  config_hash TEXT NOT NULL CHECK (config_hash ~ '^[0-9a-f]{64}$'),
  protocol_hash TEXT NOT NULL CHECK (protocol_hash ~ '^[0-9a-f]{64}$'),
  phase TEXT NOT NULL CHECK (phase IN ('selection', 'validation', 'final_oos', 'diagnostic')),
  manifest JSONB NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  registered_by TEXT NOT NULL CHECK (length(trim(registered_by)) > 0),
  registered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- S05 is price-only: any experiment using volume features is a separate strategy version.
  CHECK (kind = 'volume_enhanced_variant' OR NOT (manifest->'features') @> '["rvol"]'::jsonb),
  CHECK (kind <> 'volume_enhanced_variant' OR strategy_version <> 's05-v1'),
  CHECK (manifest->>'selectionUsesOutOfSample' = 'false')
);
CREATE TRIGGER research_experiments_append_only BEFORE UPDATE OR DELETE ON vie.research_experiments
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE TABLE vie.research_experiment_results (
  experiment_id TEXT NOT NULL REFERENCES vie.research_experiments(experiment_id),
  run_seq INTEGER NOT NULL CHECK (run_seq >= 1),
  status TEXT NOT NULL CHECK (status IN ('completed', 'blocked', 'suppressed', 'failed')),
  data_class TEXT NOT NULL CHECK (data_class IN ('fixture', 'synthetic', 'local_import', 'exchange')),
  data_snapshot_hash TEXT CHECK (data_snapshot_hash IS NULL OR data_snapshot_hash ~ '^[0-9a-f]{64}$'),
  evidence_label TEXT NOT NULL CHECK (evidence_label IN ('fixture_not_evidence', 'real_data_research_not_validated')),
  result JSONB NOT NULL CHECK (jsonb_typeof(result) = 'object'),
  result_hash TEXT NOT NULL CHECK (result_hash ~ '^[0-9a-f]{64}$'),
  decision_log JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(decision_log) = 'array'),
  recorded_by TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (experiment_id, run_seq),
  CHECK ((data_class IN ('fixture', 'synthetic')) = (evidence_label = 'fixture_not_evidence')),
  CHECK (status <> 'completed' OR data_snapshot_hash IS NOT NULL)
);
CREATE TRIGGER research_experiment_results_append_only BEFORE UPDATE OR DELETE ON vie.research_experiment_results
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- A final out-of-sample experiment result can be recorded at most once per experiment.
CREATE FUNCTION vie.guard_experiment_result() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  ph TEXT;
BEGIN
  SELECT phase INTO ph FROM vie.research_experiments WHERE experiment_id = NEW.experiment_id;
  IF ph = 'final_oos' AND EXISTS (SELECT 1 FROM vie.research_experiment_results WHERE experiment_id = NEW.experiment_id AND status = 'completed')
     AND NEW.status = 'completed' THEN
    RAISE EXCEPTION 'Final out-of-sample experiment % already has a completed result (one-shot)', NEW.experiment_id USING ERRCODE = '23514';
  END IF;
  IF NEW.run_seq <> coalesce((SELECT max(run_seq) FROM vie.research_experiment_results WHERE experiment_id = NEW.experiment_id), 0) + 1 THEN
    RAISE EXCEPTION 'Experiment result run_seq must be contiguous' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER research_experiment_results_guard BEFORE INSERT ON vie.research_experiment_results
  FOR EACH ROW EXECUTE FUNCTION vie.guard_experiment_result();

INSERT INTO vie.schema_migrations (version) VALUES ('010_s05_research_experiments');
