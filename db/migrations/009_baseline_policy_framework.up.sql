-- SPATIUM migration 009: VIE-001 baseline policy registry and hashed baseline
-- observations. Additive. Existing baseline observations (policy
-- vie-baseline-slot-v1) are kept unchanged as legacy rows without a policy
-- hash: they are never re-labelled with a newer policy.

-- ---------------------------------------------------------------------------
-- VIE-001: versioned, hashed baseline policies (append-only).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.baseline_policies (
  policy_hash TEXT PRIMARY KEY CHECK (policy_hash ~ '^[0-9a-f]{64}$'),
  policy_id TEXT NOT NULL,
  policy_version TEXT NOT NULL UNIQUE,
  policy_schema TEXT NOT NULL CHECK (policy_schema = 'vie-baseline-policy-v2'),
  status TEXT NOT NULL CHECK (status IN ('provisional', 'approved')),
  purpose TEXT NOT NULL CHECK (purpose IN ('production_candidate', 'research_control')),
  document JSONB NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  approval JSONB,
  registered_by TEXT NOT NULL CHECK (length(trim(registered_by)) > 0),
  registered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The owner-approved statistic and lookback are invariant across every policy.
  CHECK (document->>'statistic' = 'arithmetic_mean' AND document->>'lookbackCalendarDays' = '7'),
  CHECK (document->>'version' = policy_version AND document->>'policyId' = policy_id AND document->>'status' = status AND document->>'purpose' = purpose),
  CHECK ((status = 'approved') = (approval IS NOT NULL AND jsonb_typeof(approval) = 'object')),
  CHECK (NOT (status = 'approved' AND purpose = 'research_control')),
  CHECK (purpose = 'research_control' OR document->>'alignment' = 'same_utc_slot')
);
CREATE TRIGGER baseline_policies_append_only BEFORE UPDATE OR DELETE ON vie.baseline_policies
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- VIE-001: hashed observations. New rows must reference a registered policy;
-- the stored policy_version must be that policy's version; rows are immutable.
-- ---------------------------------------------------------------------------
ALTER TABLE vie.volume_baseline_observations
  DROP CONSTRAINT volume_baseline_observations_status_check,
  ADD CONSTRAINT volume_baseline_observations_status_check CHECK (status IN (
    'ready', 'warmup', 'insufficient_sample', 'current_missing', 'current_volume_unreported', 'current_incomplete',
    'current_stale', 'current_maintenance', 'current_unverified_mapping', 'zero_baseline', 'below_floor', 'unsupported_timeframe'
  )),
  ADD COLUMN policy_hash TEXT REFERENCES vie.baseline_policies(policy_hash),
  ADD COLUMN volume_provenance TEXT CHECK (volume_provenance IS NULL OR volume_provenance IN ('candle', 'trade_derived')),
  ADD COLUMN status_reason TEXT,
  ADD COLUMN candidate_count INTEGER CHECK (candidate_count IS NULL OR candidate_count >= 0),
  ADD COLUMN input_hash TEXT CHECK (input_hash IS NULL OR input_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN observation_hash TEXT CHECK (observation_hash IS NULL OR observation_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN engine_version TEXT,
  ADD CONSTRAINT volume_baseline_hashed_complete CHECK (
    (policy_hash IS NULL AND input_hash IS NULL AND observation_hash IS NULL AND volume_provenance IS NULL AND engine_version IS NULL)
    OR (policy_hash IS NOT NULL AND input_hash IS NOT NULL AND observation_hash IS NOT NULL AND volume_provenance IS NOT NULL AND engine_version IS NOT NULL
        AND candidate_count IS NOT NULL)
  ),
  -- The unaligned control can have more than 7 samples; the 004 bounds hold for legacy rows.
  DROP CONSTRAINT volume_baseline_observations_sample_count_check,
  DROP CONSTRAINT volume_baseline_observations_required_samples_check,
  ADD CONSTRAINT volume_baseline_sample_bounds CHECK (
    sample_count >= 0 AND required_samples >= 1
    AND (policy_hash IS NOT NULL OR (sample_count <= 7 AND required_samples <= 7))
    AND (candidate_count IS NULL OR sample_count <= candidate_count)
  );

CREATE FUNCTION vie.guard_baseline_observation() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  pol RECORD;
  expected_field TEXT;
BEGIN
  IF NEW.policy_hash IS NULL THEN
    RAISE EXCEPTION 'New baseline observations require a registered policy hash (vie.baseline_policies)' USING ERRCODE = '23514';
  END IF;
  SELECT policy_version, status, document INTO pol FROM vie.baseline_policies WHERE policy_hash = NEW.policy_hash;
  IF pol.policy_version IS DISTINCT FROM NEW.policy_version THEN
    RAISE EXCEPTION 'Baseline observation policy_version % does not match its policy hash (version %)', NEW.policy_version, pol.policy_version USING ERRCODE = '23514';
  END IF;
  IF NEW.provisional IS DISTINCT FROM (pol.status <> 'approved') THEN
    RAISE EXCEPTION 'Baseline observation provisional flag does not match the policy status' USING ERRCODE = '23514';
  END IF;
  IF NEW.volume_provenance IS DISTINCT FROM pol.document->'volume'->>'provenance' THEN
    RAISE EXCEPTION 'Baseline observation provenance does not match the policy (no silent substitution)' USING ERRCODE = '23514';
  END IF;
  expected_field := CASE pol.document->'volume'->>'measure' WHEN 'quote_turnover' THEN 'quoteVolume' ELSE 'baseVolume' END;
  IF NEW.volume_field IS DISTINCT FROM expected_field THEN
    RAISE EXCEPTION 'Baseline observation volume field does not match the policy measure' USING ERRCODE = '23514';
  END IF;
  IF NEW.required_samples IS DISTINCT FROM (pol.document->>'minimumEligibleSamples')::int THEN
    RAISE EXCEPTION 'Baseline observation required_samples does not match the policy' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER volume_baseline_observations_guard BEFORE INSERT ON vie.volume_baseline_observations
  FOR EACH ROW EXECUTE FUNCTION vie.guard_baseline_observation();
CREATE TRIGGER volume_baseline_observations_append_only BEFORE UPDATE OR DELETE ON vie.volume_baseline_observations
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

INSERT INTO vie.schema_migrations (version) VALUES ('009_baseline_policy_framework');
