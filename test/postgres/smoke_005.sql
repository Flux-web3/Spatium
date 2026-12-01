\set ON_ERROR_STOP on
-- Migration 005 constraint smoke fixtures (run after 001–004 data exists).
-- Pattern: each block must fail; reaching 'EXPECTED_FAILURE_MISSING' re-raises.

-- Policies: a test-only fixture is accepted; forbidden configurations are refused.
INSERT INTO vie.benchmark_policies (policy_id, version, purpose, status, document, policy_hash, registered_by)
VALUES ('smoke-test', 't1', 'test_only', 'test_fixture',
  '{"policyId":"smoke-test","version":"t1","purpose":"test_only","status":"test_fixture","leverage":{"linearPerpetual":"10","highProbability25x":"disabled"}}',
  repeat('1', 64), 'smoke');

DO $$
BEGIN
  BEGIN
    INSERT INTO vie.benchmark_policies (policy_id, version, purpose, status, document, policy_hash, registered_by, approved_by, approved_at)
    VALUES ('smoke-test', 't2', 'test_only', 'approved',
      '{"policyId":"smoke-test","version":"t2","purpose":"test_only","status":"approved","leverage":{"linearPerpetual":"10","highProbability25x":"disabled"}}',
      repeat('2', 64), 'smoke', 'someone', now());
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  BEGIN
    INSERT INTO vie.benchmark_policies (policy_id, version, purpose, status, document, policy_hash, registered_by)
    VALUES ('smoke-official', 'x1', 'official', 'draft',
      '{"policyId":"smoke-official","version":"x1","purpose":"official","status":"draft","leverage":{"linearPerpetual":"25","highProbability25x":"disabled"}}',
      repeat('3', 64), 'smoke');
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  BEGIN
    INSERT INTO vie.benchmark_policies (policy_id, version, purpose, status, document, policy_hash, registered_by)
    VALUES ('smoke-official', 'x2', 'official', 'approved',
      '{"policyId":"smoke-official","version":"x2","purpose":"official","status":"approved","leverage":{"linearPerpetual":"10","highProbability25x":"disabled"}}',
      repeat('4', 64), 'smoke');
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  BEGIN
    UPDATE vie.benchmark_policies SET status = 'retired' WHERE policy_id = 'smoke-test';
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
END;
$$;

-- A test-only policy can never produce an official run.
DO $$
BEGIN
  BEGIN
    INSERT INTO vie.portfolio_runs (run_key, scope, policy_id, policy_version, policy_hash, mode, status, cutoff_at, cutoff_inclusive,
      engine_version, admission_ordering, input_hash, result_hash, data_classes)
    VALUES ('smoke-official-run', 'forward_shadow', 'smoke-test', 't1', repeat('1', 64), 'official', 'not_configured', now(), true,
      'e', 'o', repeat('a', 64), repeat('b', 64), '[]');
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
END;
$$;

-- Viewer grants: revocable once, never deleted or edited.
INSERT INTO vie.viewer_access_grants (label, token_sha256, scope, created_by, expires_at)
VALUES ('smoke viewer', repeat('c', 64), 'performance_read', 'smoke', now() + interval '1 day');
DO $$
BEGIN
  IF NOT vie_pub.viewer_token_valid(repeat('c', 64)) THEN RAISE EXCEPTION 'valid token rejected'; END IF;
  UPDATE vie.viewer_access_grants SET revoked_at = now(), revoked_reason = 'smoke' WHERE token_sha256 = repeat('c', 64);
  IF vie_pub.viewer_token_valid(repeat('c', 64)) THEN RAISE EXCEPTION 'revoked token accepted'; END IF;
  BEGIN
    UPDATE vie.viewer_access_grants SET revoked_at = NULL, revoked_reason = NULL WHERE token_sha256 = repeat('c', 64);
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  BEGIN
    DELETE FROM vie.viewer_access_grants WHERE token_sha256 = repeat('c', 64);
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
END;
$$;

-- Publication: exact allowlist and production data-class guard.
INSERT INTO vie.publication_runs (publication_key, mode, as_of, publication_version, source_snapshot_ids, signal_count, snapshot_count, content_hash, created_by)
VALUES ('smoke-pub', 'production', now(), 'vie-publication-v1', '[]', 0, 0, repeat('d', 64), 'smoke');
DO $$
DECLARE
  pub UUID := (SELECT publication_id FROM vie.publication_runs WHERE publication_key = 'smoke-pub');
BEGIN
  IF vie.jsonb_has_exact_keys('{"a":1,"b":2}', ARRAY['a', 'b']) IS NOT TRUE THEN RAISE EXCEPTION 'exact keys rejected'; END IF;
  IF vie.jsonb_has_exact_keys('{"a":1,"b":2,"userId":3}', ARRAY['a', 'b']) THEN RAISE EXCEPTION 'extra key accepted'; END IF;
  IF vie.jsonb_has_exact_keys('{"a":1}', ARRAY['a', 'b']) THEN RAISE EXCEPTION 'missing key accepted'; END IF;
  BEGIN
    -- Synthetic data in a production publication.
    INSERT INTO vie_pub.published_signals (publication_id, public_id, mode, data_class, issued_at, strategy_id, venue, product_type, symbol, timeframe, outcome, record)
    VALUES (pub, 'sg_' || repeat('0', 24), 'production', 'synthetic', now(), 'VIE-S05', 'binance', 'spot', 'BTCUSDT', '1d', 'open',
      '{"publicId":"sg_000000000000000000000000","recordClass":"forward_shadow","dataClass":"synthetic","label":"SHADOW / SIMULATED"}');
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
END;
$$;
