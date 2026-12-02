-- SPATIUM migration 007: VIE-002 operational durability.
-- Transactional notification outbox lifecycle, operational alert
-- deduplication, rights-aware retention governance, encrypted backup
-- manifests/jobs and restore-verification records. Additive. It enables
-- nothing by itself: real Telegram delivery, scheduled backups and retention
-- execution all stay disabled until configured and authorised.

-- ---------------------------------------------------------------------------
-- 1. Notification outbox: explicit typed lifecycle
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'vie.notification_outbox'::regclass AND contype = 'c'
            AND pg_get_constraintdef(oid) NOT LIKE '%jsonb_typeof(notification_payload)%' LOOP
    EXECUTE format('ALTER TABLE vie.notification_outbox DROP CONSTRAINT %I', c.conname);
  END LOOP;
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'vie.notification_attempts'::regclass AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%outcome%' LOOP
    EXECUTE format('ALTER TABLE vie.notification_attempts DROP CONSTRAINT %I', c.conname);
  END LOOP;
END;
$$;

ALTER TABLE vie.notification_outbox
  ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'signal_event',
  ADD COLUMN alert_key TEXT,
  ADD COLUMN strategy_id TEXT,
  ADD COLUMN strategy_version TEXT,
  ADD COLUMN record_class TEXT NOT NULL DEFAULT 'production',
  ADD COLUMN data_quality_state TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN data_class TEXT,
  ADD COLUMN source_provenance JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN delivery_policy_version TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN rendered_text TEXT,
  ADD COLUMN rendered_sha256 TEXT,
  ADD COLUMN payload_sha256 TEXT,
  ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN lease_owner TEXT,
  ADD COLUMN claimed_at TIMESTAMPTZ,
  ADD COLUMN sent_at TIMESTAMPTZ,
  ADD COLUMN suppression_reason TEXT,
  ADD COLUMN failure_class TEXT,
  ADD COLUMN delivery_uncertain_since TIMESTAMPTZ,
  ADD COLUMN resolution TEXT,
  ADD COLUMN resolved_by TEXT,
  ADD COLUMN resolved_at TIMESTAMPTZ;

-- Legacy states map onto the new lifecycle.
UPDATE vie.notification_outbox SET delivery_status = 'claimed', lease_owner = coalesce(lease_owner, 'legacy') WHERE delivery_status = 'processing';
UPDATE vie.notification_outbox SET delivery_status = 'retryable_failure' WHERE delivery_status = 'failed';
UPDATE vie.notification_outbox SET delivery_status = 'sent' WHERE delivery_status = 'delivered';

ALTER TABLE vie.notification_outbox
  ADD CONSTRAINT notification_outbox_status_values CHECK (delivery_status IN (
    'pending', 'claimed', 'sending', 'sent', 'retryable_failure', 'permanent_failure', 'delivery_unknown', 'dead_letter', 'suppressed', 'cancelled')),
  ADD CONSTRAINT notification_outbox_priority_values CHECK (priority IN ('critical', 'high', 'medium', 'summary')),
  ADD CONSTRAINT notification_outbox_channel_values CHECK (channel IN ('telegram', 'whatsapp')),
  ADD CONSTRAINT notification_outbox_record_class CHECK (record_class IN ('production', 'test_only')),
  ADD CONSTRAINT notification_outbox_source_kind CHECK (
    (source_kind IN ('signal_event', 'signal_issuance') AND signal_id IS NOT NULL)
    OR (source_kind = 'system_alert' AND alert_key IS NOT NULL)
    OR (source_kind = 'test' AND record_class = 'test_only')),
  ADD CONSTRAINT notification_outbox_lease CHECK (
    (delivery_status IN ('claimed', 'sending') AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_owner IS NOT NULL)
    OR (delivery_status NOT IN ('claimed', 'sending') AND lease_token IS NULL AND lease_expires_at IS NULL)),
  ADD CONSTRAINT notification_outbox_attempts CHECK (retry_count >= 0 AND max_attempts BETWEEN 1 AND 20),
  ADD CONSTRAINT notification_outbox_sent CHECK (delivery_status <> 'sent' OR sent_at IS NOT NULL OR resolution IS NOT NULL),
  ADD CONSTRAINT notification_outbox_suppressed CHECK (delivery_status <> 'suppressed' OR suppression_reason IS NOT NULL),
  ADD CONSTRAINT notification_outbox_unknown CHECK (delivery_status <> 'delivery_unknown' OR delivery_uncertain_since IS NOT NULL),
  ADD CONSTRAINT notification_outbox_hashes CHECK (
    (rendered_sha256 IS NULL OR rendered_sha256 ~ '^[0-9a-f]{64}$') AND (payload_sha256 IS NULL OR payload_sha256 ~ '^[0-9a-f]{64}$')),
  ADD CONSTRAINT notification_outbox_provenance CHECK (jsonb_typeof(source_provenance) = 'object'),
  -- Production notifications never come from synthetic or archive data.
  ADD CONSTRAINT notification_outbox_production_data CHECK (
    record_class <> 'production' OR source_kind = 'system_alert' OR data_class IS NULL OR data_class = 'exchange');

DROP INDEX vie.notification_outbox_pending_lookup;
CREATE INDEX notification_outbox_runnable ON vie.notification_outbox (next_attempt_at, priority, created_at)
  WHERE delivery_status IN ('pending', 'retryable_failure');
CREATE INDEX notification_outbox_leases ON vie.notification_outbox (lease_expires_at) WHERE delivery_status IN ('claimed', 'sending');
CREATE INDEX notification_outbox_status ON vie.notification_outbox (delivery_status);

-- Valid transitions (the single source of truth, also mirrored in TypeScript).
CREATE TABLE vie.notification_transitions (
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  PRIMARY KEY (from_state, to_state)
);
INSERT INTO vie.notification_transitions (from_state, to_state) VALUES
  ('pending', 'claimed'), ('pending', 'suppressed'), ('pending', 'cancelled'),
  ('claimed', 'claimed'), ('claimed', 'sending'), ('claimed', 'pending'), ('claimed', 'suppressed'), ('claimed', 'permanent_failure'),
  ('sending', 'sent'), ('sending', 'retryable_failure'), ('sending', 'permanent_failure'), ('sending', 'delivery_unknown'),
  ('retryable_failure', 'claimed'), ('retryable_failure', 'dead_letter'), ('retryable_failure', 'cancelled'),
  ('permanent_failure', 'dead_letter'),
  ('delivery_unknown', 'sent'), ('delivery_unknown', 'cancelled'), ('delivery_unknown', 'pending'), ('delivery_unknown', 'dead_letter'),
  ('dead_letter', 'pending'), ('dead_letter', 'cancelled');
CREATE TRIGGER notification_transitions_append_only BEFORE UPDATE OR DELETE ON vie.notification_transitions FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- Append-only state history of every outbox row.
CREATE TABLE vie.notification_state_events (
  state_event_id BIGSERIAL PRIMARY KEY,
  notification_id UUID NOT NULL REFERENCES vie.notification_outbox(notification_id),
  from_state TEXT,
  to_state TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT,
  lease_token UUID,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX notification_state_events_by_notification ON vie.notification_state_events (notification_id, state_event_id);
CREATE TRIGGER notification_state_events_append_only BEFORE UPDATE OR DELETE ON vie.notification_state_events FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE FUNCTION vie.guard_notification_outbox() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  actor TEXT := coalesce(nullif(current_setting('vie.actor', true), ''), 'system');
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Notification intent is evidence; only an authorised retention run may remove it.
    IF coalesce(current_setting('vie.retention_run_id', true), '') = '' THEN
      RAISE EXCEPTION 'Notification outbox rows are never deleted outside an authorised retention run' USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  -- The intent is immutable once recorded.
  IF NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.notification_payload IS DISTINCT FROM OLD.notification_payload
     OR NEW.recipient_key IS DISTINCT FROM OLD.recipient_key OR NEW.channel IS DISTINCT FROM OLD.channel
     OR NEW.notification_type IS DISTINCT FROM OLD.notification_type OR NEW.template_version IS DISTINCT FROM OLD.template_version
     OR NEW.rendered_text IS DISTINCT FROM OLD.rendered_text OR NEW.signal_id IS DISTINCT FROM OLD.signal_id
     OR NEW.signal_event_id IS DISTINCT FROM OLD.signal_event_id OR NEW.source_kind IS DISTINCT FROM OLD.source_kind
     OR NEW.record_class IS DISTINCT FROM OLD.record_class OR NEW.source_provenance IS DISTINCT FROM OLD.source_provenance
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Notification intent is immutable once enqueued (%).', OLD.notification_id USING ERRCODE = '23514';
  END IF;
  IF NEW.delivery_status IS DISTINCT FROM OLD.delivery_status OR NEW.lease_token IS DISTINCT FROM OLD.lease_token THEN
    IF NOT EXISTS (SELECT 1 FROM vie.notification_transitions WHERE from_state = OLD.delivery_status AND to_state = NEW.delivery_status) THEN
      RAISE EXCEPTION 'Invalid notification transition % -> % (%).', OLD.delivery_status, NEW.delivery_status, OLD.notification_id USING ERRCODE = '23514';
    END IF;
    INSERT INTO vie.notification_state_events (notification_id, from_state, to_state, actor, reason, lease_token)
    VALUES (NEW.notification_id, OLD.delivery_status, NEW.delivery_status, actor,
            coalesce(nullif(current_setting('vie.transition_reason', true), ''), NEW.failure_class, NEW.suppression_reason, NEW.resolution), NEW.lease_token);
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER notification_outbox_guard BEFORE UPDATE OR DELETE ON vie.notification_outbox FOR EACH ROW EXECUTE FUNCTION vie.guard_notification_outbox();

CREATE FUNCTION vie.record_notification_enqueued() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO vie.notification_state_events (notification_id, from_state, to_state, actor, reason)
  VALUES (NEW.notification_id, NULL, NEW.delivery_status, coalesce(nullif(current_setting('vie.actor', true), ''), 'system'),
          coalesce(NEW.suppression_reason, 'enqueued'));
  RETURN NEW;
END;
$$;
CREATE TRIGGER notification_outbox_enqueued AFTER INSERT ON vie.notification_outbox FOR EACH ROW EXECUTE FUNCTION vie.record_notification_enqueued();

-- Delivery attempts: append-only, one row per attempt, with lease and uncertainty evidence.
ALTER TABLE vie.notification_attempts
  ADD COLUMN attempt_sequence INTEGER,
  ADD COLUMN worker_id TEXT,
  ADD COLUMN lease_token UUID,
  ADD COLUMN lease_expires_at TIMESTAMPTZ,
  ADD COLUMN started_at TIMESTAMPTZ,
  ADD COLUMN completed_at TIMESTAMPTZ,
  ADD COLUMN http_status INTEGER,
  ADD COLUMN safe_error_class TEXT,
  ADD COLUMN retry_after_ms INTEGER CHECK (retry_after_ms IS NULL OR retry_after_ms >= 0),
  ADD COLUMN delivery_uncertain BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN adapter TEXT,
  ADD CONSTRAINT notification_attempts_outcome_values CHECK (outcome IN (
    'sent', 'delivered', 'transient_failure', 'retryable_failure', 'permanent_failure', 'delivery_unknown', 'refused_before_send')),
  ADD CONSTRAINT notification_attempts_uncertain CHECK (outcome <> 'delivery_unknown' OR delivery_uncertain),
  ADD CONSTRAINT notification_attempts_sequence UNIQUE (notification_id, attempt_sequence);

-- ---------------------------------------------------------------------------
-- 2. Operational alerts: durable deduplication of health transitions
-- ---------------------------------------------------------------------------
CREATE TABLE vie.operational_alert_state (
  alert_key TEXT PRIMARY KEY CHECK (alert_key ~ '^[a-z0-9_.:-]{3,200}$'),
  component TEXT NOT NULL,
  current_state TEXT NOT NULL CHECK (current_state IN ('ok', 'degraded', 'failing')),
  state_since TIMESTAMPTZ NOT NULL,
  last_emitted_state TEXT CHECK (last_emitted_state IS NULL OR last_emitted_state IN ('ok', 'degraded', 'failing')),
  last_emitted_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE vie.operational_alert_events (
  alert_event_id BIGSERIAL PRIMARY KEY,
  alert_key TEXT NOT NULL REFERENCES vie.operational_alert_state(alert_key),
  event TEXT NOT NULL CHECK (event IN ('state_transition', 'alert_emitted', 'alert_suppressed', 'recovery_confirmed')),
  from_state TEXT,
  to_state TEXT NOT NULL,
  reason TEXT NOT NULL,
  notification_id UUID REFERENCES vie.notification_outbox(notification_id),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX operational_alert_events_by_key ON vie.operational_alert_events (alert_key, alert_event_id);
CREATE TRIGGER operational_alert_events_append_only BEFORE UPDATE OR DELETE ON vie.operational_alert_events FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- 3. Retention governance
-- ---------------------------------------------------------------------------
CREATE TABLE vie.retention_policies (
  policy_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  document JSONB NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  document_sha256 TEXT NOT NULL CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
  purpose TEXT NOT NULL CHECK (purpose IN ('official', 'test_only')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'superseded', 'withdrawn')),
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  registered_by TEXT NOT NULL,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (policy_id, policy_version),
  CHECK (status <> 'approved' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL))
);

CREATE FUNCTION vie.guard_retention_policy() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Retention policies are never deleted' USING ERRCODE = '55000'; END IF;
  IF NEW.document IS DISTINCT FROM OLD.document OR NEW.document_sha256 IS DISTINCT FROM OLD.document_sha256 OR NEW.purpose IS DISTINCT FROM OLD.purpose THEN
    RAISE EXCEPTION 'A retention policy version is immutable; register a new version' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER retention_policies_guard BEFORE UPDATE OR DELETE ON vie.retention_policies FOR EACH ROW EXECUTE FUNCTION vie.guard_retention_policy();

CREATE TABLE vie.retention_holds (
  hold_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data_class TEXT NOT NULL,
  scope JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(scope) = 'object'),
  hold_kind TEXT NOT NULL CHECK (hold_kind IN ('legal', 'rights_review', 'investigation', 'owner')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_by TEXT,
  released_at TIMESTAMPTZ,
  release_reason TEXT,
  CHECK ((released_at IS NULL) = (released_by IS NULL))
);

CREATE TABLE vie.retention_runs (
  run_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('plan', 'dry_run', 'apply')),
  status TEXT NOT NULL CHECK (status IN ('planned', 'applying', 'completed', 'failed', 'reconciled')),
  as_of TIMESTAMPTZ NOT NULL,
  plan JSONB NOT NULL CHECK (jsonb_typeof(plan) = 'object'),
  plan_sha256 TEXT NOT NULL CHECK (plan_sha256 ~ '^[0-9a-f]{64}$'),
  authorized_by TEXT,
  authorization_ref TEXT,
  environment TEXT NOT NULL,
  result JSONB CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
  error TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  FOREIGN KEY (policy_id, policy_version) REFERENCES vie.retention_policies(policy_id, policy_version),
  CHECK (mode <> 'apply' OR (authorized_by IS NOT NULL AND authorization_ref IS NOT NULL))
);

CREATE TABLE vie.retention_actions (
  action_id BIGSERIAL PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES vie.retention_runs(run_id),
  data_class TEXT NOT NULL,
  table_name TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('archived', 'deleted', 'skipped_hold', 'skipped_rights', 'skipped_protected', 'failed')),
  row_count BIGINT NOT NULL CHECK (row_count >= 0),
  earliest TIMESTAMPTZ,
  latest TIMESTAMPTZ,
  archive_uri TEXT,
  archive_sha256 TEXT CHECK (archive_sha256 IS NULL OR archive_sha256 ~ '^[0-9a-f]{64}$'),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER retention_actions_append_only BEFORE UPDATE OR DELETE ON vie.retention_actions FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- Retention-governed tables: deletion only inside an authorised, applying retention
-- run whose plan covers the table (SET LOCAL vie.retention_run_id). Everything else
-- stays append-only. Signal lifecycle, portfolio accounting, entitlement history,
-- audit, report and publication tables keep the unconditional append-only trigger.
CREATE FUNCTION vie.reject_mutation_unless_retention() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_run TEXT := coalesce(current_setting('vie.retention_run_id', true), '');
BEGIN
  IF TG_OP = 'DELETE' AND v_run <> '' AND EXISTS (
       SELECT 1 FROM vie.retention_runs r
        WHERE r.run_id = v_run::uuid AND r.mode = 'apply' AND r.status = 'applying'
          AND r.plan->'deletableTables' ? TG_TABLE_NAME) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Rows in %.% are append-only (deletion requires an authorised retention run)', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER runtime_health_samples_append_only ON vie.runtime_health_samples;
CREATE TRIGGER runtime_health_samples_append_only BEFORE UPDATE OR DELETE ON vie.runtime_health_samples FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation_unless_retention();
DROP TRIGGER candle_fetch_log_append_only ON vie.candle_fetch_log;
CREATE TRIGGER candle_fetch_log_append_only BEFORE UPDATE OR DELETE ON vie.candle_fetch_log FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation_unless_retention();
DROP TRIGGER endpoint_qualifications_append_only ON vie.endpoint_qualifications;
CREATE TRIGGER endpoint_qualifications_append_only BEFORE UPDATE OR DELETE ON vie.endpoint_qualifications FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation_unless_retention();
DROP TRIGGER notification_attempts_append_only ON vie.notification_attempts;
CREATE TRIGGER notification_attempts_append_only BEFORE UPDATE OR DELETE ON vie.notification_attempts FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation_unless_retention();
DROP TRIGGER notification_state_events_append_only ON vie.notification_state_events;
CREATE TRIGGER notification_state_events_append_only BEFORE UPDATE OR DELETE ON vie.notification_state_events FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation_unless_retention();

-- Rights-aware retention: collection is refused unless the entitlement's terms
-- establish a retention basis (retention_permission = 'permitted').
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
  -- 007: new collection needs an established retention basis (unknown retention never authorises collection).
  IF ent.retention_permission <> 'permitted' THEN RETURN 'retention_basis_not_established'; END IF;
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

-- ---------------------------------------------------------------------------
-- 4. Backups and restore verification
-- ---------------------------------------------------------------------------
CREATE TABLE vie.backup_jobs (
  job_key TEXT PRIMARY KEY,
  scheduled_for TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  backup_id TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status <> 'running' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (status <> 'completed' OR backup_id IS NOT NULL),
  CHECK (status <> 'failed' OR last_error IS NOT NULL)
);
-- At most one backup may run at a time, whatever its job key.
CREATE UNIQUE INDEX backup_jobs_single_running ON vie.backup_jobs ((true)) WHERE status = 'running';

CREATE TABLE vie.backup_manifests (
  backup_id TEXT PRIMARY KEY CHECK (backup_id ~ '^[a-z0-9-]{8,80}$'),
  status TEXT NOT NULL CHECK (status IN ('verified', 'failed')),
  manifest JSONB NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  manifest_sha256 TEXT NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  artifact_uri TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL CHECK (artifact_sha256 ~ '^[0-9a-f]{64}$'),
  artifact_bytes BIGINT NOT NULL CHECK (artifact_bytes > 0),
  key_reference TEXT NOT NULL,
  record_class TEXT NOT NULL CHECK (record_class IN ('production', 'test_only')),
  created_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER backup_manifests_append_only BEFORE UPDATE OR DELETE ON vie.backup_manifests FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE TABLE vie.restore_tests (
  restore_test_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  backup_id TEXT NOT NULL,
  target_database TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('passed', 'failed')),
  report JSONB NOT NULL CHECK (jsonb_typeof(report) = 'object'),
  report_sha256 TEXT NOT NULL CHECK (report_sha256 ~ '^[0-9a-f]{64}$'),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER restore_tests_append_only BEFORE UPDATE OR DELETE ON vie.restore_tests FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

INSERT INTO vie.schema_migrations (version) VALUES ('007_operational_durability');
