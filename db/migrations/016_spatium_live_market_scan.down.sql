-- Reverse migration 016. Daily candles already stored in vie.market_candles and the candle series the
-- scanner registered stay (they are research records); collection on them is switched off.
DROP FUNCTION IF EXISTS vie_app.scan_start_forward(TEXT);
DROP FUNCTION IF EXISTS vie_app.scan_update_settings(JSONB, TEXT);
DROP FUNCTION IF EXISTS vie_app.scan_set_venue_enabled(TEXT, TEXT, BOOLEAN, TEXT);
DROP VIEW IF EXISTS vie_app.v_engine_status, vie_app.v_scan_log, vie_app.v_volume_surges, vie_app.v_scan_settings, vie_app.v_scan_markets, vie_app.v_scan_venues;
DROP FUNCTION IF EXISTS vie.scan_daily_fingerprint();
DROP TABLE IF EXISTS vie.scan_engine_runs;

-- Restore the migration 014 backstop (Telegram updates and outbox messages only).
CREATE OR REPLACE FUNCTION vie_app.wake_if_work_due() RETURNS TEXT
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

UPDATE vie.candle_series cs SET collection_enabled = false, forward_evaluation_enabled = false
 WHERE cs.series_id IN (SELECT series_1d_id FROM vie.scan_markets WHERE series_1d_id IS NOT NULL) AND cs.collection_enabled;

DROP FUNCTION IF EXISTS vie.scan_tick();
DROP FUNCTION IF EXISTS vie.scan_prune(TIMESTAMPTZ);
DROP FUNCTION IF EXISTS vie.scan_dispatch(TIMESTAMPTZ);
DROP FUNCTION IF EXISTS vie.scan_harvest(TIMESTAMPTZ);
DROP FUNCTION IF EXISTS vie.scan_venue_failure(TEXT, TEXT, INTEGER, TEXT, TEXT);
DROP FUNCTION IF EXISTS vie.scan_header(JSONB, TEXT);
DROP FUNCTION IF EXISTS vie.scan_ticker_url(TEXT, TEXT);
DROP FUNCTION IF EXISTS vie.scan_kline_url(TEXT, TEXT, TEXT, TEXT, BIGINT, BIGINT, INTEGER);
DROP FUNCTION IF EXISTS vie.scan_http_get(TEXT);
DROP FUNCTION IF EXISTS vie.scan_signal_alerts(TIMESTAMPTZ);
DROP FUNCTION IF EXISTS vie.scan_detect(INTEGER, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS vie.scan_apply_tickers(TEXT, TEXT, JSONB, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS vie.scan_rank_tickers(TEXT, JSONB, NUMERIC);
DROP FUNCTION IF EXISTS vie.scan_excluded_base(TEXT);
DROP FUNCTION IF EXISTS vie.scan_ingest_klines(INTEGER, TEXT, JSONB, TIMESTAMPTZ, BIGINT, BIGINT, TEXT);
DROP FUNCTION IF EXISTS vie.scan_classify_klines(TEXT, JSONB, BIGINT, BIGINT, BIGINT, BIGINT);
DROP FUNCTION IF EXISTS vie.scan_parse_klines(TEXT, JSONB);
DROP FUNCTION IF EXISTS vie.scan_log_event(TEXT, TEXT, TEXT, TEXT, JSONB);
DROP FUNCTION IF EXISTS vie.scan_step_ms(TEXT);

DROP TABLE IF EXISTS vie_app.market_alerts;
DROP TABLE IF EXISTS vie.volume_surge_events;
DROP TABLE IF EXISTS vie.scan_log;
DROP TABLE IF EXISTS vie.scan_requests;
DROP TABLE IF EXISTS vie.scan_bars;
DROP FUNCTION IF EXISTS vie.scan_bars_rights_gate();
DROP TABLE IF EXISTS vie.scan_markets;
DROP TABLE IF EXISTS vie.scan_venues;
DROP TABLE IF EXISTS vie.scan_settings;
DROP FUNCTION IF EXISTS vie.market_alert_audience(TEXT, TEXT, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS vie.scan_entitlement(TEXT, TEXT, TEXT, TIMESTAMPTZ);

DELETE FROM vie.schema_migrations WHERE version = '016_spatium_live_market_scan';

-- vie_engine keeps existing (roles are cluster-wide); its grants on the remaining research tables are withdrawn.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA vie, vie_pub FROM vie_engine;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA vie, vie_pub FROM vie_engine;
    REVOKE USAGE ON SCHEMA vie, vie_pub FROM vie_engine;
  END IF;
END $$;

-- Restore the migration 006 publication check (the series' bound entitlement only).
CREATE OR REPLACE FUNCTION vie.series_publication_refusal(p_series_id UUID) RETURNS TEXT
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  s RECORD;
  ent RECORD;
BEGIN
  SELECT * INTO s FROM vie.candle_series WHERE series_id = p_series_id;
  IF NOT FOUND THEN RETURN 'unknown_series'; END IF;
  IF s.source_kind = 'fixture' THEN RETURN 'synthetic_fixture_never_publishable'; END IF;
  IF s.source_kind = 'local_import' THEN RETURN 'archive_import_never_publishable'; END IF;
  IF s.entitlement_id IS NULL THEN RETURN 'no_entitlement'; END IF;
  SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = s.entitlement_id;
  IF ent.provider = 'binance-vision' THEN RETURN 'binance_vision_archive_never_publishable'; END IF;
  IF ent.purpose NOT IN ('third_party_display', 'commercial_use') THEN RETURN 'entitlement_purpose_' || ent.purpose; END IF;
  IF ent.rights_status <> 'approved' THEN RETURN 'entitlement_' || ent.rights_status; END IF;
  IF ent.third_party_display_permission <> 'permitted' THEN RETURN 'third_party_display_' || ent.third_party_display_permission; END IF;
  RETURN NULL;
END;
$$;
