-- 046 down: restore the 031 mirror trigger and lookup index; drop the resolved view, the
-- diagnostics function and the retention constraint. Bars written while 046 was applied are not
-- back-filled into vie.market_candles; run the 031 backfill statement for the needed window if a
-- stored copy is required (operator decision).
DROP FUNCTION IF EXISTS vie.storage_diagnostics();
DROP VIEW IF EXISTS vie.market_candles_resolved;
CREATE INDEX IF NOT EXISTS market_candles_baseline_5m_lookup ON vie.market_candles (series_id, open_time DESC);
CREATE TRIGGER scan_bars_mirror_baseline
AFTER INSERT OR UPDATE OF open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at
ON vie.scan_bars FOR EACH ROW EXECUTE FUNCTION vie.scan_mirror_baseline_candle();
ALTER TABLE vie.scan_settings DROP CONSTRAINT IF EXISTS scan_settings_bar_retention_covers_baseline_ck;
DELETE FROM vie.schema_migrations WHERE version = '046_derive_baseline_5m_from_scan_bars';
