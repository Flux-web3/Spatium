\set ON_ERROR_STOP on
-- Migration 007 smoke fixtures: outbox lifecycle, immutability, retention gate, backup single-run.

INSERT INTO vie.operational_alert_state (alert_key, component, current_state, state_since) VALUES ('worker:smoke', 'worker', 'failing', now());
INSERT INTO vie.notification_outbox (notification_type, channel, recipient_key, template_version, idempotency_key, priority, notification_payload,
  source_kind, alert_key, record_class, delivery_policy_version, rendered_text)
VALUES ('system_status', 'telegram', 'owner', 'tpl-v1', 'smoke-alert-1', 'critical', '{"k":"v"}', 'system_alert', 'worker:smoke', 'production', 'policy-v1', 'text');

DO $$
DECLARE
  n UUID := (SELECT notification_id FROM vie.notification_outbox WHERE idempotency_key = 'smoke-alert-1');
BEGIN
  -- Valid path: pending -> claimed -> sending -> delivery_unknown -> cancelled (operator: never resend blindly).
  UPDATE vie.notification_outbox SET delivery_status = 'claimed', lease_token = gen_random_uuid(), lease_owner = 'w1', lease_expires_at = now() + interval '1 minute' WHERE notification_id = n;
  UPDATE vie.notification_outbox SET delivery_status = 'sending' WHERE notification_id = n;
  UPDATE vie.notification_outbox SET delivery_status = 'delivery_unknown', lease_token = NULL, lease_expires_at = NULL, delivery_uncertain_since = now() WHERE notification_id = n;
  -- delivery_unknown -> claimed is NOT a valid transition (no blind resend).
  BEGIN
    UPDATE vie.notification_outbox SET delivery_status = 'claimed', lease_token = gen_random_uuid(), lease_owner = 'w2', lease_expires_at = now() + interval '1 minute' WHERE notification_id = n;
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%Invalid notification transition%' THEN RAISE EXCEPTION 'unexpected: %', SQLERRM; END IF;
  END;
  UPDATE vie.notification_outbox SET delivery_status = 'cancelled', resolution = 'operator: not delivered, not resent', resolved_by = 'smoke', resolved_at = now() WHERE notification_id = n;
  IF (SELECT count(*) FROM vie.notification_state_events WHERE notification_id = n) <> 5 THEN RAISE EXCEPTION 'state history incomplete'; END IF;
  -- Terminal: cancelled -> pending refused.
  BEGIN
    UPDATE vie.notification_outbox SET delivery_status = 'pending' WHERE notification_id = n;
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  -- Intent immutability.
  BEGIN
    UPDATE vie.notification_outbox SET rendered_text = 'changed' WHERE notification_id = n;
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%immutable%' THEN RAISE EXCEPTION 'unexpected: %', SQLERRM; END IF;
  END;
  -- Never deleted outside retention.
  BEGIN
    DELETE FROM vie.notification_outbox WHERE notification_id = n;
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  -- State history is append-only.
  BEGIN
    DELETE FROM vie.notification_state_events WHERE notification_id = n;
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  -- Production notifications cannot carry synthetic data.
  BEGIN
    INSERT INTO vie.notification_outbox (notification_type, channel, recipient_key, template_version, idempotency_key, priority, notification_payload,
      source_kind, record_class, data_class, delivery_policy_version)
    VALUES ('test', 'telegram', 'owner', 'tpl-v1', 'smoke-test-prod', 'medium', '{}', 'test', 'production', 'synthetic', 'p');
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  -- Only one backup job may run at a time.
  INSERT INTO vie.backup_jobs (job_key, scheduled_for, status, lease_owner, lease_expires_at) VALUES ('daily:a', now(), 'running', 'w1', now() + interval '1 hour');
  BEGIN
    INSERT INTO vie.backup_jobs (job_key, scheduled_for, status, lease_owner, lease_expires_at) VALUES ('daily:b', now(), 'running', 'w2', now() + interval '1 hour');
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  -- Retention-governed tables refuse deletion without an authorised applying run.
  INSERT INTO vie.runtime_health_samples (sampled_at, location_label, mode, sample) VALUES (now() - interval '400 days', 'smoke', 'safe', '{}');
  BEGIN
    DELETE FROM vie.runtime_health_samples;
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
    IF SQLERRM NOT LIKE '%authorised retention run%' THEN RAISE EXCEPTION 'unexpected: %', SQLERRM; END IF;
  END;
  -- Retention policies are immutable per version; apply runs need authorization.
  INSERT INTO vie.retention_policies (policy_id, policy_version, document, document_sha256, purpose, registered_by)
  VALUES ('smoke', 'v1', '{"classes":{}}', repeat('a', 64), 'test_only', 'smoke');
  BEGIN
    UPDATE vie.retention_policies SET document = '{"classes":{"x":1}}' WHERE policy_id = 'smoke';
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
  BEGIN
    INSERT INTO vie.retention_runs (policy_id, policy_version, mode, status, as_of, plan, plan_sha256, environment, created_by)
    VALUES ('smoke', 'v1', 'apply', 'applying', now(), '{"deletableTables":["runtime_health_samples"]}', repeat('b', 64), 'test', 'smoke');
    RAISE EXCEPTION 'EXPECTED_FAILURE_MISSING';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM = 'EXPECTED_FAILURE_MISSING' THEN RAISE; END IF;
  END;
END;
$$;

-- An authorised applying run may delete from a table its plan covers (and only then).
BEGIN;
INSERT INTO vie.retention_runs (run_id, policy_id, policy_version, mode, status, as_of, plan, plan_sha256, environment, created_by, authorized_by, authorization_ref)
VALUES ('00000000-0000-4000-8000-000000000007', 'smoke', 'v1', 'apply', 'applying', now(), '{"deletableTables":["runtime_health_samples"]}', repeat('b', 64), 'test', 'smoke', 'owner', 'smoke-auth');
SET LOCAL vie.retention_run_id = '00000000-0000-4000-8000-000000000007';
DELETE FROM vie.runtime_health_samples WHERE location_label = 'smoke';
DO $$ BEGIN
  BEGIN
    DELETE FROM vie.candle_fetch_log;
  EXCEPTION WHEN OTHERS THEN RETURN;
  END;
  IF EXISTS (SELECT 1 FROM vie.candle_fetch_log) THEN RAISE EXCEPTION 'uncovered table deleted'; END IF;
END $$;
COMMIT;
