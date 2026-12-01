\set ON_ERROR_STOP on
-- Migration 003 constraint smoke fixtures (runs after 001/002 smoke data exists).

-- Legacy mappings were demoted, not assumed approved.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vie.venue_instrument_mappings WHERE lifecycle_state IN ('approved', 'active')) THEN
    RAISE EXCEPTION 'Legacy mappings must not become approved/active';
  END IF;
END;
$$;

INSERT INTO vie.instruments (canonical_instrument_id, base_asset, quote_asset) VALUES ('ETH/USDT', 'ETH', 'USDT');
INSERT INTO vie.instrument_metadata_snapshots (venue, product_type, venue_instrument_id, fingerprint, candidate, exchange_status, is_trading, source_endpoint, fetched_at)
VALUES ('binance', 'spot', 'ETHUSDT', repeat('a', 64), '{"venue":"binance","productType":"spot","venueInstrumentId":"ETHUSDT"}', 'TRADING', true, 'fixture', now());

-- A discovered mapping has no unit; it cannot jump to active.
INSERT INTO vie.venue_instrument_mappings (venue, product_type, venue_instrument_id, canonical_instrument_id, mapping_version, lifecycle_state, metadata_snapshot_id, price_tick_size, exchange_status)
SELECT 'binance', 'spot', 'ETHUSDT', 'ETH/USDT', 'smoke-eth-v1', 'metadata_validated', snapshot_id, 0.01, 'TRADING'
FROM vie.instrument_metadata_snapshots WHERE venue_instrument_id = 'ETHUSDT';

DO $$
BEGIN
  BEGIN
    UPDATE vie.venue_instrument_mappings SET lifecycle_state = 'quantity_unit_verified' WHERE mapping_version = 'smoke-eth-v1';
    RAISE EXCEPTION 'Expected unit evidence to be required';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE vie.venue_instrument_mappings SET lifecycle_state = 'active', mapping_status = 'verified', approved_at = now(), activated_at = now()
    WHERE mapping_version = 'smoke-eth-v1';
    RAISE EXCEPTION 'Expected activation without evidence to fail';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$$;

-- Unit evidence + pending entitlement: rights review rejected by trigger.
INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version, rights_status)
VALUES ('binance', 'binance', 'spot', 'trades', 'public_websocket_and_rest', 'private_research', 'ZZ', 'smoke-pending', 'pending');

UPDATE vie.venue_instrument_mappings
SET source_quantity_unit = 'base_asset', quantity_unit_evidence_kind = 'official_documentation',
    quantity_unit_evidence_uri = 'https://example.invalid/unit', quantity_unit_verified_at = now(),
    lifecycle_state = 'quantity_unit_verified'
WHERE mapping_version = 'smoke-eth-v1';

DO $$
BEGIN
  BEGIN
    UPDATE vie.venue_instrument_mappings m
    SET lifecycle_state = 'rights_reviewed', rights_reviewed_at = now(),
        entitlement_id = (SELECT entitlement_id FROM vie.provider_entitlements WHERE terms_version = 'smoke-pending')
    WHERE m.mapping_version = 'smoke-eth-v1';
    RAISE EXCEPTION 'Expected pending entitlement to be rejected';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$$;

-- An approved-at mapping is required for trade-derived aggregates.
DO $$
BEGIN
  BEGIN
    INSERT INTO vie.market_aggregates_1m (mapping_id, window_start, window_end, quote_asset, provenance, quality_status, is_complete, is_fresh, mapping_version, adapter_version, aggregation_version, coverage_state, trade_count)
    SELECT mapping_id, '2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z', 'USDT', 'trade_derived', 'degraded', false, true, 'smoke-eth-v1', 'a', 'g', 'incomplete', 0
    FROM vie.venue_instrument_mappings WHERE mapping_version = 'smoke-eth-v1';
    RAISE EXCEPTION 'Expected aggregate for unapproved mapping to fail';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$$;

-- Unavailable windows cannot carry measurements; buy+sell must reconcile.
DO $$
DECLARE
  existing UUID;
BEGIN
  SELECT aggregate_id INTO existing FROM vie.market_aggregates_1m LIMIT 1;
  BEGIN
    UPDATE vie.market_aggregates_1m SET coverage_state = 'unavailable', quality_status = 'invalid', is_complete = false WHERE aggregate_id = existing;
    RAISE EXCEPTION 'Expected unavailable-with-measurements to fail';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE vie.market_aggregates_1m SET trade_count = NULL WHERE aggregate_id = existing;
    RAISE EXCEPTION 'Expected unknown trade count outside unavailable to fail';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE vie.market_aggregates_1m SET block_trade_classification_status = 'complete', block_trade_quote_turnover = 0,
      non_block_trade_quote_turnover = 0, block_trade_unclassified_quote_turnover = 0 WHERE aggregate_id = existing AND quote_turnover > 0;
    IF FOUND THEN RAISE EXCEPTION 'Expected inconsistent block breakdown to fail'; END IF;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$$;

-- Gap records and metadata snapshots are append-only.
INSERT INTO vie.ingestion_gaps (mapping_id, gap_start, gap_end, cause, recovery_status)
SELECT mapping_id, '2026-01-01T00:00:00Z', '2026-01-01T00:00:30Z', 'smoke', 'unrecoverable'
FROM vie.venue_instrument_mappings WHERE mapping_version = 'smoke-eth-v1';

DO $$
BEGIN
  BEGIN
    UPDATE vie.ingestion_gaps SET cause = 'edited';
    RAISE EXCEPTION 'Expected gap update to fail';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    DELETE FROM vie.instrument_metadata_snapshots;
    RAISE EXCEPTION 'Expected snapshot delete to fail';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
END;
$$;

-- Checkpoint watermark must be minute-aligned.
DO $$
BEGIN
  BEGIN
    INSERT INTO vie.ingestion_checkpoints (venue, product_type, mapping_id, stream_name, endpoint_group, last_finalized_window_end)
    SELECT 'binance', 'spot', mapping_id, 'binance_spot:ETHUSDT', 'binance_spot', '2026-01-01T00:00:30Z'
    FROM vie.venue_instrument_mappings WHERE mapping_version = 'smoke-eth-v1';
    RAISE EXCEPTION 'Expected unaligned checkpoint to fail';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$$;

-- Remove fixture rows that would block 003 down (append-only triggers are dropped with the tables).
DELETE FROM vie.venue_instrument_mappings WHERE mapping_version = 'smoke-eth-v1' AND NOT EXISTS (
  SELECT 1 FROM vie.ingestion_gaps g WHERE g.mapping_id = vie.venue_instrument_mappings.mapping_id
);
