-- C1 — Reconcile vie.schema_migrations checksums for 019-025 (PROPOSED; owner approval required; not run).
-- Effect: rewrites 7 checksum values to the sha256 of the SQL production actually executed, which
-- supabase_migrations.schema_migrations recorded at apply time and which equals the repository files.
-- The original values are preserved verbatim in the append-only vie.audit_events (one event per version).
-- No DDL, no data change outside these 7 ledger cells and 7 audit rows. Fails closed on any mismatch.
-- Run as one batch: Supabase SQL editor, or psql -v ON_ERROR_STOP=1 -f <file> (the script has its own BEGIN/COMMIT).
-- Any failed check raises an exception, the transaction aborts and nothing is written.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
LOCK TABLE vie.schema_migrations IN SHARE ROW EXCLUSIVE MODE;

-- Fingerprint of every ledger row this script must not touch (all except the seven), compared at the end.
CREATE TEMP TABLE c1_untouched ON COMMIT DROP AS
SELECT count(*) AS n, md5(coalesce(string_agg(version || '|' || coalesce(checksum, '') || '|' || applied_at::text, ',' ORDER BY version), '')) AS h
  FROM vie.schema_migrations
 WHERE version NOT IN ('019_crypto_only_market_universe', '020_product_market_catalogue', '021_user_volume_alert_controls', '022_user_volume_alert_budget', '023_cross_exchange_alert_grouping', '024_extended_volume_baselines_and_severity', '025_volume_surge_thread_history');

CREATE TEMP TABLE c1_expected (version text PRIMARY KEY, recorded text NOT NULL, repository text NOT NULL) ON COMMIT DROP;
INSERT INTO c1_expected VALUES
    ('019_crypto_only_market_universe', '5b7bf24c1e357b7c8add084423cb5ac3410c2f02145de9adfd6a7790097a6ac0', '8425582edf2219693627cc45eea13859368eef9a03c05ab86e94b98f7ec39889'),
    ('020_product_market_catalogue', 'b8e00a2da3286e8242cc111fbac022d2e1c28f08bbd5e6323d9e25731825776b', 'deafa25b0959dc4aeb2b84be3c03ca37ac2f6df01f4919aeb734f5ecdd9b7e5d'),
    ('021_user_volume_alert_controls', '249dc3ef4db4b7f5c01e35dfed775d71f7ced2f007565e12081ce13cf41541d0', 'e014758d8dd3649dbd28f01c6eb32879842cd938cde239f47e7c17dd45451538'),
    ('022_user_volume_alert_budget', 'a6154aa820aab517716abb489d05e306a4d1c39d4281a8fbc2a9bdc9c7af0d80', 'ad223aab8fb63f0144f76141b149368ce66666d82ae1d6a4528a965e55f04ef0'),
    ('023_cross_exchange_alert_grouping', 'abf0a03b6d2cb6568590df4f787d72bb05c124402e45ece5fa6d60f37174878e', '96053507bba73f0e531b325df43266621471f5c858ad9b2cd6e43c585d06b73e'),
    ('024_extended_volume_baselines_and_severity', 'bcd339b15ca65cd54bbf5b0016e65524731807e69753cdd12db7348152a6aa29', '74d5f28f2a497a6ee79c1d5d84c39f72a0e51cf4b826576e7a1f4f785b1657dc'),
    ('025_volume_surge_thread_history', 'b0ddc64f3a53238279c8b534f3968bde3181011d19e71e656bfde9b3d67613d5', '2f39d3cbb8c7b887121a605f97636c623434716314797b3db35d79ac2609969a');

DO $$
DECLARE bad text;
BEGIN
  -- 1. Each row still holds exactly the recorded value seen on 22 Dec 2026 (nothing changed since review).
  SELECT string_agg(e.version, ', ') INTO bad FROM c1_expected e
    LEFT JOIN vie.schema_migrations m ON m.version = e.version
   WHERE m.checksum IS DISTINCT FROM e.recorded;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'C1 aborted: ledger differs from the reviewed state for %', bad; END IF;
  -- 2. Supabase's own apply log proves the executed SQL hashes to the repository checksum.
  SELECT string_agg(e.version, ', ') INTO bad FROM c1_expected e
    LEFT JOIN supabase_migrations.schema_migrations s ON s.name = e.version
   WHERE s.statements IS NULL OR array_length(s.statements, 1) <> 1
      OR encode(sha256(convert_to(s.statements[1], 'UTF8')), 'hex') <> e.repository;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'C1 aborted: applied SQL does not hash to the repository checksum for %', bad; END IF;
  -- 3. Not currently reconciled: every earlier reconciliation (if any) has been reverted.
  IF (SELECT count(*) FROM vie.audit_events WHERE event_type = 'schema_migration.checksum_reconciled')
     <> (SELECT count(*) FROM vie.audit_events WHERE event_type = 'schema_migration.checksum_reconciliation_reverted') THEN
    RAISE EXCEPTION 'C1 aborted: an unreverted reconciliation already exists';
  END IF;
  -- 4. The ledger holds exactly the 39 reviewed versions (001-039); nothing applied since review.
  IF (SELECT count(*) FROM vie.schema_migrations) <> 39 OR (SELECT max(version) FROM vie.schema_migrations) <> '039_volume_profile_baseline_ranges' THEN
    RAISE EXCEPTION 'C1 aborted: the ledger is not the reviewed 39-version ledger';
  END IF;
END $$;

-- Preserve the originals first (append-only; UPDATE/DELETE are rejected by audit_events_append_only).
INSERT INTO vie.audit_events (actor_key, event_type, entity_type, entity_id, event_payload)
SELECT 'owner', 'schema_migration.checksum_reconciled', 'schema_migration', e.version,
       jsonb_build_object(
         'approval', 'C1',
         'previous_checksum', e.recorded,
         'new_checksum', e.repository,
         'previous_applied_at', m.applied_at,
         'evidence', jsonb_build_object(
           'supabase_migrations_version', s.version,
           'applied_sql_sha256', encode(sha256(convert_to(s.statements[1], 'UTF8')), 'hex'),
           'repository_file', 'db/migrations/' || e.version || '.up.sql',
           'reviewer_finding', '26 schema objects created or altered by 019-025 matched a clean build of the repository (22 Dec 2026)',
           'previous_checksum_origin', 'unknown: matches no file in Git history (879 blobs, all refs and PR heads); ledger row was inserted with NULL checksum by the applied SQL and back-filled later from an unidentified file version'),
         'executed_by', current_user,
         'document', 'docs/release/MIGRATION-CHECKSUM-RECONCILIATION-019-025.md')
  FROM c1_expected e
  JOIN vie.schema_migrations m ON m.version = e.version
  JOIN supabase_migrations.schema_migrations s ON s.name = e.version;

UPDATE vie.schema_migrations m SET checksum = e.repository
  FROM c1_expected e WHERE m.version = e.version AND m.checksum = e.recorded;

DO $$
BEGIN
  IF (SELECT count(*) FROM vie.schema_migrations m JOIN c1_expected e USING (version) WHERE m.checksum = e.repository) <> 7
     -- event_time defaults to now(), the transaction start: exactly this transaction's events.
     OR (SELECT count(*) FROM vie.audit_events WHERE event_type = 'schema_migration.checksum_reconciled' AND event_time = now()) <> 7
     OR (SELECT (n, h) FROM c1_untouched) IS DISTINCT FROM (
          SELECT (count(*), md5(coalesce(string_agg(version || '|' || coalesce(checksum, '') || '|' || applied_at::text, ',' ORDER BY version), '')))
            FROM vie.schema_migrations
           WHERE version NOT IN (SELECT version FROM c1_expected)) THEN
    RAISE EXCEPTION 'C1 aborted: post-condition failed';
  END IF;
END $$;
COMMIT;
