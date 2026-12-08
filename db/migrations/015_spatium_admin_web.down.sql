-- Reverse migration 015 (disposable databases only): drops the admin website tables and coupons, and
-- restores migration 014's retention function.
DROP INDEX vie_app.audit_log_redeem_refusals_idx;
DROP TABLE vie_app.coupon_redemptions;
DROP TRIGGER coupons_guard ON vie_app.coupons;
DROP TABLE vie_app.coupons;
DROP FUNCTION vie_app.guard_coupon_update();
DROP TABLE vie_app.admin_login_requests;
DROP TABLE vie_app.admin_sessions;
DROP TABLE vie_app.admin_identities;

CREATE OR REPLACE FUNCTION vie_app.retention_prune() RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_updates INTEGER;
  v_sessions INTEGER;
  v_messages INTEGER;
BEGIN
  DELETE FROM vie_app.telegram_updates WHERE state IN ('done', 'ignored', 'failed') AND processed_at < now() - interval '14 days';
  GET DIAGNOSTICS v_updates = ROW_COUNT;
  DELETE FROM vie_app.sessions WHERE COALESCE(revoked_at, last_seen_at) < now() - interval '7 days';
  GET DIAGNOSTICS v_sessions = ROW_COUNT;
  DELETE FROM vie_app.bot_messages WHERE state IN ('sent', 'skipped', 'dead') AND created_at < now() - interval '30 days';
  GET DIAGNOSTICS v_messages = ROW_COUNT;
  RETURN jsonb_build_object('prunedUpdates', v_updates, 'prunedSessions', v_sessions, 'prunedMessages', v_messages);
END;
$$;
REVOKE ALL ON FUNCTION vie_app.retention_prune() FROM PUBLIC;

DELETE FROM vie.schema_migrations WHERE version = '015_spatium_admin_web';
