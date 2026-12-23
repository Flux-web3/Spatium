-- Reverse migration 052. The previous retention rules return (30 days).
-- The counts in alert_market_stats, alert_user_stats and vie.surge_event_stats exist nowhere else: the records they were made from are
-- gone. The rollback refuses to drop them unless the session says they were exported or may be lost:
--   SET spatium.discard_alert_statistics = 'yes';
DO $pre$
BEGIN
  IF (EXISTS (SELECT 1 FROM vie_app.alert_market_stats) OR EXISTS (SELECT 1 FROM vie_app.alert_user_stats) OR EXISTS (SELECT 1 FROM vie.surge_event_stats))
     AND current_setting('spatium.discard_alert_statistics', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION '052 rollback would discard permanent alert statistics: export alert_market_stats, alert_user_stats and vie.surge_event_stats, then SET spatium.discard_alert_statistics = ''yes''';
  END IF;
END
$pre$;

CREATE OR REPLACE FUNCTION vie_app.due_work() RETURNS TABLE (updates BIGINT, messages BIGINT)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT (SELECT count(*) FROM vie_app.telegram_updates
           WHERE state = 'pending' OR (state = 'processing' AND locked_until < now())),
         (SELECT count(*) FROM vie_app.bot_messages
           WHERE (state IN ('pending', 'failed') AND not_before <= now()) OR (state = 'sending' AND locked_until < now()));
$$;

CREATE OR REPLACE FUNCTION vie_app.retention_prune() RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_updates INTEGER;
  v_sessions INTEGER;
  v_messages INTEGER;
  v_admin_sessions INTEGER;
  v_logins INTEGER;
BEGIN
  DELETE FROM vie_app.telegram_updates WHERE state IN ('done', 'ignored', 'failed') AND processed_at < now() - interval '14 days';
  GET DIAGNOSTICS v_updates = ROW_COUNT;
  DELETE FROM vie_app.sessions WHERE COALESCE(revoked_at, last_seen_at) < now() - interval '7 days';
  GET DIAGNOSTICS v_sessions = ROW_COUNT;
  DELETE FROM vie_app.bot_messages WHERE state IN ('sent', 'skipped', 'dead') AND created_at < now() - interval '30 days';
  GET DIAGNOSTICS v_messages = ROW_COUNT;
  DELETE FROM vie_app.admin_sessions WHERE COALESCE(revoked_at, last_seen_at) < now() - interval '7 days';
  GET DIAGNOSTICS v_admin_sessions = ROW_COUNT;
  DELETE FROM vie_app.admin_login_requests WHERE expires_at < now() - interval '1 day';
  GET DIAGNOSTICS v_logins = ROW_COUNT;
  RETURN jsonb_build_object('prunedUpdates', v_updates, 'prunedSessions', v_sessions, 'prunedMessages', v_messages,
    'prunedAdminSessions', v_admin_sessions, 'prunedLoginRequests', v_logins);
END;
$$;
REVOKE ALL ON FUNCTION vie_app.retention_prune() FROM PUBLIC;

-- On Supabase the five-minute job must go first, or it fails until it is removed:
--   SELECT cron.unschedule('spatium-alert-expiry');
-- Detected surges: append-only again. A rule's cooldown is read from the stored events alone, so one that fired more than
-- the retention period ago is forgotten.
DO $detect$
DECLARE
  v_def TEXT := pg_get_functiondef('vie.scan_detect(integer, timestamptz)'::regprocedure);
  c_new CONSTANT TEXT := '
      SELECT 1 FROM vie.scan_surge_rule_state c WHERE c.market_id=p_market_id AND c.rule_id=r.rule_id
        AND c.last_surge_window_end>v_window_end-make_interval(mins=>r.cooldown_minutes)
      UNION ALL';
BEGIN
  IF (length(v_def) - length(replace(v_def, c_new, ''))) <> length(c_new) THEN RAISE EXCEPTION '052 rollback: vie.scan_detect is not the version of migration 052'; END IF;
  EXECUTE replace(v_def, c_new, '');
END
$detect$;
DROP VIEW vie_app.v_surge_event_counts;
DROP TRIGGER volume_surge_events_remember ON vie.volume_surge_events;
DROP TRIGGER volume_surge_events_count_deleted ON vie.volume_surge_events;
DROP TRIGGER volume_surge_events_append_only ON vie.volume_surge_events;
CREATE TRIGGER volume_surge_events_append_only BEFORE UPDATE OR DELETE ON vie.volume_surge_events
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
DROP TRIGGER liquidity_assessments_with_event ON vie.liquidity_assessments;
DROP TRIGGER liquidity_assessments_count_deleted ON vie.liquidity_assessments;
DROP TRIGGER fi_surge_investigations_with_event ON vie.fi_surge_investigations;
DROP TRIGGER fi_surge_investigations_count_deleted ON vie.fi_surge_investigations;
DROP TRIGGER fi_surge_investigations_append_only ON vie.fi_surge_investigations;
CREATE TRIGGER fi_surge_investigations_append_only BEFORE UPDATE OR DELETE ON vie.fi_surge_investigations
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
DROP TRIGGER fi_surge_investigation_events_with_event ON vie.fi_surge_investigation_events;
DROP TRIGGER fi_surge_investigation_events_append_only ON vie.fi_surge_investigation_events;
CREATE TRIGGER fi_surge_investigation_events_append_only BEFORE UPDATE OR DELETE ON vie.fi_surge_investigation_events
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
DROP INDEX vie.volume_surge_events_detected_idx;
ALTER TABLE vie.scan_surge_rule_state DROP COLUMN last_surge_window_end;
DROP FUNCTION vie.surge_event_purge(TIMESTAMPTZ, INTEGER), vie.surge_event_remember(), vie.surge_event_guard(), vie.surge_assessment_guard(),
  vie.count_deleted_surge_events(), vie.count_deleted_assessments(), vie.surge_investigation_guard(), vie.surge_investigation_with_event(),
  vie.count_deleted_investigations();
DROP TABLE vie.surge_event_stats;

DROP VIEW vie_app.v_alert_market_counts, vie_app.v_alert_user_counts;
DROP TRIGGER market_alerts_count_deleted ON vie_app.market_alerts;
DROP TRIGGER market_alerts_set_expiry ON vie_app.market_alerts;
DROP TRIGGER bot_messages_count_deleted ON vie_app.bot_messages;
DROP TRIGGER bot_messages_set_expiry ON vie_app.bot_messages;
DROP FUNCTION vie_app.alert_set_retention(INTEGER, TEXT), vie_app.alert_purge(TIMESTAMPTZ, INTEGER), vie_app.expire_market_alerts(TIMESTAMPTZ),
  vie_app.count_deleted_market_alerts(), vie_app.count_deleted_alert_messages(), vie_app.alert_set_expiry();
DROP INDEX vie_app.bot_messages_lease_idx, vie_app.bot_messages_legacy_expiry_idx, vie_app.bot_messages_expiry_idx,
  vie_app.market_alerts_legacy_expiry_idx, vie_app.market_alerts_expiry_idx;
ALTER TABLE vie_app.bot_messages DROP COLUMN expires_at;
ALTER TABLE vie_app.market_alerts DROP COLUMN expires_at;
DROP TABLE vie_app.alert_market_stats, vie_app.alert_user_stats, vie_app.alert_lifecycle;
DROP FUNCTION vie_app.alert_stats_guard(), vie_app.market_alert_max_age(TEXT), vie_app.is_alert_message(TEXT, TEXT);
-- The declaration table is append-only (051); this rollback removes only its own row.
ALTER TABLE vie.schema_migration_compatibility DISABLE TRIGGER schema_migration_compatibility_append_only;
DELETE FROM vie.schema_migration_compatibility WHERE version = '052_alert_lifecycle_retention';
ALTER TABLE vie.schema_migration_compatibility ENABLE TRIGGER schema_migration_compatibility_append_only;
DELETE FROM vie.schema_migrations WHERE version = '052_alert_lifecycle_retention';
