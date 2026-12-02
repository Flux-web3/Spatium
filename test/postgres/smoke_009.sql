-- Migration 009 direct-SQL enforcement (baseline policy registry + hashed observations).
CREATE FUNCTION pg_temp.expect_reject(label TEXT, stmt TEXT, pattern TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
    RAISE EXCEPTION 'SMOKE9_NOT_REJECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'SMOKE9_NOT_REJECTED' THEN RAISE EXCEPTION 'smoke_009 [%]: accepted but must be rejected', label;
    ELSIF SQLERRM !~ pattern THEN RAISE EXCEPTION 'smoke_009 [%]: wrong reason: %', label, SQLERRM; END IF;
  END;
END;
$$;

INSERT INTO vie.baseline_policies (policy_hash, policy_id, policy_version, policy_schema, status, purpose, document, approval, registered_by)
VALUES (repeat('a', 64), 'vie-baseline', 'smoke9-p1', 'vie-baseline-policy-v2', 'provisional', 'production_candidate',
  '{"policyId":"vie-baseline","version":"smoke9-p1","status":"provisional","purpose":"production_candidate","statistic":"arithmetic_mean","lookbackCalendarDays":7,"alignment":"same_utc_slot","minimumEligibleSamples":5,"volume":{"measure":"quote_turnover","provenance":"candle"}}',
  NULL, 'smoke');

DO $$
DECLARE
  doc TEXT := '{"policyId":"vie-baseline","version":"smoke9-x","status":"provisional","purpose":"production_candidate","statistic":"arithmetic_mean","lookbackCalendarDays":7,"alignment":"same_utc_slot","minimumEligibleSamples":5,"volume":{"measure":"quote_turnover","provenance":"candle"}}';
  ins TEXT := 'INSERT INTO vie.baseline_policies (policy_hash, policy_id, policy_version, policy_schema, status, purpose, document, approval, registered_by) VALUES (repeat(''b'', 64), ''vie-baseline'', ''smoke9-x'', ''vie-baseline-policy-v2'', %L, %L, %L::jsonb, %s, ''smoke'')';
  obs TEXT := 'INSERT INTO vie.volume_baseline_observations (series_id, observation_open_time, policy_version, provisional, volume_field, status, raw_volume, baseline_mean, sample_count, required_samples, relative_volume, policy_hash, volume_provenance, candidate_count, input_hash, observation_hash, engine_version) SELECT series_id, %L::timestamptz, %L, %s, %L, ''ready'', 1500, 1000, 7, %s, 1.5, %s, %L, 7, repeat(''c'', 64), repeat(''d'', 64), ''vie-baseline-engine-v2'' FROM vie.candle_series WHERE provider = ''smoke8-fixture''';
BEGIN
  IF (SELECT count(*) FROM vie.volume_baseline_observations WHERE policy_version = 'vie-baseline-slot-v1' AND policy_hash IS NULL) <> 1 THEN
    RAISE EXCEPTION 'smoke_009: legacy v1 observation must be kept unchanged and unhashed';
  END IF;
  PERFORM pg_temp.expect_reject('median statistic', format(ins, 'provisional', 'production_candidate', replace(doc, 'arithmetic_mean', 'median'), 'NULL'), 'baseline_policies_document_check|check constraint');
  PERFORM pg_temp.expect_reject('widened lookback', format(ins, 'provisional', 'production_candidate', replace(doc, '"lookbackCalendarDays":7', '"lookbackCalendarDays":14'), 'NULL'), 'check constraint');
  PERFORM pg_temp.expect_reject('approved without approval', format(ins, 'approved', 'production_candidate', replace(doc, '"status":"provisional"', '"status":"approved"'), 'NULL'), 'check constraint');
  PERFORM pg_temp.expect_reject('approved research control', format(ins, 'approved', 'research_control', replace(replace(doc, '"status":"provisional"', '"status":"approved"'), 'production_candidate', 'research_control'), '''{"decidedBy":"o"}''::jsonb'), 'check constraint');
  PERFORM pg_temp.expect_reject('unaligned production', format(ins, 'provisional', 'production_candidate', replace(doc, 'same_utc_slot', 'all_prior_7d'), 'NULL'), 'check constraint');
  PERFORM pg_temp.expect_reject('duplicate version, other hash', replace(format(ins, 'provisional', 'production_candidate', replace(doc, 'smoke9-x', 'smoke9-p1'), 'NULL'), '''smoke9-x''', '''smoke9-p1'''), 'duplicate key|unique');
  PERFORM pg_temp.expect_reject('policy update', 'UPDATE vie.baseline_policies SET registered_by = ''x''', 'append-only');
  PERFORM pg_temp.expect_reject('policy delete', 'DELETE FROM vie.baseline_policies', 'append-only');
  -- Observations: new rows need a registered, matching policy.
  PERFORM pg_temp.expect_reject('unhashed new observation', 'INSERT INTO vie.volume_baseline_observations (series_id, observation_open_time, policy_version, provisional, volume_field, status, sample_count, required_samples) SELECT series_id, ''2026-01-11T00:00:00Z'', ''vie-baseline-slot-v1'', true, ''quoteVolume'', ''current_missing'', 0, 5 FROM vie.candle_series WHERE provider = ''smoke8-fixture''', 'registered policy hash');
  PERFORM pg_temp.expect_reject('version not of hash', format(obs, '2026-01-11T00:00:00Z', 'smoke9-other', 'true', 'quoteVolume', '5', 'repeat(''a'', 64)', 'candle'), 'does not match its policy hash');
  PERFORM pg_temp.expect_reject('provenance substituted', format(obs, '2026-01-11T00:00:00Z', 'smoke9-p1', 'true', 'quoteVolume', '5', 'repeat(''a'', 64)', 'trade_derived'), 'provenance');
  PERFORM pg_temp.expect_reject('measure substituted', format(obs, '2026-01-11T00:00:00Z', 'smoke9-p1', 'true', 'baseVolume', '5', 'repeat(''a'', 64)', 'candle'), 'volume field');
  PERFORM pg_temp.expect_reject('provisional flag wrong', format(obs, '2026-01-11T00:00:00Z', 'smoke9-p1', 'false', 'quoteVolume', '5', 'repeat(''a'', 64)', 'candle'), 'provisional');
  PERFORM pg_temp.expect_reject('required samples wrong', format(obs, '2026-01-11T00:00:00Z', 'smoke9-p1', 'true', 'quoteVolume', '4', 'repeat(''a'', 64)', 'candle'), 'required_samples');
  EXECUTE format(obs, '2026-01-11T00:00:00Z', 'smoke9-p1', 'true', 'quoteVolume', '5', 'repeat(''a'', 64)', 'candle');
  PERFORM pg_temp.expect_reject('observation rewrite', 'UPDATE vie.volume_baseline_observations SET relative_volume = 2 WHERE policy_version = ''smoke9-p1''', 'append-only');
  PERFORM pg_temp.expect_reject('observation delete', 'DELETE FROM vie.volume_baseline_observations WHERE policy_version = ''vie-baseline-slot-v1''', 'append-only');
  IF (SELECT count(*) FROM vie.volume_baseline_observations) <> 2 THEN RAISE EXCEPTION 'smoke_009: expected the legacy row and one hashed row'; END IF;
END;
$$;
