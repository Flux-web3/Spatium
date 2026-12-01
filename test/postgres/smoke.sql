\set ON_ERROR_STOP on

INSERT INTO vie.instruments (canonical_instrument_id, base_asset, quote_asset)
VALUES ('BTC/USDT', 'BTC', 'USDT');

-- Pending entitlements are storable, but approved rights require review evidence.
INSERT INTO vie.provider_entitlements (
  provider, venue, product_type, dataset, access_channel, purpose, territory_code
) VALUES (
  'binance', 'binance', 'spot', 'trades', 'websocket', 'private_research', 'NG'
);

DO $$
BEGIN
  BEGIN
    INSERT INTO vie.provider_entitlements (
      provider, venue, product_type, dataset, access_channel, purpose,
      territory_code, terms_version, rights_status
    ) VALUES (
      'bybit', 'bybit', 'spot', 'trades', 'websocket', 'private_research',
      'NG', 'terms-test', 'approved'
    );
    RAISE EXCEPTION 'Expected approved entitlement without evidence to fail';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;

INSERT INTO vie.provider_entitlements (
  provider, venue, product_type, dataset, access_channel, purpose,
  territory_code, terms_version, rights_status, evidence_uri, reviewed_at
) VALUES (
  'binance', 'binance', 'spot', 'trades', 'websocket', 'private_research',
  'NG', 'terms-fixture-v1', 'approved', 'https://example.invalid/rights-record', now()
);

INSERT INTO vie.venue_instrument_mappings (
  venue, product_type, venue_instrument_id, canonical_instrument_id,
  source_quantity_unit, mapping_version, mapping_status,
  mapping_evidence_uri, verified_at
) VALUES (
  'binance', 'spot', 'BTCUSDT', 'BTC/USDT',
  'base_asset', 'binance-spot-v1', 'verified',
  'https://example.invalid/mapping', now()
);

INSERT INTO vie.venue_instrument_mappings (
  venue, product_type, venue_instrument_id, canonical_instrument_id,
  source_quantity_unit, contract_size_in_base_asset, mapping_version,
  mapping_status, mapping_evidence_uri, verified_at
) VALUES (
  'bybit', 'linear_perpetual', 'BTCUSDT', 'BTC/USDT',
  'contracts', 0.001, 'bybit-linear-v1', 'verified',
  'https://example.invalid/contract-spec', now()
);

DO $$
BEGIN
  BEGIN
    INSERT INTO vie.venue_instrument_mappings (
      venue, product_type, venue_instrument_id, canonical_instrument_id,
      source_quantity_unit, mapping_version, mapping_status,
      mapping_evidence_uri, verified_at
    ) VALUES (
      'bybit', 'linear_perpetual', 'ETHUSDT', 'BTC/USDT',
      'contracts', 'bad-contract-v1', 'verified',
      'https://example.invalid/contract-spec', now()
    );
    RAISE EXCEPTION 'Expected verified contract mapping without multiplier to fail';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;

INSERT INTO vie.market_aggregates_1m (
  mapping_id, window_start, window_end, open_price, high_price, low_price,
  close_price, base_quantity, quote_turnover, trade_count, quote_asset,
  provenance, quality_status, is_complete, is_fresh, has_sequence_gap,
  event_coverage_ratio, source_event_time_max, last_received_at,
  mapping_version, adapter_version, aggregation_version
)
SELECT
  mapping_id, '2026-12-01 09:00:00+00', '2026-12-01 09:01:00+00',
  100, 101, 99, 100.5, 0.01, 1.005, 3, 'USDT',
  'trade_derived', 'valid', true, true, false, 1,
  '2026-12-01 09:00:59+00', '2026-12-01 09:01:01+00',
  'binance-spot-v1', 'binance-aggtrade-v1', 'agg-1m-v1'
FROM vie.venue_instrument_mappings
WHERE venue = 'binance' AND venue_instrument_id = 'BTCUSDT';

DO $$
BEGIN
  BEGIN
    INSERT INTO vie.market_aggregates_1m (
      mapping_id, window_start, window_end, quote_asset,
      provenance, quality_status, is_complete, is_fresh, has_sequence_gap,
      event_coverage_ratio, mapping_version, adapter_version, aggregation_version
    )
    SELECT
      mapping_id, '2026-12-01 09:00:00+00', '2026-12-01 09:01:00+00', 'USDT',
      'trade_derived', 'valid', true, true, false, 1,
      'binance-spot-v1', 'fixture', 'fixture'
    FROM vie.venue_instrument_mappings
    WHERE venue = 'binance' AND venue_instrument_id = 'BTCUSDT';
    RAISE EXCEPTION 'Expected duplicate one-minute aggregate to fail';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END;
$$;


-- A valid aggregate must explicitly provide complete 100% coverage; CHECK NULL is not sufficient.
DO $block$
BEGIN
  BEGIN
    INSERT INTO vie.market_aggregates_1m (
      mapping_id, window_start, window_end, quote_asset,
      provenance, quality_status, is_complete, is_fresh, has_sequence_gap,
      event_coverage_ratio, mapping_version, adapter_version, aggregation_version
    )
    SELECT
      mapping_id, '2026-12-01 09:05:00+00', '2026-12-01 09:06:00+00', 'USDT',
      'trade_derived', 'valid', true, true, false, NULL,
      'binance-spot-v1', 'fixture', 'fixture'
    FROM vie.venue_instrument_mappings
    WHERE venue = 'binance' AND venue_instrument_id = 'BTCUSDT';
    RAISE EXCEPTION 'Expected valid aggregate with NULL coverage to fail';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$block$;

-- Insufficient baseline samples must be representable and cannot contain a mean.
INSERT INTO vie.baseline_snapshots (
  mapping_id, observation_window_start, observation_window_end,
  timeframe_seconds, lookback_calendar_days, statistic, quote_asset,
  baseline_quote_turnover, eligible_sample_count, minimum_eligible_samples,
  alignment_policy_version, partial_current_window_policy, baseline_status,
  excluded_window_reasons, calculation_version
)
SELECT
  mapping_id, '2026-12-01 09:01:00+00', '2026-12-01 09:02:00+00',
  60, 7, 'arithmetic_mean', 'USDT', NULL, 3, 10,
  'alignment-pending-v1', 'exclude', 'insufficient_sample',
  '{"missing": 4}'::jsonb, 'baseline-v1'
FROM vie.venue_instrument_mappings
WHERE venue = 'binance' AND venue_instrument_id = 'BTCUSDT';

-- A zero arithmetic mean is representable; downstream RVOL logic must guard divide-by-zero.
INSERT INTO vie.baseline_snapshots (
  mapping_id, observation_window_start, observation_window_end,
  timeframe_seconds, lookback_calendar_days, statistic, quote_asset,
  baseline_quote_turnover, eligible_sample_count, minimum_eligible_samples,
  alignment_policy_version, partial_current_window_policy, baseline_status,
  excluded_window_reasons, calculation_version
)
SELECT
  mapping_id, '2026-12-01 09:02:00+00', '2026-12-01 09:03:00+00',
  60, 7, 'arithmetic_mean', 'USDT', 0, 10, 10,
  'alignment-pending-v1', 'exclude', 'ready', '{}'::jsonb, 'baseline-v1'
FROM vie.venue_instrument_mappings
WHERE venue = 'binance' AND venue_instrument_id = 'BTCUSDT';

DO $$
BEGIN
  BEGIN
    INSERT INTO vie.baseline_snapshots (
      mapping_id, observation_window_start, observation_window_end,
      timeframe_seconds, lookback_calendar_days, statistic, quote_asset,
      baseline_quote_turnover, eligible_sample_count, minimum_eligible_samples,
      alignment_policy_version, partial_current_window_policy, baseline_status,
      excluded_window_reasons, calculation_version
    )
    SELECT
      mapping_id, '2026-12-01 09:03:00+00', '2026-12-01 09:04:00+00',
      60, 7, 'arithmetic_mean', 'USDT', 10, 2, 10,
      'alignment-pending-v1', 'exclude', 'ready', '{}'::jsonb, 'bad-ready-v1'
    FROM vie.venue_instrument_mappings
    WHERE venue = 'binance' AND venue_instrument_id = 'BTCUSDT';
    RAISE EXCEPTION 'Expected ready baseline with insufficient samples to fail';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;

INSERT INTO vie.strategy_definitions (strategy_id, strategy_name, strategy_family, description)
VALUES ('VIE-S01', 'Trend continuation with volume-confirmed range breakout', 'trend_continuation', 'Research candidate fixture');

INSERT INTO vie.strategy_versions (
  strategy_id, strategy_version, rule_specification, parameter_specification, status
) VALUES (
  'VIE-S01', 'research-0', '{"state":"candidate"}'::jsonb, '{"parameters":"not-approved"}'::jsonb, 'research'
);

INSERT INTO vie.evidence_snapshots (evidence_type, source_references, evidence_payload)
VALUES ('fixture', '[]'::jsonb, '{"fixture":true}'::jsonb);

INSERT INTO vie.signals (
  deduplication_key, strategy_id, strategy_version, mapping_id, direction,
  signal_state, timeframe_seconds, entry_type, entry_price, stop_price,
  target_prices, invalidation_rule_version, issued_at, expires_at, evidence_snapshot_id
)
SELECT
  'fixture-signal-1', 'VIE-S01', 'research-0', m.mapping_id, 'long',
  'developing', 60, 'reference', 100, 99,
  '[{"price":"102","label":"T1"}]'::jsonb, 'invalidation-research-0',
  now(), now() + interval '5 minutes', e.evidence_snapshot_id
FROM vie.venue_instrument_mappings m
CROSS JOIN vie.evidence_snapshots e
WHERE m.venue = 'binance' AND m.venue_instrument_id = 'BTCUSDT'
  AND e.evidence_type = 'fixture';

INSERT INTO vie.signal_events (signal_id, event_type, to_state, event_time, event_payload)
SELECT signal_id, 'created', 'developing', now(), '{"reason":"smoke-test"}'::jsonb
FROM vie.signals WHERE deduplication_key = 'fixture-signal-1';

DO $$
BEGIN
  BEGIN
    UPDATE vie.signal_events SET event_type = 'mutated' WHERE event_type = 'created';
    RAISE EXCEPTION 'Expected signal event update to fail';
  EXCEPTION WHEN SQLSTATE '55000' THEN
    NULL;
  END;
END;
$$;

INSERT INTO vie.notification_outbox (
  signal_id, notification_type, channel, recipient_key, template_version,
  idempotency_key, priority, notification_payload
)
SELECT
  signal_id, 'signal_developing', 'telegram', 'owner', 'telegram-v1',
  'fixture-notification-1', 'medium', '{"text":"fixture"}'::jsonb
FROM vie.signals WHERE deduplication_key = 'fixture-signal-1';

INSERT INTO vie.notification_attempts (
  notification_id, outcome, provider_response_metadata
)
SELECT notification_id, 'sent', '{"message_id":"fixture"}'::jsonb
FROM vie.notification_outbox WHERE idempotency_key = 'fixture-notification-1';

INSERT INTO vie.watchlists (owner_key, watchlist_name) VALUES ('owner', 'fixture-watchlist');

INSERT INTO vie.watchlist_members (watchlist_id, mapping_id)
SELECT w.watchlist_id, m.mapping_id
FROM vie.watchlists w
CROSS JOIN vie.venue_instrument_mappings m
WHERE w.watchlist_name = 'fixture-watchlist'
  AND m.venue = 'binance'
  AND m.venue_instrument_id = 'BTCUSDT';

INSERT INTO vie.owner_preferences (preference_key, preference_value)
VALUES ('notifications', '{"telegram":true}'::jsonb);

INSERT INTO vie.audit_events (event_type, entity_type, entity_id, event_payload)
VALUES ('schema_smoke_test', 'database', 'vie', '{"ok":true}'::jsonb);


DO $block$
BEGIN
  BEGIN
    UPDATE vie.baseline_snapshots SET calculation_version = 'mutated'
    WHERE calculation_version = 'baseline-v1';
    RAISE EXCEPTION 'Expected baseline snapshot update to fail';
  EXCEPTION WHEN SQLSTATE '55000' THEN
    NULL;
  END;

  BEGIN
    UPDATE vie.evidence_snapshots SET evidence_type = 'mutated'
    WHERE evidence_type = 'fixture';
    RAISE EXCEPTION 'Expected evidence snapshot update to fail';
  EXCEPTION WHEN SQLSTATE '55000' THEN
    NULL;
  END;

  BEGIN
    UPDATE vie.audit_events SET event_type = 'mutated'
    WHERE event_type = 'schema_smoke_test';
    RAISE EXCEPTION 'Expected audit event update to fail';
  EXCEPTION WHEN SQLSTATE '55000' THEN
    NULL;
  END;
END;
$block$;

DO $block$
DECLARE
  table_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO table_count
  FROM information_schema.tables
  WHERE table_schema = 'vie' AND table_type = 'BASE TABLE';

  IF table_count < 15 THEN
    RAISE EXCEPTION 'Expected at least 15 VIE tables; found %', table_count;
  END IF;
END;
$block$;

-- Complete RPI breakdown: all components sum exactly to total quote turnover.
INSERT INTO vie.market_aggregates_1m (
  mapping_id, window_start, window_end, open_price, high_price, low_price,
  close_price, base_quantity, quote_turnover, trade_count, quote_asset,
  provenance, quality_status, is_complete, is_fresh, has_sequence_gap,
  event_coverage_ratio, source_event_time_max, last_received_at,
  mapping_version, adapter_version, aggregation_version,
  rpi_classification_status, rpi_quote_turnover,
  non_rpi_quote_turnover, rpi_unclassified_quote_turnover
)
SELECT
  mapping_id, '2026-12-01 09:07:00+00', '2026-12-01 09:08:00+00',
  100, 101, 99, 100.5, 0.01, 1.005, 3, 'USDT',
  'trade_derived', 'valid', true, true, false, 1,
  '2026-12-01 09:07:59+00', '2026-12-01 09:08:01+00',
  'binance-spot-v1', 'bybit-v5-publictrade-v2', 'agg-1m-v1',
  'complete', 0.1, 0.905, 0
FROM vie.venue_instrument_mappings
WHERE venue = 'binance' AND venue_instrument_id = 'BTCUSDT';

-- Partial flag coverage preserves unknown notional instead of allocating it.
INSERT INTO vie.market_aggregates_1m (
  mapping_id, window_start, window_end, open_price, high_price, low_price,
  close_price, base_quantity, quote_turnover, trade_count, quote_asset,
  provenance, quality_status, is_complete, is_fresh, has_sequence_gap,
  event_coverage_ratio, source_event_time_max, last_received_at,
  mapping_version, adapter_version, aggregation_version,
  rpi_classification_status, rpi_quote_turnover,
  non_rpi_quote_turnover, rpi_unclassified_quote_turnover
)
SELECT
  mapping_id, '2026-12-01 09:08:00+00', '2026-12-01 09:09:00+00',
  100, 101, 99, 100.5, 0.01, 1.005, 3, 'USDT',
  'trade_derived', 'valid', true, true, false, 1,
  '2026-12-01 09:08:59+00', '2026-12-01 09:09:01+00',
  'binance-spot-v1', 'bybit-v5-publictrade-v2', 'agg-1m-v1',
  'partial', 0.1, 0.5, 0.405
FROM vie.venue_instrument_mappings
WHERE venue = 'binance' AND venue_instrument_id = 'BTCUSDT';

DO $block$
BEGIN
  BEGIN
    INSERT INTO vie.market_aggregates_1m (
      mapping_id, window_start, window_end, quote_asset,
      provenance, quality_status, is_complete, is_fresh, has_sequence_gap,
      event_coverage_ratio, mapping_version, adapter_version, aggregation_version,
      rpi_classification_status, rpi_quote_turnover,
      non_rpi_quote_turnover, rpi_unclassified_quote_turnover
    )
    SELECT
      mapping_id, '2026-12-01 09:09:00+00', '2026-12-01 09:10:00+00', 'USDT',
      'trade_derived', 'degraded', false, true, false, 0.8,
      'binance-spot-v1', 'fixture', 'fixture',
      'complete', 1, 1, 0
    FROM vie.venue_instrument_mappings
    WHERE venue = 'binance' AND venue_instrument_id = 'BTCUSDT';
    RAISE EXCEPTION 'Expected inconsistent RPI sum to fail';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$block$;
