-- 046: stop duplicating the scanner's 5m bars into vie.market_candles.
--
-- Migration 031 added the trigger scan_bars_mirror_baseline, which copies every closed scanner
-- 5m bar (vie.scan_bars) into a research series in vie.market_candles so the VIE-001 v2 baseline
-- engine could read them through the candle repository. On spatium-prod (19 Dec 2026, read-only
-- measurement) 742,713 of the 854,224 market_candles rows were such mirror rows and 739,184 of
-- them were byte-for-byte copies of a scan_bars row: about 190 MB of a 601 MB database stored
-- twice. Migration 045 bounds the copy to 10 days; this migration removes it at the source.
--
-- What changes:
--   1. vie.market_candles_resolved: a security-invoker view over vie.market_candles plus, for each
--      scanner 5m series (vie.scan_markets.series_5m_id), the scan_bars rows that have no stored
--      market_candles row, under the same rights check the candle write trigger applies. Every candle reader in the application reads this view; writers keep
--      writing vie.market_candles. A stored row always wins over a derived one, so a series is
--      never read twice for the same open_time.
--   2. The mirror trigger scan_bars_mirror_baseline is dropped. The function stays (the down
--      migration re-creates the trigger).
--   3. market_candles_baseline_5m_lookup (series_id, open_time DESC) is dropped: the primary key
--      (series_id, open_time) serves the same lookups in either direction. 38 MB on 19 Dec.
--   4. scan_settings.bar_retention_days must cover the VIE-001 v2 window (8 days) plus the current
--      day: a constraint refuses values under 9 so derived history can never be shorter than the
--      window the engine reads.
--
-- Nothing is deleted here. Existing mirror rows age out through 045's hourly prune (10 days);
-- while both exist the stored copy is read. Not applied to production: owner approval required.

DO $pre$
BEGIN
  IF to_regprocedure('vie.scan_mirror_retention_days()') IS NULL THEN
    RAISE EXCEPTION '046 requires 045 (bounded mirror retention) to be applied first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scan_bars_mirror_baseline' AND tgrelid = 'vie.scan_bars'::regclass) THEN
    RAISE EXCEPTION '046 precondition: trigger scan_bars_mirror_baseline is missing; the schema is not in the expected state';
  END IF;
  IF EXISTS (SELECT 1 FROM vie.scan_settings WHERE bar_retention_days < 9) THEN
    RAISE EXCEPTION '046 precondition: scan_settings.bar_retention_days is under 9; raise it before applying so the 8-day baseline window stays readable';
  END IF;
END
$pre$;

ALTER TABLE vie.scan_settings
  ADD CONSTRAINT scan_settings_bar_retention_covers_baseline_ck CHECK (bar_retention_days >= 9);

CREATE VIEW vie.market_candles_resolved WITH (security_invoker = true) AS
SELECT mc.series_id, mc.open_time, mc.close_time, mc.open_price, mc.high_price, mc.low_price, mc.close_price,
       mc.base_volume, mc.quote_volume, mc.trade_count, mc.source_endpoint, mc.fetched_at, mc.ingested_at,
       'stored'::text AS storage
  FROM vie.market_candles mc
UNION ALL
SELECT sm.series_5m_id, b.open_time, b.open_time + interval '5 minutes', b.open_price, b.high_price, b.low_price, b.close_price,
       b.base_volume, b.quote_volume, b.trade_count, cs.source_endpoint, b.fetched_at, b.fetched_at,
       'scan_bars'::text
  FROM vie.scan_bars b
  JOIN vie.scan_markets sm ON sm.market_id = b.market_id
  JOIN vie.candle_series cs ON cs.series_id = sm.series_5m_id
 WHERE sm.series_5m_id IS NOT NULL
   -- Same rights the candle write trigger (vie.enforce_candle_write_rights) applied to the 031 copy,
   -- evaluated at the bar's fetch time: an exchange series with collection enabled and an
   -- entitlement that permitted the bar when it was fetched. Nothing is visible that could not
   -- have been stored.
   AND cs.source_kind = 'exchange_rest' AND cs.collection_enabled
   AND vie.entitlement_refusal(cs.entitlement_id, cs.venue, cs.product_type, 'klines', 'public_rest', cs.purpose, b.fetched_at) IS NULL
   AND NOT EXISTS (SELECT 1 FROM vie.market_candles mc2 WHERE mc2.series_id = sm.series_5m_id AND mc2.open_time = b.open_time);

COMMENT ON VIEW vie.market_candles_resolved IS
  'Read path for candles: stored vie.market_candles rows plus scanner 5m bars derived from vie.scan_bars for series_5m_id series (046). Writers use vie.market_candles.';

REVOKE ALL ON vie.market_candles_resolved FROM PUBLIC;
DO $g$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT SELECT ON vie.market_candles_resolved TO vie_engine;
  END IF;
END
$g$;

DROP TRIGGER scan_bars_mirror_baseline ON vie.scan_bars;
DROP INDEX IF EXISTS vie.market_candles_baseline_5m_lookup;

-- Read-only storage diagnostics for operators (sizes in bytes; counts are exact).
CREATE FUNCTION vie.storage_diagnostics() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object(
    'databaseBytes', pg_database_size(current_database()),
    'freePlanQuotaBytes', 500 * 1024 * 1024,
    'tables', (SELECT jsonb_object_agg(c.relname, pg_total_relation_size(c.oid))
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname IN ('vie', 'vie_app', 'vie_pub') AND c.relkind = 'r'
                  AND pg_total_relation_size(c.oid) >= 1048576),
    'mirrorTriggerPresent', EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scan_bars_mirror_baseline'),
    'storedMirrorRows', (SELECT count(*) FROM vie.market_candles mc WHERE mc.series_id IN (SELECT series_5m_id FROM vie.scan_markets WHERE series_5m_id IS NOT NULL)),
    'storedMirrorRowsDuplicatingScanBars', (SELECT count(*) FROM vie.market_candles mc
        JOIN vie.scan_markets sm ON sm.series_5m_id = mc.series_id
        JOIN vie.scan_bars b ON b.market_id = sm.market_id AND b.open_time = mc.open_time),
    'scanBarsRows', (SELECT count(*) FROM vie.scan_bars),
    'scanBarsLast24h', (SELECT count(*) FROM vie.scan_bars WHERE fetched_at >= now() - interval '1 day'),
    'baselineObservationsLast24h', (SELECT count(*) FROM vie.volume_baseline_observations WHERE observation_open_time >= now() - interval '1 day'),
    'measuredAt', now()
  )
$$;
REVOKE ALL ON FUNCTION vie.storage_diagnostics() FROM PUBLIC;
DO $g$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT EXECUTE ON FUNCTION vie.storage_diagnostics() TO vie_engine;
  END IF;
END
$g$;

INSERT INTO vie.schema_migrations(version) VALUES ('046_derive_baseline_5m_from_scan_bars');
