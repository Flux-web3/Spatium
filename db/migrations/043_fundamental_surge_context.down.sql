-- Migration 043 rollback. LOSSY: drops crosswalks, surge investigations and event-study evidence.
-- Scanner surge events (vie.volume_surge_events) and scan markets are untouched.
-- Dropping the foreign keys locks the scanner's tables completely: wait for a running scan first, as the up file does.
SELECT pg_advisory_xact_lock(hashtext('vie.scan_tick'));
DROP VIEW IF EXISTS vie_app.v_fi_surge_explanations;
DROP TABLE IF EXISTS vie.fi_event_study_results;
DROP TABLE IF EXISTS vie.fi_event_study_runs;
DROP TABLE IF EXISTS vie.fi_surge_investigation_events;
DROP TABLE IF EXISTS vie.fi_surge_investigations;
DROP TABLE IF EXISTS vie.fi_asset_market_crosswalk_retirements;
DROP TABLE IF EXISTS vie.fi_asset_market_crosswalk;
DROP FUNCTION IF EXISTS vie.fi_event_study_run_guard();
DROP FUNCTION IF EXISTS vie.fi_surge_investigation_event_guard();
DROP FUNCTION IF EXISTS vie.fi_surge_investigation_guard();
DROP FUNCTION IF EXISTS vie.fi_market_crosswalks_at(INTEGER, TIMESTAMPTZ, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS vie.fi_crosswalk_retirement_guard();
DROP FUNCTION IF EXISTS vie.fi_asset_market_crosswalk_guard();
DROP FUNCTION IF EXISTS vie.fi_crosswalk_lock_key(INTEGER);
DELETE FROM vie.schema_migrations WHERE version = '043_fundamental_surge_context';
