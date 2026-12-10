-- Migration 031 rollback. Stop mirroring and detach scanner references.
DROP TRIGGER IF EXISTS scan_markets_ensure_baseline_series ON vie.scan_markets;
DROP FUNCTION IF EXISTS vie.scan_ensure_baseline_series();
DROP TRIGGER IF EXISTS scan_bars_mirror_baseline ON vie.scan_bars;
DROP FUNCTION IF EXISTS vie.scan_mirror_baseline_candle();
ALTER TABLE vie.scan_markets DROP COLUMN IF EXISTS series_5m_id;
-- Retain the provisional policy and append-only candle/baseline evidence for audit integrity.
DELETE FROM vie.schema_migrations WHERE version='031_live_5m_baseline_series';
