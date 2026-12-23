-- 052: temporary alert records, permanent alert counts (docs/ALERT-LIFECYCLE.md).
-- destructive-reviewed: deletes nothing at apply time. DELETE appears only inside vie_app.alert_purge and vie.surge_event_purge, which remove individual alert records past their retention (default 24 hours, owner requirement of 23 Dec 2026) while the statistics triggers below count them in the same transaction. Rows being fanned out or sent are skipped.
--
-- An individual alert is stored in up to five places:
--   * vie.volume_surge_events and vie.liquidity_assessments: the detected event and its order-book assessment,
--   * vie_app.market_alerts: the scanner's queue entry for that event, and
--   * vie_app.bot_messages: the message that carries it to one user (vie_app.is_alert_message), and
--   * vie.fi_surge_investigations with its cited events (043): the fundamentals context found for that one event. It
--     repeats the event's market, window and multiple, and its foreign key would keep the event itself forever.
-- The first two and the last were kept forever, the others for 30 days (never-fanned-out queue rows: forever). They are needed
-- only while the alert can still be assessed, sent, retried, corrected or quoted in a follow-up, so they now expire.
--
-- What stays forever is a count, never a payload:
--   vie_app.alert_market_stats  per UTC day, kind, venue, product, symbol and window
--   vie_app.alert_user_stats    per UTC day, user and event
--   vie.surge_event_stats       per UTC day, venue, product, symbol and rule: detections, liquidity results, investigations
-- A row is counted by an AFTER DELETE trigger, in the transaction that deletes it, whichever code path deletes it.
-- It is therefore either still stored or counted: never both, never neither. The v_alert_*_counts views add the two.
--
-- Account notices (access, payments) and ordinary bot replies are not alerts: their dedupe keys must outlive a day
-- (an "access ends soon" notice is re-evaluated for three days), so they keep the 30-day rule of 014/015.
--
-- Deleting a detected event must not make the scanner announce it again. Two things did depend on the stored row:
--   * the rule cooldown (up to 7 days) looked for an earlier event: it now also reads a timestamp per market and rule;
--   * an event without an assessment is queued as a new alert: both rows therefore go in one transaction, and a
--     deferred constraint refuses to commit an assessment's deletion while its event is still there.
-- An investigation goes in the same transaction as its event and assessment, never before them. The fundamentals
-- sources it cites (fi_events, fi_event_versions, fi_source_observations) are not alert records and stay.
--
-- Compatible with the previous release: columns are added with triggers that fill them, nothing is removed.

DO $pre$
BEGIN
  IF to_regclass('vie.schema_migration_compatibility') IS NULL THEN RAISE EXCEPTION '052 requires 051 (schema_migration_compatibility)'; END IF;
  IF to_regclass('vie_app.market_alerts') IS NULL OR to_regclass('vie_app.bot_messages') IS NULL THEN RAISE EXCEPTION '052 requires vie_app.market_alerts and vie_app.bot_messages'; END IF;
END
$pre$;
-- All locks at once, in the order the scanner and the delivery worker take them, so neither can deadlock with this.
LOCK TABLE vie.scan_surge_rule_state, vie.volume_surge_events, vie.liquidity_assessments, vie.fi_surge_investigations, vie.fi_surge_investigation_events,
  vie_app.market_alerts, vie_app.bot_messages IN ACCESS EXCLUSIVE MODE;

-- ---------------------------------------------------------------------------
-- Settings: one row. Change it with vie_app.alert_set_retention(hours, actor); no deploy needed.
-- ---------------------------------------------------------------------------
-- Lower bound 2 hours: the scanner may re-publish an event for up to one hour (shadow signals) and revise one for
-- about 35 minutes (liquidity), and both rely on the stored row for deduplication. Upper bound 7 days: an alert
-- record is temporary.
CREATE TABLE vie_app.alert_lifecycle (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  retention_hours INTEGER NOT NULL DEFAULT 24 CHECK (retention_hours BETWEEN 2 AND 168),
  purge_enabled BOOLEAN NOT NULL DEFAULT true, -- the owner's stop switch: false pauses deletion, nothing else
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT NOT NULL DEFAULT 'migration:052' CHECK (char_length(updated_by) BETWEEN 1 AND 100),
  last_purge_at TIMESTAMPTZ,
  last_purge JSONB
);
INSERT INTO vie_app.alert_lifecycle DEFAULT VALUES;
COMMENT ON TABLE vie_app.alert_lifecycle IS 'Retention of individual alert records (hours) and the result of the last purge (052).';

-- Which outbox rows are alerts. IMMUTABLE: used in partial indexes.
CREATE FUNCTION vie_app.is_alert_message(p_event TEXT, p_dedupe_key TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_event = 'market.volume_surge' OR p_event LIKE 'signal.%' OR p_event = 'report.published'
      OR (p_event = 'bot.reply' AND (p_dedupe_key LIKE 'volume-cap|%' OR p_dedupe_key LIKE 'volume-digest|%'));
$$;

-- ---------------------------------------------------------------------------
-- Expiry
-- ---------------------------------------------------------------------------
-- NULL on an alert row means it was created before 052: its age decides. No row is rewritten here.
ALTER TABLE vie_app.market_alerts ADD COLUMN expires_at TIMESTAMPTZ;
ALTER TABLE vie_app.bot_messages ADD COLUMN expires_at TIMESTAMPTZ;

CREATE FUNCTION vie_app.alert_set_expiry() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.expires_at := NEW.created_at
    + make_interval(hours => COALESCE((SELECT retention_hours FROM vie_app.alert_lifecycle), 24));
  RETURN NEW;
END;
$$;
-- UPDATE OF created_at: a liquidity revision re-queues the same row with a new created_at (026-035).
CREATE TRIGGER market_alerts_set_expiry BEFORE INSERT OR UPDATE OF created_at ON vie_app.market_alerts
  FOR EACH ROW EXECUTE FUNCTION vie_app.alert_set_expiry();
CREATE TRIGGER bot_messages_set_expiry BEFORE INSERT ON vie_app.bot_messages
  FOR EACH ROW WHEN (vie_app.is_alert_message(NEW.event, NEW.dedupe_key)) EXECUTE FUNCTION vie_app.alert_set_expiry();

CREATE INDEX market_alerts_expiry_idx ON vie_app.market_alerts (expires_at);
CREATE INDEX bot_messages_expiry_idx ON vie_app.bot_messages (expires_at) WHERE expires_at IS NOT NULL;
-- Rows from before 052; both indexes empty themselves within a day and then cost nothing.
CREATE INDEX market_alerts_legacy_expiry_idx ON vie_app.market_alerts (created_at) WHERE expires_at IS NULL;
CREATE INDEX bot_messages_legacy_expiry_idx ON vie_app.bot_messages (created_at)
  WHERE expires_at IS NULL AND vie_app.is_alert_message(event, dedupe_key);
-- Claims also look for expired leases; without this every idle poll read the whole outbox.
CREATE INDEX bot_messages_lease_idx ON vie_app.bot_messages (locked_until) WHERE state = 'sending';

-- ---------------------------------------------------------------------------
-- Permanent counts
-- ---------------------------------------------------------------------------
CREATE TABLE vie_app.alert_market_stats (
  day DATE NOT NULL,
  kind TEXT NOT NULL,
  venue TEXT NOT NULL,
  product_type TEXT NOT NULL,
  symbol TEXT NOT NULL,
  window_minutes INTEGER NOT NULL,          -- 0: the alert has no scanner window
  alerts BIGINT NOT NULL CHECK (alerts > 0),
  high BIGINT NOT NULL CHECK (high >= 0),
  critical BIGINT NOT NULL CHECK (critical >= 0),
  reached BIGINT NOT NULL CHECK (reached >= 0),       -- queued for at least one user
  expired BIGINT NOT NULL CHECK (expired >= 0),       -- too old before it could be queued
  recipients BIGINT NOT NULL CHECK (recipients >= 0), -- messages queued
  PRIMARY KEY (day, kind, venue, product_type, symbol, window_minutes)
);
CREATE INDEX alert_market_stats_symbol_idx ON vie_app.alert_market_stats (symbol, day);
CREATE TABLE vie_app.alert_user_stats (
  day DATE NOT NULL,
  user_id TEXT NOT NULL,                    -- the pseudonymous account id; no name, chat or text
  event TEXT NOT NULL,
  alerts BIGINT NOT NULL CHECK (alerts > 0),
  delivered BIGINT NOT NULL CHECK (delivered >= 0),
  skipped BIGINT NOT NULL CHECK (skipped >= 0),
  failed BIGINT NOT NULL CHECK (failed >= 0),         -- gave up after the retry limit
  expired BIGINT NOT NULL CHECK (expired >= 0),       -- waited too long, or still undelivered when removed
  attempts BIGINT NOT NULL CHECK (attempts >= 0),
  delivery_seconds BIGINT NOT NULL CHECK (delivery_seconds >= 0), -- sum over delivered; divide by delivered for the mean
  PRIMARY KEY (day, user_id, event)
);
CREATE INDEX alert_user_stats_user_idx ON vie_app.alert_user_stats (user_id, day);
COMMENT ON TABLE vie_app.alert_market_stats IS 'Permanent alert counts per market. Holds only alerts whose record was deleted; read vie_app.v_alert_market_counts for totals (052).';
COMMENT ON TABLE vie_app.alert_user_stats IS 'Permanent alert delivery counts per user. Holds only messages that were deleted; read vie_app.v_alert_user_counts for totals (052).';

-- Counts only grow. A decrease, a re-keyed row or a deletion is refused, for every role.
CREATE FUNCTION vie_app.alert_stats_guard() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION '%: alert statistics are permanent', TG_TABLE_NAME USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_each(to_jsonb(OLD)) o JOIN jsonb_each(to_jsonb(NEW)) n USING (key)
              WHERE CASE WHEN jsonb_typeof(o.value) = 'number' AND o.key <> 'window_minutes'
                         THEN (n.value #>> '{}')::numeric < (o.value #>> '{}')::numeric
                         ELSE n.value IS DISTINCT FROM o.value END) THEN
    RAISE EXCEPTION '%: alert statistics can only increase', TG_TABLE_NAME USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER alert_market_stats_permanent BEFORE UPDATE OR DELETE ON vie_app.alert_market_stats FOR EACH ROW EXECUTE FUNCTION vie_app.alert_stats_guard();
CREATE TRIGGER alert_user_stats_permanent BEFORE UPDATE OR DELETE ON vie_app.alert_user_stats FOR EACH ROW EXECUTE FUNCTION vie_app.alert_stats_guard();
CREATE TRIGGER alert_market_stats_no_truncate BEFORE TRUNCATE ON vie_app.alert_market_stats FOR EACH STATEMENT EXECUTE FUNCTION vie_app.alert_stats_guard();
CREATE TRIGGER alert_user_stats_no_truncate BEFORE TRUNCATE ON vie_app.alert_user_stats FOR EACH STATEMENT EXECUTE FUNCTION vie_app.alert_stats_guard();

-- How old a queued alert may be and still be sent. The same limits as MARKET_ALERT_MAX_AGE_MS in
-- packages/product/src/service.ts (an integration test compares them).
CREATE FUNCTION vie_app.market_alert_max_age(p_kind TEXT) RETURNS INTERVAL
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE p_kind WHEN 'volume_surge' THEN interval '20 minutes' ELSE interval '20 hours' END;
$$;

CREATE FUNCTION vie_app.count_deleted_market_alerts() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO vie_app.alert_market_stats AS s
    (day, kind, venue, product_type, symbol, window_minutes, alerts, high, critical, reached, expired, recipients)
  SELECT (g.created_at AT TIME ZONE 'UTC')::date, g.kind, g.venue, g.product_type, g.symbol,
         CASE WHEN g.payload->>'windowMinutes' ~ '^[0-9]{1,6}$' THEN (g.payload->>'windowMinutes')::integer ELSE 0 END,
         count(*), count(*) FILTER (WHERE g.severity = 'high'), count(*) FILTER (WHERE g.severity = 'critical'),
         count(*) FILTER (WHERE g.recipients > 0),
         count(*) FILTER (WHERE COALESCE(g.recipients, 0) = 0
                            AND (g.fanned_out_at IS NULL OR g.fanned_out_at - g.created_at > vie_app.market_alert_max_age(g.kind))),
         COALESCE(sum(g.recipients), 0)
    FROM gone g GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1, 2, 3, 4, 5, 6
  ON CONFLICT (day, kind, venue, product_type, symbol, window_minutes) DO UPDATE
    SET alerts = s.alerts + EXCLUDED.alerts, high = s.high + EXCLUDED.high, critical = s.critical + EXCLUDED.critical,
        reached = s.reached + EXCLUDED.reached, expired = s.expired + EXCLUDED.expired, recipients = s.recipients + EXCLUDED.recipients;
  RETURN NULL;
END;
$$;
CREATE TRIGGER market_alerts_count_deleted AFTER DELETE ON vie_app.market_alerts
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION vie_app.count_deleted_market_alerts();

CREATE FUNCTION vie_app.count_deleted_alert_messages() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO vie_app.alert_user_stats AS s
    (day, user_id, event, alerts, delivered, skipped, failed, expired, attempts, delivery_seconds)
  SELECT (g.created_at AT TIME ZONE 'UTC')::date, COALESCE(g.user_id, 'unknown'),
         CASE WHEN g.event = 'bot.reply' THEN split_part(g.dedupe_key, '|', 1) ELSE g.event END,
         count(*), count(*) FILTER (WHERE g.state = 'sent'), count(*) FILTER (WHERE g.state = 'skipped' AND g.skip_reason IS DISTINCT FROM 'expired'),
         count(*) FILTER (WHERE g.state = 'dead'),
         count(*) FILTER (WHERE g.state IN ('pending', 'failed', 'sending') OR (g.state = 'skipped' AND g.skip_reason IS NOT DISTINCT FROM 'expired')),
         sum(g.attempts), COALESCE(sum(GREATEST(0, extract(epoch FROM g.sent_at - g.created_at))) FILTER (WHERE g.state = 'sent'), 0)::bigint
    FROM gone g WHERE vie_app.is_alert_message(g.event, g.dedupe_key)
   GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
  ON CONFLICT (day, user_id, event) DO UPDATE
    SET alerts = s.alerts + EXCLUDED.alerts, delivered = s.delivered + EXCLUDED.delivered, skipped = s.skipped + EXCLUDED.skipped,
        failed = s.failed + EXCLUDED.failed, expired = s.expired + EXCLUDED.expired, attempts = s.attempts + EXCLUDED.attempts,
        delivery_seconds = s.delivery_seconds + EXCLUDED.delivery_seconds;
  RETURN NULL;
END;
$$;
CREATE TRIGGER bot_messages_count_deleted AFTER DELETE ON vie_app.bot_messages
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION vie_app.count_deleted_alert_messages();

-- Totals: deleted records (counted) plus stored records (counted now). Unchanged by a purge.
CREATE VIEW vie_app.v_alert_market_counts WITH (security_invoker = true) AS
  SELECT day, kind, venue, product_type, symbol, window_minutes, sum(alerts)::bigint AS alerts, sum(high)::bigint AS high,
         sum(critical)::bigint AS critical, sum(reached)::bigint AS reached, sum(expired)::bigint AS expired, sum(recipients)::bigint AS recipients
    FROM (SELECT * FROM vie_app.alert_market_stats
          UNION ALL
          SELECT (g.created_at AT TIME ZONE 'UTC')::date, g.kind, g.venue, g.product_type, g.symbol,
                 CASE WHEN g.payload->>'windowMinutes' ~ '^[0-9]{1,6}$' THEN (g.payload->>'windowMinutes')::integer ELSE 0 END,
                 1, (g.severity = 'high')::int, (g.severity = 'critical')::int, (COALESCE(g.recipients, 0) > 0)::int,
                 (COALESCE(g.recipients, 0) = 0 AND COALESCE(g.fanned_out_at, now()) - g.created_at > vie_app.market_alert_max_age(g.kind))::int,
                 COALESCE(g.recipients, 0)
            FROM vie_app.market_alerts g) x
   GROUP BY 1, 2, 3, 4, 5, 6;
CREATE VIEW vie_app.v_alert_user_counts WITH (security_invoker = true) AS
  SELECT day, user_id, event, sum(alerts)::bigint AS alerts, sum(delivered)::bigint AS delivered, sum(skipped)::bigint AS skipped,
         sum(failed)::bigint AS failed, sum(expired)::bigint AS expired, sum(waiting)::bigint AS waiting, sum(attempts)::bigint AS attempts,
         sum(delivery_seconds)::bigint AS delivery_seconds
    FROM (SELECT day, user_id, event, alerts, delivered, skipped, failed, expired, 0 AS waiting, attempts, delivery_seconds FROM vie_app.alert_user_stats
          UNION ALL
          SELECT (g.created_at AT TIME ZONE 'UTC')::date, COALESCE(g.user_id, 'unknown'),
                 CASE WHEN g.event = 'bot.reply' THEN split_part(g.dedupe_key, '|', 1) ELSE g.event END,
                 1, (g.state = 'sent')::int, (g.state = 'skipped' AND g.skip_reason IS DISTINCT FROM 'expired')::int, (g.state = 'dead')::int,
                 (g.state = 'skipped' AND g.skip_reason IS NOT DISTINCT FROM 'expired')::int,
                 (g.state IN ('pending', 'failed', 'sending'))::int, g.attempts,
                 CASE WHEN g.state = 'sent' THEN GREATEST(0, extract(epoch FROM g.sent_at - g.created_at))::bigint ELSE 0 END
            FROM vie_app.bot_messages g WHERE vie_app.is_alert_message(g.event, g.dedupe_key)) x
   GROUP BY 1, 2, 3;

-- ---------------------------------------------------------------------------
-- Detected surges and their liquidity assessments
-- ---------------------------------------------------------------------------
CREATE TABLE vie.surge_event_stats (
  day DATE NOT NULL,
  venue TEXT NOT NULL,
  product_type TEXT NOT NULL,
  symbol TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  events BIGINT NOT NULL CHECK (events >= 0),
  high BIGINT NOT NULL CHECK (high >= 0),
  critical BIGINT NOT NULL CHECK (critical >= 0),
  tier_a BIGINT NOT NULL CHECK (tier_a >= 0),
  tier_b BIGINT NOT NULL CHECK (tier_b >= 0),
  tier_c BIGINT NOT NULL CHECK (tier_c >= 0),
  unverified BIGINT NOT NULL CHECK (unverified >= 0),  -- no usable order book
  qualified BIGINT NOT NULL CHECK (qualified >= 0),
  investigations BIGINT NOT NULL DEFAULT 0 CHECK (investigations >= 0),           -- fundamentals investigations of these events
  potential_catalysts BIGINT NOT NULL DEFAULT 0 CHECK (potential_catalysts >= 0), -- of those, with a potential catalyst
  PRIMARY KEY (day, venue, product_type, symbol, rule_id)
);
COMMENT ON TABLE vie.surge_event_stats IS 'Permanent counts of detected surges and their liquidity results. Holds only deleted events; read vie_app.v_surge_event_counts for totals (052).';
CREATE TRIGGER surge_event_stats_permanent BEFORE UPDATE OR DELETE ON vie.surge_event_stats FOR EACH ROW EXECUTE FUNCTION vie_app.alert_stats_guard();
CREATE TRIGGER surge_event_stats_no_truncate BEFORE TRUNCATE ON vie.surge_event_stats FOR EACH STATEMENT EXECUTE FUNCTION vie_app.alert_stats_guard();

-- The cooldown's memory: when each rule last fired per market. The trigger is created before the backfill: it waits
-- for a running scan and holds back the next one, so no event can fall between the two.
ALTER TABLE vie.scan_surge_rule_state ADD COLUMN last_surge_window_end TIMESTAMPTZ;
CREATE FUNCTION vie.surge_event_remember() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE vie.scan_surge_rule_state SET last_surge_window_end = GREATEST(last_surge_window_end, NEW.window_end)
   WHERE market_id = NEW.market_id AND rule_id = NEW.rule_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER volume_surge_events_remember AFTER INSERT ON vie.volume_surge_events
  FOR EACH ROW EXECUTE FUNCTION vie.surge_event_remember();
UPDATE vie.scan_surge_rule_state s SET last_surge_window_end = e.w
  FROM (SELECT market_id, rule_id, max(window_end) AS w FROM vie.volume_surge_events GROUP BY 1, 2) e
 WHERE e.market_id = s.market_id AND e.rule_id = s.rule_id;

-- vie.scan_detect (028) with one more line in its cooldown check; nothing else changes. Edited in place, so the rest
-- of the function is exactly what is installed. Refuses if the expected text is not there exactly once.
DO $detect$
DECLARE
  v_def TEXT := pg_get_functiondef('vie.scan_detect(integer, timestamptz)'::regprocedure);
  c_old CONSTANT TEXT := 'ELSIF EXISTS (
      SELECT 1 FROM vie.volume_surge_events e WHERE';
  c_new CONSTANT TEXT := 'ELSIF EXISTS (
      SELECT 1 FROM vie.scan_surge_rule_state c WHERE c.market_id=p_market_id AND c.rule_id=r.rule_id
        AND c.last_surge_window_end>v_window_end-make_interval(mins=>r.cooldown_minutes)
      UNION ALL
      SELECT 1 FROM vie.volume_surge_events e WHERE';
BEGIN
  IF (length(v_def) - length(replace(v_def, c_old, ''))) <> length(c_old) THEN RAISE EXCEPTION '052: vie.scan_detect is not the version of migration 028'; END IF;
  EXECUTE replace(v_def, c_old, c_new);
END
$detect$;

-- Events stay immutable. Only their removal at the end of the retention period (at least 2 hours) is new.
CREATE FUNCTION vie.surge_event_guard() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.detected_at <= now() - interval '2 hours' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Rows in vie.volume_surge_events are append-only until their retention period is over' USING ERRCODE = '55000';
END;
$$;
DROP TRIGGER volume_surge_events_append_only ON vie.volume_surge_events;
CREATE TRIGGER volume_surge_events_append_only BEFORE UPDATE OR DELETE ON vie.volume_surge_events
  FOR EACH ROW EXECUTE FUNCTION vie.surge_event_guard();
CREATE INDEX volume_surge_events_detected_idx ON vie.volume_surge_events (detected_at);

CREATE FUNCTION vie.surge_assessment_guard() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM vie.volume_surge_events WHERE event_id = OLD.event_id)
     AND NOT EXISTS (SELECT 1 FROM vie.liquidity_assessments WHERE event_id = OLD.event_id) THEN
    RAISE EXCEPTION 'a liquidity assessment is deleted only together with its surge event' USING ERRCODE = '55000';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER liquidity_assessments_with_event AFTER DELETE ON vie.liquidity_assessments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vie.surge_assessment_guard();

CREATE FUNCTION vie.count_deleted_surge_events() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO vie.surge_event_stats AS s (day, venue, product_type, symbol, rule_id, events, high, critical, tier_a, tier_b, tier_c, unverified, qualified)
  SELECT (g.detected_at AT TIME ZONE 'UTC')::date, g.venue, g.product_type, g.symbol, g.rule_id,
         count(*), count(*) FILTER (WHERE g.severity = 'high'), count(*) FILTER (WHERE g.severity = 'critical'), 0, 0, 0, 0, 0
    FROM gone g GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5
  ON CONFLICT (day, venue, product_type, symbol, rule_id) DO UPDATE
    SET events = s.events + EXCLUDED.events, high = s.high + EXCLUDED.high, critical = s.critical + EXCLUDED.critical;
  RETURN NULL;
END;
$$;
CREATE TRIGGER volume_surge_events_count_deleted AFTER DELETE ON vie.volume_surge_events
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION vie.count_deleted_surge_events();
-- The event is still there when its assessment goes (foreign key), and says which day and rule to count it under.
CREATE FUNCTION vie.count_deleted_assessments() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO vie.surge_event_stats AS s (day, venue, product_type, symbol, rule_id, events, high, critical, tier_a, tier_b, tier_c, unverified, qualified)
  SELECT (e.detected_at AT TIME ZONE 'UTC')::date, e.venue, e.product_type, e.symbol, e.rule_id, 0, 0, 0,
         count(*) FILTER (WHERE g.liquidity_tier = 'A'), count(*) FILTER (WHERE g.liquidity_tier = 'B'), count(*) FILTER (WHERE g.liquidity_tier = 'C'),
         count(*) FILTER (WHERE g.assessment_status = 'unverified'), count(*) FILTER (WHERE g.tradeability_status = 'qualified')
    FROM gone g JOIN vie.volume_surge_events e USING (event_id) GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5
  ON CONFLICT (day, venue, product_type, symbol, rule_id) DO UPDATE
    SET tier_a = s.tier_a + EXCLUDED.tier_a, tier_b = s.tier_b + EXCLUDED.tier_b, tier_c = s.tier_c + EXCLUDED.tier_c,
        unverified = s.unverified + EXCLUDED.unverified, qualified = s.qualified + EXCLUDED.qualified;
  RETURN NULL;
END;
$$;
CREATE TRIGGER liquidity_assessments_count_deleted AFTER DELETE ON vie.liquidity_assessments
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION vie.count_deleted_assessments();

-- Fundamentals investigations: still append-only while the event is current, then removed with it.
CREATE FUNCTION vie.surge_investigation_guard() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_detected TIMESTAMPTZ;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME = 'fi_surge_investigations' THEN
      SELECT e.detected_at INTO v_detected FROM vie.volume_surge_events e WHERE e.event_id = OLD.surge_event_id;
    ELSE
      SELECT e.detected_at INTO v_detected FROM vie.fi_surge_investigations i JOIN vie.volume_surge_events e ON e.event_id = i.surge_event_id
       WHERE i.investigation_id = OLD.investigation_id;
    END IF;
    IF v_detected <= now() - interval '2 hours' THEN RETURN OLD; END IF;
  END IF;
  RAISE EXCEPTION 'Rows in vie.% are append-only until the retention period of their surge event is over', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
DROP TRIGGER fi_surge_investigations_append_only ON vie.fi_surge_investigations;
DROP TRIGGER fi_surge_investigation_events_append_only ON vie.fi_surge_investigation_events;
CREATE TRIGGER fi_surge_investigations_append_only BEFORE UPDATE OR DELETE ON vie.fi_surge_investigations
  FOR EACH ROW EXECUTE FUNCTION vie.surge_investigation_guard();
CREATE TRIGGER fi_surge_investigation_events_append_only BEFORE UPDATE OR DELETE ON vie.fi_surge_investigation_events
  FOR EACH ROW EXECUTE FUNCTION vie.surge_investigation_guard();
-- Checked at the end of the purge: no part of the evidence can be removed while the event it belongs to is still there.
CREATE FUNCTION vie.surge_investigation_with_event() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_orphan BOOLEAN;
BEGIN
  IF TG_TABLE_NAME = 'fi_surge_investigations' THEN
    v_orphan := EXISTS (SELECT 1 FROM vie.volume_surge_events WHERE event_id = OLD.surge_event_id);
  ELSE
    v_orphan := EXISTS (SELECT 1 FROM vie.fi_surge_investigations WHERE investigation_id = OLD.investigation_id);
  END IF;
  IF v_orphan THEN RAISE EXCEPTION 'an investigation is deleted only together with its surge event' USING ERRCODE = '55000'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER fi_surge_investigations_with_event AFTER DELETE ON vie.fi_surge_investigations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vie.surge_investigation_with_event();
CREATE CONSTRAINT TRIGGER fi_surge_investigation_events_with_event AFTER DELETE ON vie.fi_surge_investigation_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vie.surge_investigation_with_event();
CREATE FUNCTION vie.count_deleted_investigations() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO vie.surge_event_stats AS s (day, venue, product_type, symbol, rule_id, events, high, critical, tier_a, tier_b, tier_c, unverified, qualified, investigations, potential_catalysts)
  SELECT (e.detected_at AT TIME ZONE 'UTC')::date, e.venue, e.product_type, e.symbol, e.rule_id, 0, 0, 0, 0, 0, 0, 0, 0,
         count(*), count(*) FILTER (WHERE g.potential_catalyst_count > 0)
    FROM gone g JOIN vie.volume_surge_events e ON e.event_id = g.surge_event_id GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5
  ON CONFLICT (day, venue, product_type, symbol, rule_id) DO UPDATE
    SET investigations = s.investigations + EXCLUDED.investigations, potential_catalysts = s.potential_catalysts + EXCLUDED.potential_catalysts;
  RETURN NULL;
END;
$$;
CREATE TRIGGER fi_surge_investigations_count_deleted AFTER DELETE ON vie.fi_surge_investigations
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION vie.count_deleted_investigations();

CREATE VIEW vie_app.v_surge_event_counts AS
  SELECT day, venue, product_type, symbol, rule_id, sum(events)::bigint AS events, sum(high)::bigint AS high, sum(critical)::bigint AS critical,
         sum(tier_a)::bigint AS tier_a, sum(tier_b)::bigint AS tier_b, sum(tier_c)::bigint AS tier_c,
         sum(unverified)::bigint AS unverified, sum(qualified)::bigint AS qualified,
         sum(investigations)::bigint AS investigations, sum(potential_catalysts)::bigint AS potential_catalysts
    FROM (SELECT * FROM vie.surge_event_stats
          UNION ALL
          SELECT (e.detected_at AT TIME ZONE 'UTC')::date, e.venue, e.product_type, e.symbol, e.rule_id, 1, (e.severity = 'high')::int, (e.severity = 'critical')::int,
                 COALESCE(a.liquidity_tier = 'A', false)::int, COALESCE(a.liquidity_tier = 'B', false)::int, COALESCE(a.liquidity_tier = 'C', false)::int,
                 COALESCE(a.assessment_status = 'unverified', false)::int, COALESCE(a.tradeability_status = 'qualified', false)::int, i.n, i.catalysts
            FROM vie.volume_surge_events e LEFT JOIN vie.liquidity_assessments a USING (event_id)
           CROSS JOIN LATERAL (SELECT count(*) AS n, count(*) FILTER (WHERE v.potential_catalyst_count > 0) AS catalysts
                                 FROM vie.fi_surge_investigations v WHERE v.surge_event_id = e.event_id) i) x
   GROUP BY 1, 2, 3, 4, 5;

-- Delete events detected before the cutoff, with their assessments and investigations. An event that is in use (its row
-- or its assessment is locked, an investigation of it is being written, or an order-book request is open) waits for the
-- next run. The scanner settles a request within minutes; one left for an hour is abandoned and cannot keep an event.
CREATE FUNCTION vie.surge_event_purge(p_cutoff TIMESTAMPTZ, p_limit INTEGER) RETURNS INTEGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_ids UUID[]; v_n INTEGER;
BEGIN
  v_ids := ARRAY(SELECT e.event_id FROM vie.volume_surge_events e
                  WHERE e.detected_at <= p_cutoff
                    AND NOT EXISTS (SELECT 1 FROM vie.liquidity_orderbook_requests r WHERE r.event_id = e.event_id AND r.requested_at > now() - interval '1 hour')
                  ORDER BY e.detected_at LIMIT p_limit FOR UPDATE OF e SKIP LOCKED);
  v_ids := ARRAY(SELECT x FROM unnest(v_ids) x WHERE NOT EXISTS (SELECT 1 FROM vie.liquidity_assessments a WHERE a.event_id = x)
                 UNION ALL
                 SELECT l.event_id FROM (SELECT a.event_id FROM vie.liquidity_assessments a WHERE a.event_id = ANY (v_ids) FOR UPDATE SKIP LOCKED) l);
  DELETE FROM vie.liquidity_orderbook_requests WHERE event_id = ANY (v_ids);
  DELETE FROM vie.fi_surge_investigation_events WHERE investigation_id IN (SELECT i.investigation_id FROM vie.fi_surge_investigations i WHERE i.surge_event_id = ANY (v_ids));
  DELETE FROM vie.fi_surge_investigations WHERE surge_event_id = ANY (v_ids);
  DELETE FROM vie.liquidity_assessments WHERE event_id = ANY (v_ids);
  DELETE FROM vie.volume_surge_events WHERE event_id = ANY (v_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- ---------------------------------------------------------------------------
-- Purge
-- ---------------------------------------------------------------------------
-- Close queued alerts that are too old to send, in one statement: a backlog left by a sleeping service neither
-- delays a fresh alert nor keeps waking the service. The runtime does the same before every fan-out.
CREATE FUNCTION vie_app.expire_market_alerts(p_now TIMESTAMPTZ DEFAULT now()) RETURNS INTEGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_n INTEGER;
BEGIN
  UPDATE vie_app.market_alerts SET fanned_out_at = p_now, recipients = 0
   WHERE alert_id IN (SELECT alert_id FROM vie_app.market_alerts
                       WHERE fanned_out_at IS NULL AND created_at < p_now - vie_app.market_alert_max_age(kind)
                       FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- Delete expired alert records in bulk (at most p_limit per table and run). SKIP LOCKED: a row that a worker is
-- fanning out, claiming or marking is left for the next run. A message that is being sent is left until its lease
-- has been over for five minutes. The statistics triggers count what is deleted.
CREATE FUNCTION vie_app.alert_purge(p_now TIMESTAMPTZ DEFAULT now(), p_limit INTEGER DEFAULT 10000) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_cutoff TIMESTAMPTZ;
  v_enabled BOOLEAN;
  v_closed INTEGER;
  v_alerts INTEGER;
  v_messages INTEGER;
  v_events INTEGER;
  v_n INTEGER;
  v_result JSONB;
BEGIN
  IF p_now IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100000 THEN RAISE EXCEPTION 'alert_purge: invalid argument'; END IF;
  -- Two overlapping runs would be correct but pointless.
  IF NOT pg_try_advisory_xact_lock(hashtext('vie_app.alert_purge')) THEN RETURN jsonb_build_object('skipped', 'another purge is running'); END IF;
  SELECT p_now - make_interval(hours => retention_hours), purge_enabled INTO STRICT v_cutoff, v_enabled FROM vie_app.alert_lifecycle;
  v_closed := vie_app.expire_market_alerts(p_now);
  IF NOT v_enabled THEN RETURN jsonb_build_object('closedObsolete', v_closed, 'skipped', 'purge_enabled is false'); END IF;

  DELETE FROM vie_app.market_alerts WHERE alert_id IN (
    SELECT alert_id FROM vie_app.market_alerts WHERE expires_at <= p_now ORDER BY expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_alerts = ROW_COUNT;
  DELETE FROM vie_app.market_alerts WHERE alert_id IN (
    SELECT alert_id FROM vie_app.market_alerts WHERE expires_at IS NULL AND created_at <= v_cutoff ORDER BY created_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_alerts := v_alerts + v_n;

  DELETE FROM vie_app.bot_messages WHERE message_id IN (
    SELECT message_id FROM vie_app.bot_messages
     WHERE expires_at <= p_now AND NOT (state = 'sending' AND COALESCE(locked_until > p_now - interval '5 minutes', false))
     ORDER BY expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_messages = ROW_COUNT;
  DELETE FROM vie_app.bot_messages WHERE message_id IN (
    SELECT message_id FROM vie_app.bot_messages
     WHERE expires_at IS NULL AND vie_app.is_alert_message(event, dedupe_key) AND created_at <= v_cutoff
       AND NOT (state = 'sending' AND COALESCE(locked_until > p_now - interval '5 minutes', false))
     ORDER BY created_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_messages := v_messages + v_n;

  v_result := jsonb_build_object('closedObsolete', v_closed, 'deletedAlerts', v_alerts, 'deletedMessages', v_messages);
  -- On its own: a scanner row that cannot go now (a new reference, a deadlock) must not hold back the deletions above.
  BEGIN
    SET CONSTRAINTS vie.liquidity_assessments_with_event, vie.fi_surge_investigations_with_event, vie.fi_surge_investigation_events_with_event DEFERRED; -- a previous call in this transaction left it IMMEDIATE
    v_events := vie.surge_event_purge(v_cutoff, p_limit);
    SET CONSTRAINTS vie.liquidity_assessments_with_event, vie.fi_surge_investigations_with_event, vie.fi_surge_investigation_events_with_event IMMEDIATE;
    v_result := v_result || jsonb_build_object('deletedEvents', v_events);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'surge event purge failed: %', SQLERRM;
    v_result := v_result || jsonb_build_object('eventError', SQLSTATE);
  END;
  UPDATE vie_app.alert_lifecycle SET last_purge_at = clock_timestamp(), last_purge = v_result;
  RETURN v_result;
END;
$$;

-- Change the retention, for stored alerts too. Returns the hours now in force.
CREATE FUNCTION vie_app.alert_set_retention(p_hours INTEGER, p_actor TEXT) RETURNS INTEGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_hours IS NULL OR p_hours NOT BETWEEN 2 AND 168 THEN RAISE EXCEPTION 'alert retention must be 2-168 hours' USING ERRCODE = '22023'; END IF;
  IF p_actor IS NULL OR char_length(p_actor) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'alert retention needs an actor' USING ERRCODE = '22023'; END IF;
  UPDATE vie_app.alert_lifecycle SET retention_hours = p_hours, updated_at = clock_timestamp(), updated_by = p_actor;
  UPDATE vie_app.market_alerts SET expires_at = created_at + make_interval(hours => p_hours) WHERE expires_at IS NOT NULL;
  UPDATE vie_app.bot_messages SET expires_at = created_at + make_interval(hours => p_hours) WHERE expires_at IS NOT NULL;
  RETURN p_hours;
END;
$$;

-- ---------------------------------------------------------------------------
-- Existing jobs
-- ---------------------------------------------------------------------------
-- 014's queue summary, without alerts that have expired: they are no longer sent, so they are not work.
CREATE OR REPLACE FUNCTION vie_app.due_work() RETURNS TABLE (updates BIGINT, messages BIGINT)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT (SELECT count(*) FROM vie_app.telegram_updates
           WHERE state = 'pending' OR (state = 'processing' AND locked_until < now())),
         (SELECT count(*) FROM vie_app.bot_messages
           WHERE state IN ('pending', 'failed') AND not_before <= now() AND (expires_at IS NULL OR expires_at > now()))
         + (SELECT count(*) FROM vie_app.bot_messages
             WHERE state = 'sending' AND locked_until < now() AND (expires_at IS NULL OR expires_at > now()));
$$;

-- 015's hourly job, plus the purge: retention works from the moment this migration is applied, with no new
-- schedule. deploy/supabase/platform.sql adds a five-minute job on top. A purge failure is logged and does not
-- stop the other rules; vie_app.alert_lifecycle.last_purge_at then stops advancing.
CREATE OR REPLACE FUNCTION vie_app.retention_prune() RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_updates INTEGER;
  v_sessions INTEGER;
  v_messages INTEGER;
  v_admin_sessions INTEGER;
  v_logins INTEGER;
BEGIN
  BEGIN
    PERFORM vie_app.alert_purge();
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'alert purge failed: %', SQLERRM;
  END;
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

-- ---------------------------------------------------------------------------
-- Rights
-- ---------------------------------------------------------------------------
REVOKE ALL ON vie_app.alert_lifecycle, vie_app.alert_market_stats, vie_app.alert_user_stats, vie_app.v_alert_market_counts, vie_app.v_alert_user_counts FROM PUBLIC;
REVOKE ALL ON FUNCTION vie_app.alert_set_expiry(), vie_app.alert_stats_guard(), vie_app.count_deleted_market_alerts(), vie_app.count_deleted_alert_messages(),
  vie_app.is_alert_message(TEXT, TEXT), vie_app.market_alert_max_age(TEXT), vie_app.expire_market_alerts(TIMESTAMPTZ),
  vie_app.alert_purge(TIMESTAMPTZ, INTEGER), vie_app.alert_set_retention(INTEGER, TEXT), vie_app.retention_prune() FROM PUBLIC;
REVOKE ALL ON vie.surge_event_stats, vie_app.v_surge_event_counts FROM PUBLIC;
REVOKE ALL ON FUNCTION vie.surge_event_remember(), vie.surge_event_guard(), vie.surge_assessment_guard(), vie.count_deleted_surge_events(),
  vie.count_deleted_assessments(), vie.surge_investigation_guard(), vie.surge_investigation_with_event(), vie.count_deleted_investigations(),
  vie.surge_event_purge(TIMESTAMPTZ, INTEGER) FROM PUBLIC;
DO $g$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    GRANT SELECT ON vie_app.alert_lifecycle, vie_app.alert_market_stats, vie_app.alert_user_stats, vie_app.v_alert_market_counts, vie_app.v_alert_user_counts, vie_app.v_surge_event_counts TO vie_product_app;
    -- The operator CLI changes the retention under this role (audited).
    GRANT UPDATE (retention_hours, purge_enabled, updated_at, updated_by) ON vie_app.alert_lifecycle TO vie_product_app;
    -- This role may delete outbox rows (erasure, retention), so its deletes must be able to count. The guard
    -- triggers keep it from lowering or removing a count. No SECURITY DEFINER needed.
    GRANT INSERT, UPDATE ON vie_app.alert_user_stats TO vie_product_app;
    GRANT EXECUTE ON FUNCTION vie_app.is_alert_message(TEXT, TEXT), vie_app.market_alert_max_age(TEXT), vie_app.alert_set_retention(INTEGER, TEXT) TO vie_product_app;
  END IF;
END
$g$;

INSERT INTO vie.schema_migrations(version) VALUES ('052_alert_lifecycle_retention');
-- Expand change: the previous release keeps working after it (docs/ALERT-LIFECYCLE.md, "Compatibility").
INSERT INTO vie.schema_migration_compatibility(version, previous_release_compatible) VALUES ('052_alert_lifecycle_retention', true);
