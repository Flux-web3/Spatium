-- Migration 047 smoke: the health report runs, ranks sections, reports missing backups and stale
-- markets as failing/degraded, and is not executable by PUBLIC. Rolled back.
\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE r jsonb; v_market INTEGER;
BEGIN
  IF has_function_privilege('public', 'vie.operational_health(integer,integer,integer,integer,numeric,bigint)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC can execute operational_health';
  END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = 'vie.operational_health(integer,integer,integer,integer,numeric,bigint)'::regprocedure) THEN
    RAISE EXCEPTION 'operational_health must be SECURITY INVOKER';
  END IF;
  r := vie.operational_health();
  IF NOT (r ? 'status' AND r -> 'checks' ? 'marketData' AND r -> 'checks' ? 'backups' AND r -> 'checks' ? 'storage' AND r -> 'checks' ? 'telegram') THEN
    RAISE EXCEPTION 'report incomplete: %', r;
  END IF;
  IF r -> 'checks' -> 'backups' ->> 'status' <> 'failing' THEN RAISE EXCEPTION 'no verified backup must be failing: %', r -> 'checks' -> 'backups'; END IF;
  IF r ->> 'status' <> 'failing' THEN RAISE EXCEPTION 'overall must take the worst section: %', r ->> 'status'; END IF;
  IF r -> 'thresholds' ->> 'approval' NOT LIKE '%not owner-approved%' THEN RAISE EXCEPTION 'threshold approval state not disclosed'; END IF;
  -- One fresh bar on one active market: that market is not stale.
  SELECT market_id INTO v_market FROM vie.scan_markets WHERE active ORDER BY market_id LIMIT 1;
  IF v_market IS NOT NULL THEN
    INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
    VALUES (v_market, to_timestamp(floor(extract(epoch FROM now() - interval '10 minutes') / 300) * 300), 1, 1, 1, 1, 0, 0, 0, now()) ON CONFLICT DO NOTHING;
    r := vie.operational_health();
    IF (r -> 'checks' -> 'marketData' ->> 'staleMarkets')::int >= (r -> 'checks' -> 'marketData' ->> 'activeMarkets')::int THEN
      RAISE EXCEPTION 'fresh market still counted stale: %', r -> 'checks' -> 'marketData';
    END IF;
  END IF;
  -- Storage threshold: a tiny quota flips storage to failing.
  r := vie.operational_health(p_quota_bytes => 1);
  IF r -> 'checks' -> 'storage' ->> 'status' <> 'failing' THEN RAISE EXCEPTION 'storage threshold ignored'; END IF;
END
$test$;
ROLLBACK;
