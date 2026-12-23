-- C1 post-check (read-only).
BEGIN READ ONLY;
SELECT m.version, m.checksum, a.event_payload->>'previous_checksum' AS original_preserved,
       encode(sha256(convert_to(s.statements[1],'UTF8')),'hex') = m.checksum AS equals_applied_sql
  FROM vie.schema_migrations m
  JOIN vie.audit_events a ON a.entity_id = m.version AND a.event_type = 'schema_migration.checksum_reconciled'
   AND a.event_time = (SELECT max(event_time) FROM vie.audit_events WHERE event_type = 'schema_migration.checksum_reconciled')
  LEFT JOIN supabase_migrations.schema_migrations s ON s.name = m.version
 ORDER BY 1;
ROLLBACK;
-- Then: node apps/worker/dist/admin.js status  (or the database workflow 'status' operation) must report no checksum_mismatch.
