-- C1 rollback — restore the original 019-025 checksums from the audit trail (PROPOSED; owner approval required).
-- The reconciliation events stay (append-only); a revert event is appended for each version.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
LOCK TABLE vie.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE c1_revert ON COMMIT DROP AS
SELECT entity_id AS version, event_payload->>'previous_checksum' AS previous, event_payload->>'new_checksum' AS current
  FROM vie.audit_events
 WHERE event_type = 'schema_migration.checksum_reconciled'
   -- the most recent reconciliation batch only (one transaction = one event_time)
   AND event_time = (SELECT max(event_time) FROM vie.audit_events WHERE event_type = 'schema_migration.checksum_reconciled');
DO $$
BEGIN
  IF (SELECT count(*) FROM c1_revert) <> 7 OR (SELECT count(DISTINCT version) FROM c1_revert) <> 7 THEN RAISE EXCEPTION 'rollback aborted: expected 7 reconciliation events'; END IF;
  IF (SELECT count(*) FROM vie.audit_events WHERE event_type = 'schema_migration.checksum_reconciled')
     <= (SELECT count(*) FROM vie.audit_events WHERE event_type = 'schema_migration.checksum_reconciliation_reverted') THEN
    RAISE EXCEPTION 'rollback aborted: the latest reconciliation was already reverted';
  END IF;
  -- C1 can only be applied again at level 039, and the runner refuses the drift, so undoing it later strands the ledger.
  IF (SELECT max(version) FROM vie.schema_migrations) <> '039_volume_profile_baseline_ranges' THEN
    RAISE EXCEPTION 'rollback aborted: a later migration is applied';
  END IF;
  IF EXISTS (SELECT 1 FROM c1_revert r JOIN vie.schema_migrations m USING (version) WHERE m.checksum IS DISTINCT FROM r.current) THEN
    RAISE EXCEPTION 'rollback aborted: ledger changed since reconciliation';
  END IF;
END $$;
UPDATE vie.schema_migrations m SET checksum = r.previous FROM c1_revert r WHERE m.version = r.version AND m.checksum = r.current;
INSERT INTO vie.audit_events (actor_key, event_type, entity_type, entity_id, event_payload)
SELECT 'owner', 'schema_migration.checksum_reconciliation_reverted', 'schema_migration', version,
       jsonb_build_object('restored_checksum', previous, 'replaced_checksum', current, 'executed_by', current_user)
  FROM c1_revert;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM c1_revert r JOIN vie.schema_migrations m USING (version) WHERE m.checksum IS DISTINCT FROM r.previous) THEN
    RAISE EXCEPTION 'rollback aborted: post-condition failed';
  END IF;
END $$;
COMMIT;
