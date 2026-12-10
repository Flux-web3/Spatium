-- Migration 031 rollback. Stop mirroring and detach scanner references.
DROP TRIGGER IF EXISTS scan_markets_ensure_baseline_series ON vie.scan_markets;
DROP FUNCTION IF EXISTS vie.scan_ensure_baseline_series();
DROP TRIGGER IF EXISTS scan_bars_mirror_baseline ON vie.scan_bars;
DROP FUNCTION IF EXISTS vie.scan_mirror_baseline_candle();

-- Keep immutable candles and baseline observations for audit, but disable the derived series.
UPDATE vie.candle_series cs
   SET collection_enabled=false, source_endpoint='disabled'
  FROM vie.scan_markets sm
 WHERE sm.series_5m_id=cs.series_id;

ALTER TABLE vie.scan_markets DROP COLUMN IF EXISTS series_5m_id;
DELETE FROM vie.schema_migrations WHERE version='031_live_5m_baseline_series';
