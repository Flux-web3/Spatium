-- 045: bound the 5m baseline mirror that migration 031 writes into vie.market_candles, and
-- the VIE-001 v2 baseline observations in vie.volume_baseline_observations.
--
-- Migration 031 copies every closed scanner 5m bar into an append-only research series so
-- the VIE-001 v2 engine can hash same-UTC-slot baselines. The engine reads an eight-day window
-- (apps/worker/src/research-service.ts: observation time minus 8 days), and 031 itself only
-- backfilled eight days, but nothing ever removed older mirror rows. On spatium-prod that copy
-- reached about 1.03 million rows and 300+ MB, pushing the database past the 500 MB Supabase
-- Free quota.
--
-- This keeps the append-only guarantee everywhere else: the only rows that can now be deleted
-- are rows of a scanner 5m mirror series (vie.scan_markets.series_5m_id) older than
-- vie.scan_mirror_retention_days(), and only inside vie.scan_prune(), which sets a local flag.
-- Daily candles, imported or archive series, and any other market_candles row stay append-only.
-- The scanner's own working set (vie.scan_bars, kept for scan_settings.bar_retention_days) is
-- not touched here; surge rules read vie.scan_bars, not the mirror.
--
-- vie.volume_baseline_observations had no retention either: about 28,000 rows (16-17 MB) a day
-- on spatium-prod, kept since 13 Nov. Every row carries input_hash and observation_hash and can
-- be recomputed from candles plus the registered policy. The owner chose (18 Dec 2026) to keep
-- 14 days. As with the mirror, rows older than vie.baseline_observation_retention_days() can be
-- deleted only inside vie.scan_prune(), under its own local flag; inserts are still checked by
-- vie.guard_baseline_observation() and updates stay refused.
--
-- Deleting rows does not shrink the reported database size by itself: after the first prune
-- has caught up, an operator must run VACUUM FULL vie.market_candles once (see
-- docs/audits/free-tier-audit.md). VACUUM cannot run inside this migration's transaction.
--
-- NUMBERING: 045 assumes the search_path migration stays 041 and the fundamentals branch's
-- migrations land as 042-044. The loader needs contiguous numbers, so check the number against
-- the merged base before merging and rename this pair (and smoke_045*.sql and its lines in
-- test/postgres/validate-migrations.sh) if it differs.

-- Eight days for the baseline window plus two days of margin. Change only by a new migration.
CREATE FUNCTION vie.scan_mirror_retention_days() RETURNS INTEGER
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$ SELECT 10 $$;

-- Fourteen days of baseline observations (owner decision, 18 Dec 2026). Change only by a new migration.
CREATE FUNCTION vie.baseline_observation_retention_days() RETURNS INTEGER
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$ SELECT 14 $$;

-- Release safety (Dec 2026): applying this migration does not delete anything by itself. The two
-- new deletions below (old 5m mirror candles, old baseline observations) are irreversible except
-- from a backup, so each runs only after the owner enables its policy with vie.set_retention_policy,
-- which requires backup evidence and is recorded append-only. Until then scan_prune keeps its
-- pre-045 behaviour. Disabling is always allowed and takes effect at the next prune.
CREATE TABLE vie.retention_policy_changes (
  change_id BIGSERIAL PRIMARY KEY,
  policy TEXT NOT NULL CHECK (policy IN ('scan_mirror_5m', 'baseline_observations')),
  enabled BOOLEAN NOT NULL,
  actor TEXT NOT NULL CHECK (length(btrim(actor)) BETWEEN 3 AND 200),
  reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 2000),
  backup_evidence TEXT CHECK (backup_evidence IS NULL OR length(btrim(backup_evidence)) BETWEEN 10 AND 500),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT retention_enable_requires_backup_evidence CHECK (NOT enabled OR backup_evidence IS NOT NULL)
);
CREATE INDEX retention_policy_changes_latest_idx ON vie.retention_policy_changes (policy, change_id DESC);
CREATE TRIGGER retention_policy_changes_append_only
  BEFORE UPDATE OR DELETE ON vie.retention_policy_changes
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
COMMENT ON TABLE vie.retention_policy_changes IS
  'Owner decisions that enable or disable the irreversible bounded-retention deletions of migration 045. Append-only; default disabled.';

CREATE FUNCTION vie.retention_policy_enabled(p_policy TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT c.enabled FROM vie.retention_policy_changes c
                    WHERE c.policy = p_policy ORDER BY c.change_id DESC LIMIT 1), false)
$$;

-- Owner-only (no grant to any application role); SECURITY INVOKER.
CREATE FUNCTION vie.set_retention_policy(p_policy TEXT, p_enabled BOOLEAN, p_actor TEXT, p_reason TEXT,
                                         p_backup_evidence TEXT DEFAULT NULL) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_id BIGINT;
BEGIN
  INSERT INTO vie.retention_policy_changes (policy, enabled, actor, reason, backup_evidence)
  VALUES (p_policy, p_enabled, p_actor, p_reason, p_backup_evidence)
  RETURNING change_id INTO v_id;
  RETURN jsonb_build_object('changeId', v_id, 'policy', p_policy, 'enabled', p_enabled);
END;
$$;

-- Replaces vie.reject_mutation() on market_candles. Same error text and code for every refusal.
CREATE FUNCTION vie.guard_market_candle_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND coalesce(current_setting('vie.scan_mirror_prune', true), '') = 'on'
     AND vie.retention_policy_enabled('scan_mirror_5m')
     AND OLD.open_time < now() - make_interval(days => vie.scan_mirror_retention_days())
     AND EXISTS (SELECT 1 FROM vie.scan_markets sm WHERE sm.series_5m_id = OLD.series_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Rows in %.% are append-only', TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER market_candles_append_only ON vie.market_candles;
CREATE TRIGGER market_candles_append_only
  BEFORE UPDATE OR DELETE ON vie.market_candles
  FOR EACH ROW EXECUTE FUNCTION vie.guard_market_candle_mutation();

-- Replaces vie.reject_mutation() on volume_baseline_observations. Same error text and code.
CREATE FUNCTION vie.guard_baseline_observation_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND coalesce(current_setting('vie.baseline_observation_prune', true), '') = 'on'
     AND vie.retention_policy_enabled('baseline_observations')
     AND OLD.observation_open_time < now() - make_interval(days => vie.baseline_observation_retention_days()) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Rows in %.% are append-only', TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER volume_baseline_observations_append_only ON vie.volume_baseline_observations;
CREATE TRIGGER volume_baseline_observations_append_only
  BEFORE UPDATE OR DELETE ON vie.volume_baseline_observations
  FOR EACH ROW EXECUTE FUNCTION vie.guard_baseline_observation_mutation();

-- Hourly pruning of the working set, now including the 5m baseline mirror and baseline
-- observations once the owner has enabled each policy (see vie.set_retention_policy). At most 100,000
-- mirror rows and 100,000 observations per run so the first catch-up on production is spread over several hours instead
-- of one long transaction.
CREATE OR REPLACE FUNCTION vie.scan_prune(p_now TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s vie.scan_settings;
  v_bars INTEGER;
  v_log INTEGER;
  v_alerts INTEGER;
  v_requests INTEGER;
  v_mirror INTEGER;
  v_observations INTEGER;
BEGIN
  SELECT * INTO s FROM vie.scan_settings;
  DELETE FROM vie.scan_bars WHERE open_time < p_now - make_interval(days => s.bar_retention_days);
  GET DIAGNOSTICS v_bars = ROW_COUNT;
  DELETE FROM vie.scan_log WHERE at < p_now - interval '7 days';
  GET DIAGNOSTICS v_log = ROW_COUNT;
  DELETE FROM vie_app.market_alerts WHERE fanned_out_at < p_now - interval '30 days';
  GET DIAGNOSTICS v_alerts = ROW_COUNT;
  DELETE FROM vie.scan_requests WHERE dispatched_at < p_now - interval '1 hour';
  GET DIAGNOSTICS v_requests = ROW_COUNT;
  v_mirror := 0;
  v_observations := 0;
  IF vie.retention_policy_enabled('scan_mirror_5m') THEN
  PERFORM set_config('vie.scan_mirror_prune', 'on', true);
  DELETE FROM vie.market_candles mc
   WHERE mc.ctid IN (
     SELECT c.ctid FROM vie.market_candles c
      WHERE c.series_id IN (SELECT sm.series_5m_id FROM vie.scan_markets sm WHERE sm.series_5m_id IS NOT NULL)
        AND c.open_time < LEAST(p_now, now()) - make_interval(days => vie.scan_mirror_retention_days())
      LIMIT 100000);
  GET DIAGNOSTICS v_mirror = ROW_COUNT;
  PERFORM set_config('vie.scan_mirror_prune', 'off', true);
  END IF;
  IF vie.retention_policy_enabled('baseline_observations') THEN
  PERFORM set_config('vie.baseline_observation_prune', 'on', true);
  DELETE FROM vie.volume_baseline_observations o
   WHERE o.ctid IN (
     SELECT b.ctid FROM vie.volume_baseline_observations b
      WHERE b.observation_open_time < LEAST(p_now, now()) - make_interval(days => vie.baseline_observation_retention_days())
      LIMIT 100000);
  GET DIAGNOSTICS v_observations = ROW_COUNT;
  PERFORM set_config('vie.baseline_observation_prune', 'off', true);
  END IF;
  RETURN jsonb_build_object('bars', v_bars, 'log', v_log, 'alerts', v_alerts, 'requests', v_requests,
                            'mirrorCandles', v_mirror, 'baselineObservations', v_observations,
                            'mirrorRetention', vie.retention_policy_enabled('scan_mirror_5m'),
                            'observationRetention', vie.retention_policy_enabled('baseline_observations'));
END;
$$;

REVOKE ALL ON vie.retention_policy_changes FROM PUBLIC;
REVOKE ALL ON SEQUENCE vie.retention_policy_changes_change_id_seq FROM PUBLIC;
REVOKE ALL ON FUNCTION vie.set_retention_policy(TEXT, BOOLEAN, TEXT, TEXT, TEXT), vie.retention_policy_enabled(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION vie.scan_mirror_retention_days(), vie.guard_market_candle_mutation(),
  vie.baseline_observation_retention_days(), vie.guard_baseline_observation_mutation() FROM PUBLIC;
