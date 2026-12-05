-- SPATIUM migration 012: VIE-006 feature registry, feature observations and
-- the market-anomaly event store. Additive; nothing existing is altered.
-- Everything here is append-only evidence. A changed input or definition
-- produces a new identity; nothing is overwritten. Anomaly notification is
-- impossible in this schema (research-only state only).

-- ---------------------------------------------------------------------------
-- Feature definitions (immutable, hashed, one hash per feature version).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.feature_definitions (
  definition_hash TEXT PRIMARY KEY CHECK (definition_hash ~ '^[0-9a-f]{64}$'),
  feature_id TEXT NOT NULL CHECK (feature_id ~ '^vie\.[a-z0-9_]+$'),
  feature_version TEXT NOT NULL,
  feature_group TEXT NOT NULL,
  -- Fail closed: no approval-evidence model exists yet, so only provisional definitions can be stored. Approving
  -- parameters requires a later migration that adds an immutable, attributable approval record and references it.
  parameter_status TEXT NOT NULL CHECK (parameter_status = 'provisional'),
  document JSONB NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  registered_by TEXT NOT NULL CHECK (length(trim(registered_by)) > 0),
  registered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (feature_id, feature_version),
  CHECK (document->>'featureId' = feature_id AND document->>'version' = feature_version AND document->>'parameterStatus' = parameter_status),
  -- 1d is not a VIE feature timeframe (VIE-001 proposal: unsupported; lookback never widened).
  CHECK (NOT (document->'timeframes') @> '["1d"]'::jsonb)
);
CREATE TRIGGER feature_definitions_append_only BEFORE UPDATE OR DELETE ON vie.feature_definitions
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- Feature observations: one row per (definition, scope, timeframe, window).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.feature_observations (
  observation_hash TEXT PRIMARY KEY CHECK (observation_hash ~ '^[0-9a-f]{64}$'),
  identity_hash TEXT NOT NULL UNIQUE CHECK (identity_hash ~ '^[0-9a-f]{64}$'),
  definition_hash TEXT NOT NULL REFERENCES vie.feature_definitions(definition_hash),
  feature_id TEXT NOT NULL,
  feature_version TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  scope_key TEXT NOT NULL CHECK (length(scope_key) > 0),
  scope JSONB NOT NULL CHECK (jsonb_typeof(scope) = 'array' AND jsonb_array_length(scope) >= 1),
  timeframe TEXT NOT NULL CHECK (timeframe IN ('1m', '5m', '15m', '1h', '4h')),
  observation_open_time TIMESTAMPTZ NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL CHECK (window_end > window_start),
  availability TEXT NOT NULL CHECK (availability IN (
    'available', 'missing_input', 'insufficient_history', 'stale_input', 'incomplete_input', 'degraded_input', 'sequence_gap', 'unverified_mapping',
    'unsupported_timeframe', 'invalid_provenance', 'not_reported', 'zero_denominator', 'below_floor', 'classification_insufficient',
    'insufficient_trades', 'missing_counterpart', 'incompatible_pair', 'mixed_data_class', 'not_in_allowlist', 'insufficient_qualified_series',
    'insufficient_aligned_observations'
  )),
  reasons JSONB NOT NULL CHECK (jsonb_typeof(reasons) = 'array'),
  feature_values JSONB NOT NULL CHECK (jsonb_typeof(feature_values) = 'object'),
  inputs JSONB NOT NULL CHECK (jsonb_typeof(inputs) = 'array'),
  baseline_policy_hash TEXT CHECK (baseline_policy_hash IS NULL OR baseline_policy_hash ~ '^[0-9a-f]{64}$'),
  baseline_observation_hash TEXT CHECK (baseline_observation_hash IS NULL OR baseline_observation_hash ~ '^[0-9a-f]{64}$'),
  data_class TEXT NOT NULL CHECK (data_class IN ('fixture', 'synthetic', 'local_import', 'exchange', 'mixed')),
  evidence_class TEXT NOT NULL CHECK (evidence_class IN ('fixture_not_evidence', 'real_data_research_not_validated')),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- An unavailable observation always says why; fixture data is never real-data evidence.
  CHECK (availability = 'available' OR jsonb_array_length(reasons) > 0),
  CHECK ((data_class IN ('fixture', 'synthetic', 'mixed')) = (evidence_class = 'fixture_not_evidence')),
  CHECK (observation_open_time = window_start),
  CHECK ((baseline_policy_hash IS NULL) = (baseline_observation_hash IS NULL))
);
CREATE INDEX feature_observations_scope_time ON vie.feature_observations (scope_key, timeframe, observation_open_time);
CREATE INDEX feature_observations_feature_time ON vie.feature_observations (feature_id, observation_open_time);
CREATE TRIGGER feature_observations_append_only BEFORE UPDATE OR DELETE ON vie.feature_observations
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE FUNCTION vie.guard_feature_observation() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  d RECORD;
BEGIN
  SELECT feature_id, feature_version, document INTO d FROM vie.feature_definitions WHERE definition_hash = NEW.definition_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Feature observation % references unknown definition % (foreign key)', NEW.observation_hash, NEW.definition_hash USING ERRCODE = '23503';
  END IF;
  IF d.feature_id IS DISTINCT FROM NEW.feature_id OR d.feature_version IS DISTINCT FROM NEW.feature_version THEN
    RAISE EXCEPTION 'Feature observation % does not match its definition (%@%)', NEW.observation_hash, d.feature_id, d.feature_version USING ERRCODE = '23514';
  END IF;
  IF NOT (d.document->'timeframes') @> to_jsonb(NEW.timeframe) THEN
    -- unsupported timeframes may only be recorded as such
    IF NEW.availability <> 'unsupported_timeframe' THEN
      RAISE EXCEPTION 'Feature % does not support timeframe %', NEW.feature_id, NEW.timeframe USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER feature_observations_guard BEFORE INSERT ON vie.feature_observations
  FOR EACH ROW EXECUTE FUNCTION vie.guard_feature_observation();

-- ---------------------------------------------------------------------------
-- Anomaly policies (immutable, hashed; research-only; never notifying).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.anomaly_policies (
  policy_hash TEXT PRIMARY KEY CHECK (policy_hash ~ '^[0-9a-f]{64}$'),
  policy_id TEXT NOT NULL,
  policy_version TEXT NOT NULL UNIQUE,
  -- Fail closed, as for feature definitions: no approved anomaly policy without an approval-record model.
  status TEXT NOT NULL CHECK (status = 'provisional'),
  document JSONB NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  registered_by TEXT NOT NULL CHECK (length(trim(registered_by)) > 0),
  registered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (document->>'version' = policy_version AND document->>'status' = status),
  CHECK (document->>'use' = 'research_only' AND document->>'notificationAllowed' = 'false')
);
CREATE TRIGGER anomaly_policies_append_only BEFORE UPDATE OR DELETE ON vie.anomaly_policies
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- Anomaly events: immutable detection record + trigger-maintained projection.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.anomaly_events (
  event_id TEXT PRIMARY KEY CHECK (event_id ~ '^[0-9a-f]{64}$'),
  idempotency_key TEXT NOT NULL CHECK (idempotency_key ~ '^[0-9a-f]{64}$'),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  anomaly_class TEXT NOT NULL,
  anomaly_kind TEXT NOT NULL CHECK (anomaly_kind IN ('market', 'data_quality')),
  scope_key TEXT NOT NULL,
  scope JSONB NOT NULL CHECK (jsonb_typeof(scope) = 'array' AND jsonb_array_length(scope) >= 1),
  timeframe TEXT NOT NULL CHECK (timeframe IN ('1m', '5m', '15m', '1h', '4h')),
  start_open_time TIMESTAMPTZ NOT NULL,
  policy_hash TEXT NOT NULL REFERENCES vie.anomaly_policies(policy_hash),
  registry_hash TEXT NOT NULL CHECK (registry_hash ~ '^[0-9a-f]{64}$'),
  direction TEXT NOT NULL CHECK (direction IN ('up', 'down', 'none')),
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  confidence TEXT NOT NULL CHECK (confidence IN ('limited', 'moderate', 'strong')),
  magnitude TEXT NOT NULL,
  detection_evidence JSONB NOT NULL CHECK (jsonb_typeof(detection_evidence) = 'array' AND jsonb_array_length(detection_evidence) >= 1),
  detection_evidence_hash TEXT NOT NULL CHECK (detection_evidence_hash ~ '^[0-9a-f]{64}$'),
  evidence_class TEXT NOT NULL CHECK (evidence_class IN ('fixture_not_evidence', 'real_data_research_not_validated')),
  notification_state TEXT NOT NULL CHECK (notification_state = 'suppressed_research_only'),
  limitations JSONB NOT NULL CHECK (jsonb_typeof(limitations) = 'array' AND jsonb_array_length(limitations) >= 1),
  corrects_event_id TEXT REFERENCES vie.anomaly_events(event_id),
  current_state TEXT CHECK (current_state IS NULL OR current_state IN ('detected', 'updated', 'suppressed', 'resolved', 'retracted')),
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (idempotency_key, revision),
  CHECK ((anomaly_kind = 'data_quality') = (anomaly_class = 'ingestion_integrity_warning')),
  CHECK (anomaly_class IN ('isolated_volume_spike', 'persistent_volume_expansion', 'activity_drought', 'turnover_acceleration', 'buy_dominant_flow',
    'sell_dominant_flow', 'price_volume_divergence', 'flow_price_divergence', 'cvd_price_divergence', 'spot_perpetual_divergence', 'cross_venue_divergence',
    'cross_asset_synchronized_activity', 'unusual_rpi_composition', 'unusual_block_activity', 'ingestion_integrity_warning')),
  CHECK ((revision = 1) = (corrects_event_id IS NULL))
);
-- At most one non-retracted revision per idempotency key.
CREATE UNIQUE INDEX anomaly_events_one_active_revision ON vie.anomaly_events (idempotency_key) WHERE current_state IS DISTINCT FROM 'retracted';
CREATE INDEX anomaly_events_scope_time ON vie.anomaly_events (scope_key, timeframe, start_open_time);

-- The detection record is immutable; only the projection (current_state, last_seq) changes, and only from the history trigger.
CREATE FUNCTION vie.protect_anomaly_event() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Anomaly events are never deleted' USING ERRCODE = '55000';
  END IF;
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'Anomaly event projection changes only through appended history' USING ERRCODE = '55000';
  END IF;
  IF (to_jsonb(NEW) - 'current_state' - 'last_seq') IS DISTINCT FROM (to_jsonb(OLD) - 'current_state' - 'last_seq') THEN
    RAISE EXCEPTION 'Anomaly event detection records are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER anomaly_events_protect BEFORE UPDATE OR DELETE ON vie.anomaly_events
  FOR EACH ROW EXECUTE FUNCTION vie.protect_anomaly_event();

-- Every new event must receive its first history entry ('detected') in the same transaction.
CREATE FUNCTION vie.check_anomaly_event_started() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  s TEXT;
BEGIN
  SELECT current_state INTO s FROM vie.anomaly_events WHERE event_id = NEW.event_id;
  IF s IS NULL THEN
    RAISE EXCEPTION 'Anomaly event % has no history (a detected entry is required)', NEW.event_id USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER anomaly_events_require_history AFTER INSERT ON vie.anomaly_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vie.check_anomaly_event_started();

-- ---------------------------------------------------------------------------
-- Append-only lifecycle history; validated transitions; maintains the projection.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.anomaly_event_history (
  event_id TEXT NOT NULL REFERENCES vie.anomaly_events(event_id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  from_state TEXT CHECK (from_state IS NULL OR from_state IN ('detected', 'updated', 'suppressed', 'resolved', 'retracted')),
  to_state TEXT NOT NULL CHECK (to_state IN ('detected', 'updated', 'suppressed', 'resolved', 'retracted')),
  observation_open_time TIMESTAMPTZ NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  severity TEXT CHECK (severity IS NULL OR severity IN ('low', 'medium', 'high')),
  confidence TEXT CHECK (confidence IS NULL OR confidence IN ('limited', 'moderate', 'strong')),
  evidence JSONB NOT NULL CHECK (jsonb_typeof(evidence) = 'array'),
  entry_hash TEXT NOT NULL CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, seq),
  CHECK ((to_state = 'detected') = (seq = 1 AND from_state IS NULL))
);
CREATE TRIGGER anomaly_event_history_append_only BEFORE UPDATE OR DELETE ON vie.anomaly_event_history
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE FUNCTION vie.apply_anomaly_history() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  e RECORD;
  legal BOOLEAN;
BEGIN
  SELECT current_state, last_seq, start_open_time INTO e FROM vie.anomaly_events WHERE event_id = NEW.event_id FOR UPDATE;
  IF NEW.seq <> e.last_seq + 1 THEN
    RAISE EXCEPTION 'Anomaly history sequence % does not follow %', NEW.seq, e.last_seq USING ERRCODE = '23514';
  END IF;
  IF NEW.from_state IS DISTINCT FROM e.current_state THEN
    RAISE EXCEPTION 'Anomaly history from_state % does not match current state %', NEW.from_state, e.current_state USING ERRCODE = '23514';
  END IF;
  legal := CASE e.current_state
    WHEN 'detected' THEN NEW.to_state IN ('updated', 'suppressed', 'resolved', 'retracted')
    WHEN 'updated' THEN NEW.to_state IN ('updated', 'suppressed', 'resolved', 'retracted')
    WHEN 'suppressed' THEN NEW.to_state IN ('updated', 'resolved', 'retracted')
    -- resolved closes the episode; only a correction (retraction) may follow it.
    WHEN 'resolved' THEN NEW.to_state = 'retracted'
    ELSE false
  END;
  -- A new event (no state yet) may only start with 'detected'.
  IF e.current_state IS NULL THEN legal := NEW.to_state = 'detected'; END IF;
  IF NOT legal THEN
    RAISE EXCEPTION 'Illegal anomaly transition % -> %', coalesce(e.current_state, 'none'), NEW.to_state USING ERRCODE = '23514';
  END IF;
  IF NEW.observation_open_time < e.start_open_time THEN
    RAISE EXCEPTION 'Anomaly history entry precedes the event start' USING ERRCODE = '23514';
  END IF;
  IF NEW.seq > 1 AND NEW.to_state <> 'retracted' AND NEW.observation_open_time < (SELECT max(observation_open_time) FROM vie.anomaly_event_history WHERE event_id = NEW.event_id) THEN
    RAISE EXCEPTION 'Anomaly history entries must not go back in time' USING ERRCODE = '23514';
  END IF;
  UPDATE vie.anomaly_events SET current_state = NEW.to_state, last_seq = NEW.seq WHERE event_id = NEW.event_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER anomaly_event_history_apply BEFORE INSERT ON vie.anomaly_event_history
  FOR EACH ROW EXECUTE FUNCTION vie.apply_anomaly_history();

-- Exact supporting feature observations of each event (must exist in the feature store).
CREATE TABLE vie.anomaly_event_evidence (
  event_id TEXT NOT NULL REFERENCES vie.anomaly_events(event_id),
  observation_hash TEXT NOT NULL REFERENCES vie.feature_observations(observation_hash),
  role TEXT NOT NULL CHECK (role IN ('detection', 'history')),
  PRIMARY KEY (event_id, observation_hash, role)
);
CREATE TRIGGER anomaly_event_evidence_append_only BEFORE UPDATE OR DELETE ON vie.anomaly_event_evidence
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- Projection vs history reconciliation (NULL = consistent).
CREATE FUNCTION vie.anomaly_projection_mismatch(p_event TEXT) RETURNS TEXT
LANGUAGE sql STABLE
AS $$
  SELECT CASE
    WHEN e.last_seq <> coalesce(h.max_seq, 0) THEN 'last_seq ' || e.last_seq || ' <> history ' || coalesce(h.max_seq, 0)
    WHEN e.current_state IS DISTINCT FROM h.last_state THEN 'state ' || coalesce(e.current_state, 'null') || ' <> history ' || coalesce(h.last_state, 'null')
    ELSE NULL END
  FROM vie.anomaly_events e
  LEFT JOIN LATERAL (SELECT max(seq) AS max_seq, (array_agg(to_state ORDER BY seq DESC))[1] AS last_state FROM vie.anomaly_event_history WHERE event_id = e.event_id) h ON true
  WHERE e.event_id = p_event
$$;

INSERT INTO vie.schema_migrations (version) VALUES ('012_vie_feature_store');
