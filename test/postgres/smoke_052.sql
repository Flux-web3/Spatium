-- Smoke for migration 052 (alert lifecycle and retention). Everything runs in a rolled-back transaction.
\set ON_ERROR_STOP on
BEGIN;
INSERT INTO vie_app.users (user_id, display_name) VALUES ('usr_052052052052052052052052', 'Smoke');
DO $t$
DECLARE
  v_user TEXT := 'usr_052052052052052052052052';
  v_a BIGINT; v_n BIGINT; v_r JSONB; v_refused BOOLEAN; v_before TEXT; v_after TEXT;
  -- everything an erased, delivered, expired or pending record contributes to
  c_market CONSTANT TEXT := $q$SELECT coalesce(string_agg(x::text, ';' ORDER BY x::text), '') FROM (SELECT * FROM vie_app.v_alert_market_counts) x$q$;
  c_user CONSTANT TEXT := $q$SELECT coalesce(string_agg(x::text, ';' ORDER BY x::text), '') FROM (SELECT day, user_id, event, alerts, delivered, skipped, failed, expired + waiting, attempts, delivery_seconds FROM vie_app.v_alert_user_counts) x$q$;
BEGIN
  DELETE FROM vie_app.market_alerts; DELETE FROM vie_app.bot_messages;
  IF (SELECT retention_hours FROM vie_app.alert_lifecycle) <> 24 THEN RAISE EXCEPTION '052: default retention is not 24 hours'; END IF;

  -- Expiry: set on insert for alerts only, extended when a revision re-queues the row.
  INSERT INTO vie_app.market_alerts (kind, source_ref, venue, product_type, symbol, audience, severity, payload)
    VALUES ('volume_surge', 'smoke-052-a', 'binance', 'spot', 'AAAUSDT', 'public', 'critical', '{"windowMinutes": 60}') RETURNING alert_id INTO v_a;
  IF (SELECT expires_at - created_at FROM vie_app.market_alerts WHERE alert_id = v_a) <> interval '24 hours' THEN RAISE EXCEPTION '052: alert expiry is not 24 hours'; END IF;
  UPDATE vie_app.market_alerts SET created_at = created_at - interval '23 hours' WHERE alert_id = v_a;
  UPDATE vie_app.market_alerts SET created_at = now(), fanned_out_at = NULL WHERE alert_id = v_a;
  IF (SELECT expires_at FROM vie_app.market_alerts WHERE alert_id = v_a) <> now() + interval '24 hours' THEN RAISE EXCEPTION '052: a revision did not extend the expiry'; END IF;
  INSERT INTO vie_app.bot_messages (dedupe_key, user_id, chat_id, event, priority, body, state, sent_at, skip_reason, attempts, locked_until, created_at)
    SELECT k, v_user, 1, e, 'high', '{}', s, CASE WHEN s = 'sent' THEN now() - ago + interval '3 seconds' END, CASE WHEN s = 'skipped' THEN r END, 1,
           CASE WHEN s = 'sending' THEN now() + l END, now() - ago
      FROM (VALUES ('m:sent', 'market.volume_surge', 'sent', NULL, NULL::interval, interval '25 hours'), ('m:dead', 'market.volume_surge', 'dead', NULL, NULL, interval '25 hours'),
        ('m:skipped', 'signal.confirmed', 'skipped', 'user turned it off', NULL, interval '25 hours'), ('m:late', 'signal.confirmed', 'skipped', 'expired', NULL, interval '25 hours'),
        ('m:pending', 'report.published', 'pending', NULL, NULL, interval '25 hours'), ('m:sending', 'market.volume_surge', 'sending', NULL, interval '1 minute', interval '25 hours'),
        ('m:crashed', 'market.volume_surge', 'sending', NULL, interval '-1 hour', interval '25 hours'), ('m:young', 'market.volume_surge', 'sent', NULL, NULL, interval '23 hours'),
        ('volume-cap|u|1', 'bot.reply', 'sent', NULL, NULL, interval '25 hours'), ('reply|update:1|0', 'bot.reply', 'sent', NULL, NULL, interval '25 hours'),
        ('access.ended|g', 'access.ended', 'sent', NULL, NULL, interval '25 hours')) x(k, e, s, r, l, ago);
  IF (SELECT count(*) FROM vie_app.bot_messages WHERE expires_at IS NULL) <> 2 THEN RAISE EXCEPTION '052: only the reply and the access notice have no alert expiry'; END IF;
  -- One row from before the migration: no expiry column value, judged by its age.
  UPDATE vie_app.bot_messages SET expires_at = NULL WHERE dedupe_key = 'm:dead';

  -- Market alerts in every state, old and new.
  INSERT INTO vie_app.market_alerts (kind, source_ref, venue, product_type, symbol, audience, severity, payload, created_at, fanned_out_at, recipients)
    VALUES ('volume_surge', 'smoke-052-b', 'bybit', 'spot', 'AAAUSDT', 'public', 'high', '{"windowMinutes": 60}', now() - interval '25 hours', now() - interval '25 hours', 3),
           ('volume_surge', 'smoke-052-c', 'bybit', 'spot', 'AAAUSDT', 'public', 'alert', '{"windowMinutes": 60}', now() - interval '25 hours', now() - interval '25 hours', 0),
           ('volume_surge', 'smoke-052-d', 'bybit', 'spot', 'AAAUSDT', 'public', 'alert', '{"windowMinutes": 60}', now() - interval '25 hours', NULL, NULL),
           ('volume_surge', 'smoke-052-e', 'okx', 'spot', 'AAAUSDT', 'public', 'alert', '{"windowMinutes": 60}', now() - interval '21 minutes', NULL, NULL),
           ('shadow_signal', 'smoke-052-f', 'okx', 'spot', 'AAAUSDT', 'public', 'info', '{}', now() - interval '21 minutes', NULL, NULL);
  UPDATE vie_app.market_alerts SET expires_at = NULL WHERE source_ref = 'smoke-052-c';

  EXECUTE c_market INTO v_before; EXECUTE c_user INTO v_after;
  UPDATE vie_app.alert_lifecycle SET purge_enabled = false;
  v_r := vie_app.alert_purge();
  IF v_r <> '{"closedObsolete": 2, "skipped": "purge_enabled is false"}' OR (SELECT count(*) FROM vie_app.market_alerts) <> 6 THEN RAISE EXCEPTION '052: the stop switch did not hold: %', v_r; END IF;
  UPDATE vie_app.alert_lifecycle SET purge_enabled = true;
  v_r := vie_app.alert_purge();
  IF v_r <> '{"closedObsolete": 0, "deletedAlerts": 3, "deletedEvents": 0, "deletedMessages": 7}' THEN RAISE EXCEPTION '052: purge result %', v_r; END IF;
  IF (SELECT string_agg(dedupe_key, ',' ORDER BY dedupe_key) FROM vie_app.bot_messages) <> 'access.ended|g,m:sending,m:young,reply|update:1|0' THEN
    RAISE EXCEPTION '052: wrong messages kept: %', (SELECT string_agg(dedupe_key, ',' ORDER BY dedupe_key) FROM vie_app.bot_messages);
  END IF;
  -- Counts did not move, although 10 records are gone.
  EXECUTE c_market INTO v_before;
  IF v_before <> (SELECT string_agg(x::text, ';' ORDER BY x::text) FROM (VALUES
       ((now() AT TIME ZONE 'UTC')::date, 'volume_surge', 'binance', 'spot', 'AAAUSDT', 60, 1::bigint, 0::bigint, 1::bigint, 0::bigint, 0::bigint, 0::bigint),
       (((now() - interval '25 hours') AT TIME ZONE 'UTC')::date, 'volume_surge', 'bybit', 'spot', 'AAAUSDT', 60, 3, 1, 0, 1, 1, 3),
       (((now() - interval '21 minutes') AT TIME ZONE 'UTC')::date, 'volume_surge', 'okx', 'spot', 'AAAUSDT', 60, 1, 0, 0, 0, 1, 0),
       (((now() - interval '21 minutes') AT TIME ZONE 'UTC')::date, 'shadow_signal', 'okx', 'spot', 'AAAUSDT', 0, 1, 0, 0, 0, 0, 0)) x) THEN
    RAISE EXCEPTION '052: market counts %', v_before;
  END IF;
  EXECUTE c_user INTO v_before;
  IF v_before <> v_after THEN RAISE EXCEPTION '052: user counts changed: % -> %', v_after, v_before; END IF;
  IF (SELECT (sum(alerts), sum(delivered), sum(skipped), sum(failed), sum(expired), sum(waiting), sum(delivery_seconds))::text FROM vie_app.v_alert_user_counts) <> '(9,3,1,1,3,1,9)' THEN
    RAISE EXCEPTION '052: user totals %', (SELECT (sum(alerts), sum(delivered), sum(skipped), sum(failed), sum(expired), sum(waiting), sum(delivery_seconds))::text FROM vie_app.v_alert_user_counts);
  END IF;
  IF vie_app.alert_purge() <> '{"closedObsolete": 0, "deletedAlerts": 0, "deletedEvents": 0, "deletedMessages": 0}' THEN RAISE EXCEPTION '052: a second purge found work'; END IF;

  -- Retention is a setting; it applies to stored rows and is bounded.
  PERFORM vie_app.alert_set_retention(48, 'smoke');
  IF (SELECT expires_at - created_at FROM vie_app.market_alerts WHERE alert_id = v_a) <> interval '48 hours' THEN RAISE EXCEPTION '052: retention change not applied'; END IF;
  PERFORM vie_app.alert_set_retention(2, 'smoke');
  v_r := vie_app.alert_purge();
  IF v_r->>'deletedMessages' <> '1' THEN RAISE EXCEPTION '052: shorter retention did not apply: %', v_r; END IF;
  FOR v_n IN SELECT unnest(ARRAY[0, 1, 169]) LOOP
    v_refused := false;
    BEGIN PERFORM vie_app.alert_set_retention(v_n::int, 'smoke'); EXCEPTION WHEN SQLSTATE '22023' THEN v_refused := true; END;
    IF NOT v_refused THEN RAISE EXCEPTION '052: retention % accepted', v_n; END IF;
  END LOOP;

  -- Counts are permanent.
  FOREACH v_before IN ARRAY ARRAY['UPDATE vie_app.alert_market_stats SET alerts = alerts - 1', 'UPDATE vie_app.alert_user_stats SET delivered = 0 WHERE delivered > 0',
      'UPDATE vie_app.alert_market_stats SET symbol = ''X''', 'UPDATE vie_app.alert_market_stats SET window_minutes = window_minutes + 1',
      'DELETE FROM vie_app.alert_market_stats', 'DELETE FROM vie_app.alert_user_stats', 'TRUNCATE vie_app.alert_market_stats', 'TRUNCATE vie_app.alert_user_stats'] LOOP
    v_refused := false;
    BEGIN EXECUTE v_before; EXCEPTION WHEN SQLSTATE '55000' THEN v_refused := true; END;
    IF NOT v_refused THEN RAISE EXCEPTION '052: accepted: %', v_before; END IF;
  END LOOP;

  -- Expired work does not wake the service; the hourly job purges too.
  INSERT INTO vie_app.bot_messages (dedupe_key, user_id, chat_id, event, priority, body, created_at) VALUES ('m:old2', v_user, 1, 'market.volume_surge', 'high', '{}', now() - interval '3 days');
  IF (SELECT messages FROM vie_app.due_work()) <> 0 THEN RAISE EXCEPTION '052: an expired message counts as due work'; END IF;
  PERFORM vie_app.retention_prune();
  IF EXISTS (SELECT 1 FROM vie_app.bot_messages WHERE dedupe_key = 'm:old2') THEN RAISE EXCEPTION '052: retention_prune did not purge'; END IF;

  -- No payload, chat or text column in the permanent tables.
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'vie_app' AND table_name IN ('alert_market_stats', 'alert_user_stats')
               AND (data_type IN ('jsonb', 'json') OR column_name IN ('chat_id', 'body', 'payload'))) THEN RAISE EXCEPTION '052: statistics hold payload data'; END IF;
  IF NOT (SELECT previous_release_compatible FROM vie.schema_migration_compatibility WHERE version = '052_alert_lifecycle_retention') THEN RAISE EXCEPTION '052: compatibility not declared'; END IF;
END
$t$;

-- The web service's role: its own deletes (erasure, retention) are counted; it can neither purge nor lower a count.
INSERT INTO vie_app.bot_messages (dedupe_key, user_id, chat_id, event, priority, body) VALUES ('m:erase', 'usr_052052052052052052052052', 1, 'signal.stopped', 'high', '{}');
DO $r$
DECLARE v_refused BOOLEAN; v_sql TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN RETURN; END IF;
  SET LOCAL ROLE vie_product_app;
  INSERT INTO vie_app.bot_messages (dedupe_key, user_id, chat_id, event, priority, body) VALUES ('m:erase2', 'usr_052052052052052052052052', 1, 'signal.stopped', 'high', '{}');
  DELETE FROM vie_app.bot_messages WHERE dedupe_key LIKE 'm:erase%';
  IF (SELECT expired FROM vie_app.alert_user_stats WHERE event = 'signal.stopped') <> 2 THEN RAISE EXCEPTION '052: a delete by the product role was not counted'; END IF;
  PERFORM vie_app.alert_set_retention(24, 'smoke-role');
  FOREACH v_sql IN ARRAY ARRAY['SELECT vie_app.alert_purge()', 'DELETE FROM vie_app.market_alerts', 'DELETE FROM vie_app.alert_user_stats', 'UPDATE vie_app.alert_market_stats SET alerts = alerts + 1',
      'TRUNCATE vie_app.alert_user_stats', 'UPDATE vie_app.alert_lifecycle SET last_purge_at = now()',
      'DELETE FROM vie.volume_surge_events', 'DELETE FROM vie.liquidity_assessments', 'DELETE FROM vie.fi_surge_investigations', 'DELETE FROM vie.fi_surge_investigation_events', 'UPDATE vie.surge_event_stats SET events = events + 1', 'SELECT vie.surge_event_purge(now(), 1)'] LOOP
    v_refused := false;
    BEGIN EXECUTE v_sql; EXCEPTION WHEN insufficient_privilege THEN v_refused := true; END;
    IF NOT v_refused THEN RAISE EXCEPTION '052: the product role may: %', v_sql; END IF;
  END LOOP;
  PERFORM count(*) FROM vie_app.v_surge_event_counts;
  RESET ROLE;
  IF has_table_privilege('public', 'vie.surge_event_stats', 'SELECT') OR has_table_privilege('public', 'vie_app.v_surge_event_counts', 'SELECT')
     OR has_function_privilege('public', 'vie.surge_event_purge(timestamptz, integer)', 'EXECUTE') THEN RAISE EXCEPTION '052: PUBLIC has access to surge counts'; END IF;
  IF (SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema = 'vie' AND table_name = 'surge_event_stats')
     <> 'day,venue,product_type,symbol,rule_id,events,high,critical,tier_a,tier_b,tier_c,unverified,qualified,investigations,potential_catalysts' THEN RAISE EXCEPTION '052: surge_event_stats holds more than counts'; END IF;
  IF has_table_privilege('public', 'vie_app.alert_market_stats', 'SELECT') OR has_table_privilege('public', 'vie_app.v_alert_user_counts', 'SELECT') THEN RAISE EXCEPTION '052: PUBLIC can read alert statistics'; END IF;
END
$r$;
ROLLBACK;
