-- Reverse migration 007. WARNING: lossy — drops notification state history,
-- alert history, retention policies/holds/runs/actions, backup jobs,
-- manifests and restore-test records, and the new outbox/attempt columns.
-- New outbox states are mapped back onto the 001 states. Disposable
-- databases only, or with an approved backup and rollback plan.

-- Restore the migration 006 rights decision function.
CREATE OR REPLACE FUNCTION vie.entitlement_refusal(
  p_entitlement_id UUID, p_venue TEXT, p_product TEXT, p_dataset TEXT, p_channel TEXT, p_purpose TEXT, p_at TIMESTAMPTZ
) RETURNS TEXT
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  ent RECORD;
  purpose_permission TEXT;
  territory TEXT := vie.current_territory();
BEGIN
  IF p_entitlement_id IS NULL THEN RETURN 'no_entitlement'; END IF;
  SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = p_entitlement_id;
  IF NOT FOUND THEN RETURN 'unknown_entitlement'; END IF;
  IF ent.rights_status <> 'approved' THEN RETURN 'entitlement_' || ent.rights_status; END IF;
  IF ent.effective_at IS NOT NULL AND ent.effective_at > p_at THEN RETURN 'entitlement_not_yet_effective'; END IF;
  IF ent.expires_at IS NOT NULL AND ent.expires_at <= p_at THEN RETURN 'entitlement_expired'; END IF;
  IF ent.review_due_at IS NULL OR ent.review_due_at <= p_at THEN RETURN 'entitlement_review_overdue'; END IF;
  IF ent.venue <> p_venue THEN RETURN 'venue_mismatch'; END IF;
  IF ent.product_type <> p_product THEN RETURN 'product_mismatch'; END IF;
  IF ent.dataset <> p_dataset THEN RETURN 'dataset_mismatch'; END IF;
  IF ent.access_channel <> p_channel THEN RETURN 'access_channel_mismatch'; END IF;
  IF ent.purpose <> p_purpose THEN RETURN 'purpose_mismatch'; END IF;
  IF territory IS NULL THEN RETURN 'no_operating_territory_recorded'; END IF;
  IF ent.territory_code <> territory THEN RETURN 'territory_mismatch'; END IF;
  IF ent.storage_permission <> 'permitted' THEN RETURN 'storage_not_permitted'; END IF;
  purpose_permission := CASE ent.purpose
    WHEN 'private_historical_research' THEN ent.historical_backtesting_permission
    WHEN 'private_forward_research' THEN ent.forward_research_permission
    WHEN 'internal_derivation' THEN ent.derived_data_permission
    WHEN 'internal_display' THEN ent.internal_display_permission
    WHEN 'third_party_display' THEN ent.third_party_display_permission
    WHEN 'commercial_use' THEN ent.commercial_use_permission END;
  IF purpose_permission IS DISTINCT FROM 'permitted' THEN RETURN 'purpose_permission_' || coalesce(purpose_permission, 'unknown'); END IF;
  IF ent.provider = 'binance-vision' AND (p_channel <> 'archive_download' OR p_purpose <> 'private_historical_research') THEN RETURN 'binance_vision_archive_scope'; END IF;
  IF ent.reviewer IS NULL OR ent.terms_retrieved_at IS NULL OR ent.terms_document IS NULL THEN RETURN 'approval_evidence_incomplete'; END IF;
  RETURN NULL;
END;
$$;

DROP TABLE vie.restore_tests;
DROP TABLE vie.backup_manifests;
DROP TABLE vie.backup_jobs;

DROP TRIGGER notification_state_events_append_only ON vie.notification_state_events;
DROP TRIGGER notification_attempts_append_only ON vie.notification_attempts;
CREATE TRIGGER notification_attempts_append_only BEFORE UPDATE OR DELETE ON vie.notification_attempts FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
DROP TRIGGER endpoint_qualifications_append_only ON vie.endpoint_qualifications;
CREATE TRIGGER endpoint_qualifications_append_only BEFORE UPDATE OR DELETE ON vie.endpoint_qualifications FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
DROP TRIGGER candle_fetch_log_append_only ON vie.candle_fetch_log;
CREATE TRIGGER candle_fetch_log_append_only BEFORE UPDATE OR DELETE ON vie.candle_fetch_log FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
DROP TRIGGER runtime_health_samples_append_only ON vie.runtime_health_samples;
CREATE TRIGGER runtime_health_samples_append_only BEFORE UPDATE OR DELETE ON vie.runtime_health_samples FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
DROP FUNCTION vie.reject_mutation_unless_retention();

DROP TABLE vie.retention_actions;
DROP TABLE vie.retention_runs;
DROP TABLE vie.retention_holds;
DROP TABLE vie.retention_policies;
DROP FUNCTION vie.guard_retention_policy();

DROP TABLE vie.operational_alert_events;
DROP TABLE vie.operational_alert_state;

ALTER TABLE vie.notification_attempts
  DROP CONSTRAINT notification_attempts_sequence,
  DROP CONSTRAINT notification_attempts_uncertain,
  DROP CONSTRAINT notification_attempts_outcome_values,
  DROP COLUMN adapter, DROP COLUMN delivery_uncertain, DROP COLUMN retry_after_ms, DROP COLUMN safe_error_class, DROP COLUMN http_status,
  DROP COLUMN completed_at, DROP COLUMN started_at, DROP COLUMN lease_expires_at, DROP COLUMN lease_token, DROP COLUMN worker_id,
  DROP COLUMN attempt_sequence;
-- Attempt outcomes that 001 cannot represent are mapped to its nearest value via a rebuilt check.
ALTER TABLE vie.notification_attempts DISABLE TRIGGER notification_attempts_append_only;
UPDATE vie.notification_attempts SET outcome = 'transient_failure' WHERE outcome IN ('retryable_failure', 'delivery_unknown', 'refused_before_send');
ALTER TABLE vie.notification_attempts ENABLE TRIGGER notification_attempts_append_only;
ALTER TABLE vie.notification_attempts ADD CHECK (outcome IN ('sent', 'delivered', 'transient_failure', 'permanent_failure'));

DROP TRIGGER notification_outbox_enqueued ON vie.notification_outbox;
DROP FUNCTION vie.record_notification_enqueued();
DROP TRIGGER notification_outbox_guard ON vie.notification_outbox;
DROP FUNCTION vie.guard_notification_outbox();
DROP TABLE vie.notification_state_events;
DROP TABLE vie.notification_transitions;
DROP INDEX vie.notification_outbox_status;
DROP INDEX vie.notification_outbox_leases;
DROP INDEX vie.notification_outbox_runnable;

ALTER TABLE vie.notification_outbox
  DROP CONSTRAINT notification_outbox_production_data, DROP CONSTRAINT notification_outbox_provenance, DROP CONSTRAINT notification_outbox_hashes,
  DROP CONSTRAINT notification_outbox_unknown, DROP CONSTRAINT notification_outbox_suppressed, DROP CONSTRAINT notification_outbox_sent,
  DROP CONSTRAINT notification_outbox_attempts, DROP CONSTRAINT notification_outbox_lease, DROP CONSTRAINT notification_outbox_source_kind,
  DROP CONSTRAINT notification_outbox_record_class, DROP CONSTRAINT notification_outbox_channel_values, DROP CONSTRAINT notification_outbox_priority_values,
  DROP CONSTRAINT notification_outbox_status_values;

-- Rows that 001 cannot represent (no signal reference) are removed; others are mapped back.
DELETE FROM vie.notification_attempts a USING vie.notification_outbox o
 WHERE a.notification_id = o.notification_id AND o.signal_id IS NULL AND o.signal_event_id IS NULL;
DELETE FROM vie.notification_outbox WHERE signal_id IS NULL AND signal_event_id IS NULL;
UPDATE vie.notification_outbox SET delivery_status = 'processing' WHERE delivery_status IN ('claimed', 'sending');
UPDATE vie.notification_outbox SET delivery_status = 'failed' WHERE delivery_status IN ('retryable_failure', 'permanent_failure', 'delivery_unknown');
UPDATE vie.notification_outbox SET delivery_status = 'dead_letter' WHERE delivery_status IN ('suppressed', 'cancelled');
UPDATE vie.notification_outbox SET lease_token = NULL, lease_expires_at = NULL WHERE delivery_status <> 'processing';

ALTER TABLE vie.notification_outbox
  DROP COLUMN resolved_at, DROP COLUMN resolved_by, DROP COLUMN resolution, DROP COLUMN delivery_uncertain_since, DROP COLUMN failure_class,
  DROP COLUMN suppression_reason, DROP COLUMN sent_at, DROP COLUMN claimed_at, DROP COLUMN lease_owner, DROP COLUMN max_attempts,
  DROP COLUMN payload_sha256, DROP COLUMN rendered_sha256, DROP COLUMN rendered_text, DROP COLUMN delivery_policy_version,
  DROP COLUMN source_provenance, DROP COLUMN data_class, DROP COLUMN data_quality_state, DROP COLUMN record_class, DROP COLUMN strategy_version,
  DROP COLUMN strategy_id, DROP COLUMN alert_key, DROP COLUMN source_kind;
ALTER TABLE vie.notification_outbox
  ADD CHECK (delivery_status IN ('pending', 'processing', 'sent', 'delivered', 'failed', 'dead_letter')),
  ADD CHECK (channel IN ('telegram', 'whatsapp')),
  ADD CHECK (priority IN ('critical', 'high', 'medium', 'summary')),
  ADD CHECK (retry_count >= 0),
  ADD CHECK (signal_id IS NOT NULL OR signal_event_id IS NOT NULL),
  ADD CHECK ((delivery_status = 'processing' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
          OR (delivery_status <> 'processing' AND lease_token IS NULL AND lease_expires_at IS NULL));
CREATE INDEX notification_outbox_pending_lookup ON vie.notification_outbox (next_attempt_at, priority, created_at) WHERE delivery_status IN ('pending', 'failed');

DELETE FROM vie.schema_migrations WHERE version = '007_operational_durability';
