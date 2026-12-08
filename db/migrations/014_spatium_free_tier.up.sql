-- Migration 014: SPATIUM on free hosting (Render Free web service + Supabase Free).
--
-- The web service sleeps after 15 idle minutes, so it cannot be the component that receives Telegram updates.
-- Updates are received by a Supabase Edge Function. It calls public.spatium_telegram_intake, which verifies
-- the webhook secret against a stored SHA-256 hash and writes the update to vie_app.telegram_updates before
-- Telegram receives its 200. The same transaction asks pg_net to wake the web service (debounced). A pg_cron
-- backstop (deploy/supabase/platform.sql) wakes it again while any queued work is due. Work that is in the
-- queue is never lost when the web service sleeps, restarts or is redeployed: it is claimed with leases and
-- processed exactly once.
--
-- pg_net and pg_cron exist only on Supabase. Nothing here requires them: request_wake() checks for
-- net.http_get at run time and does nothing without it.

CREATE TABLE vie_app.runtime_settings (
  key TEXT PRIMARY KEY CHECK (key IN ('telegram_webhook_secret_sha256', 'telegram_webhook_secret_previous_sha256',
                                      'telegram_webhook_secret_previous_until', 'wake_url', 'wake_last_requested_at')),
  value TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT,
  CHECK (value IS NULL OR key NOT IN ('telegram_webhook_secret_sha256', 'telegram_webhook_secret_previous_sha256') OR value ~ '^[0-9a-f]{64}$'),
  CHECK (value IS NULL OR key <> 'wake_url' OR value ~ '^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{2,5})?/api/app/v1/health$'),
  CHECK (value IS NULL OR key NOT IN ('telegram_webhook_secret_previous_until', 'wake_last_requested_at') OR value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T')
);
INSERT INTO vie_app.runtime_settings (key, value, updated_by) VALUES
  ('telegram_webhook_secret_sha256', NULL, 'migration_014'),
  ('telegram_webhook_secret_previous_sha256', NULL, 'migration_014'),
  ('telegram_webhook_secret_previous_until', NULL, 'migration_014'),
  ('wake_url', NULL, 'migration_014'),
  ('wake_last_requested_at', NULL, 'migration_014');

-- Ask pg_net (Supabase) to send one GET to the web service's health URL, at most once per p_debounce_seconds.
-- Returns true when a request was queued. Never raises: a wake failure must not fail the intake.
CREATE FUNCTION vie_app.request_wake(p_reason TEXT, p_debounce_seconds INTEGER DEFAULT 30) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_url TEXT;
  v_last TEXT;
BEGIN
  IF to_regprocedure('net.http_get(text,jsonb,jsonb,integer)') IS NULL THEN RETURN false; END IF;
  SELECT value INTO v_url FROM vie_app.runtime_settings WHERE key = 'wake_url';
  IF v_url IS NULL THEN RETURN false; END IF;
  -- Concurrent callers do not queue on the settings row: one of them wakes, the others return.
  IF NOT pg_try_advisory_xact_lock(hashtext('vie_app.request_wake')) THEN RETURN false; END IF;
  SELECT value INTO v_last FROM vie_app.runtime_settings WHERE key = 'wake_last_requested_at';
  IF v_last IS NOT NULL AND v_last::timestamptz > clock_timestamp() - make_interval(secs => GREATEST(p_debounce_seconds, 1)) THEN RETURN false; END IF;
  UPDATE vie_app.runtime_settings SET value = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         updated_at = clock_timestamp(), updated_by = 'wake:' || left(p_reason, 40)
   WHERE key = 'wake_last_requested_at';
  -- Sent by pg_net after this transaction commits; Render keeps the request until the service is up.
  EXECUTE 'SELECT net.http_get(url := $1, headers := $2, timeout_milliseconds := $3)'
    USING v_url, jsonb_build_object('user-agent', 'spatium-wake/1', 'x-spatium-wake', left(p_reason, 40)), 60000;
  RETURN true;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'spatium wake request failed: %', SQLERRM;
  RETURN false;
END;
$$;

-- Store one Telegram update for processing. Returns stored, duplicate, unauthorized or invalid.
-- The secret is compared as a SHA-256 hash; the previous secret stays valid until its expiry so a rotation
-- does not reject updates Telegram is already retrying.
CREATE FUNCTION vie_app.intake_telegram_update(p_secret TEXT, p_update JSONB) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_hash TEXT;
  v_current TEXT;
  v_previous TEXT;
  v_previous_until TEXT;
  v_id NUMERIC;
  v_inserted INTEGER;
BEGIN
  IF p_secret IS NULL OR char_length(p_secret) NOT BETWEEN 32 AND 256 OR p_secret !~ '^[A-Za-z0-9_-]+$' THEN RETURN 'unauthorized'; END IF;
  v_hash := encode(sha256(convert_to(p_secret, 'UTF8')), 'hex');
  SELECT max(value) FILTER (WHERE key = 'telegram_webhook_secret_sha256'),
         max(value) FILTER (WHERE key = 'telegram_webhook_secret_previous_sha256'),
         max(value) FILTER (WHERE key = 'telegram_webhook_secret_previous_until')
    INTO v_current, v_previous, v_previous_until
    FROM vie_app.runtime_settings;
  -- Fail closed: with no hash stored (NULL) nothing matches.
  IF NOT (COALESCE(v_hash = v_current, false)
          OR COALESCE(v_hash = v_previous AND v_previous_until::timestamptz > now(), false)) THEN
    RETURN 'unauthorized';
  END IF;
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR jsonb_typeof(p_update -> 'update_id') IS DISTINCT FROM 'number'
     OR octet_length(p_update::text) > 65536 THEN
    RETURN 'invalid';
  END IF;
  v_id := (p_update ->> 'update_id')::numeric;
  IF v_id <> trunc(v_id) OR v_id < 0 OR v_id > 9007199254740991 THEN RETURN 'invalid'; END IF;
  INSERT INTO vie_app.telegram_updates (update_id, payload, received_at) VALUES (v_id::bigint, p_update, now())
    ON CONFLICT (update_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN RETURN 'duplicate'; END IF;
  PERFORM vie_app.request_wake('update');
  RETURN 'stored';
END;
$$;

-- Queued work that the web service has not finished: pending updates, due outbox messages and expired leases.
CREATE FUNCTION vie_app.due_work() RETURNS TABLE (updates BIGINT, messages BIGINT)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT (SELECT count(*) FROM vie_app.telegram_updates
           WHERE state = 'pending' OR (state = 'processing' AND locked_until < now())),
         (SELECT count(*) FROM vie_app.bot_messages
           WHERE (state IN ('pending', 'failed') AND not_before <= now()) OR (state = 'sending' AND locked_until < now()));
$$;

-- pg_cron backstop (every minute): wake the web service only while queued work is due. No work, no request.
CREATE FUNCTION vie_app.wake_if_work_due() RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_updates BIGINT;
  v_messages BIGINT;
BEGIN
  SELECT updates, messages INTO v_updates, v_messages FROM vie_app.due_work();
  IF v_updates = 0 AND v_messages = 0 THEN RETURN 'idle'; END IF;
  RETURN CASE WHEN vie_app.request_wake('backstop', 50) THEN 'woken' ELSE 'debounced' END
         || ':updates=' || v_updates || ',messages=' || v_messages;
END;
$$;

-- Retention, run by pg_cron (hourly) whether or not the web service is awake. Same periods as RETENTION_DAYS
-- in packages/product/src/service.ts: processed updates 14 days, idle or revoked sessions 7 days, finished
-- outbox messages 30 days.
CREATE FUNCTION vie_app.retention_prune() RETURNS JSONB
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

-- The only database object the Supabase API can reach: a narrow wrapper for the Edge Function (service_role).
-- anon and authenticated cannot execute it, and service_role still has no access to schemas vie, vie_app or vie_pub.
CREATE OR REPLACE FUNCTION public.spatium_telegram_intake(p_secret TEXT, p_update JSONB) RETURNS TEXT
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT vie_app.intake_telegram_update(p_secret, p_update);
$$;

REVOKE ALL ON FUNCTION vie_app.request_wake(TEXT, INTEGER), vie_app.intake_telegram_update(TEXT, JSONB), vie_app.due_work(),
  vie_app.wake_if_work_due(), vie_app.retention_prune(), public.spatium_telegram_intake(TEXT, JSONB) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.spatium_telegram_intake(TEXT, JSONB) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.spatium_telegram_intake(TEXT, JSONB) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.spatium_telegram_intake(TEXT, JSONB) TO service_role;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    -- The runtime and the operator CLI read the settings, rotate the webhook secret hash and set the wake URL.
    GRANT SELECT, UPDATE ON vie_app.runtime_settings TO vie_product_app;
    GRANT EXECUTE ON FUNCTION vie_app.due_work() TO vie_product_app;
  END IF;
END;
$$;

-- PostgREST (Supabase Data API) picks up the new function.
NOTIFY pgrst, 'reload schema';

INSERT INTO vie.schema_migrations (version) VALUES ('014_spatium_free_tier');
