-- Seeded BEFORE migration 008 (schema at 007): valid typed signals with real
-- lifecycle histories, so 008 is applied, reversed and re-applied over
-- populated data. 008's up-validation must accept all of them unchanged.
INSERT INTO vie.strategy_definitions (strategy_id, strategy_name, strategy_family, strategy_status, description)
VALUES ('VIE-SMOKE8', 'VIE-SMOKE8', 'research', 'research', 'migration 008 smoke') ON CONFLICT (strategy_id) DO NOTHING;
INSERT INTO vie.strategy_versions (strategy_id, strategy_version, rule_specification, parameter_specification, status)
VALUES ('VIE-SMOKE8', 'v1', '{}'::jsonb, '{}'::jsonb, 'research') ON CONFLICT DO NOTHING;
INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider)
VALUES ('bybit', 'spot', 'ETHUSDT', '1h', 'fixture', 'smoke8-fixture');
INSERT INTO vie.evidence_snapshots (evidence_type, source_references, evidence_payload)
VALUES ('signal_issuance', '["smoke8"]'::jsonb, '{"fixture":"smoke8"}'::jsonb);

-- Typed signals: issued 01:00, source candle 00:00, deadline 03:00, entry ref 100, stop 90, qty 1.
INSERT INTO vie.signals (
  deduplication_key, strategy_id, strategy_version, mapping_id, candle_series_id, record_class, research_run_id,
  direction, signal_state, timeframe_seconds, entry_type, entry_price, stop_price, target_prices,
  invalidation_rule_version, issued_at, expires_at, evidence_snapshot_id, source_candle_open_time, config_hash,
  data_snapshot_ref, signal_quantity, entry_deadline, lifecycle_version, current_stop_price, closed_quantity,
  remaining_quantity, last_event_sequence)
SELECT k, 'VIE-SMOKE8', 'v1', NULL, cs.series_id, 'forward_shadow', NULL, 'long', 'qualified', 3600, 'next_candle_open', 100, 90, '[]'::jsonb,
  'v1:rule_exit', '2026-01-01T01:00:00Z', '2026-01-01T03:00:00Z', e.evidence_snapshot_id, '2026-01-01T00:00:00Z', repeat('a', 64),
  'smoke8-snapshot', 1, '2026-01-01T03:00:00Z', 'vie-signal-lifecycle-v1', 90, 0, 1, 0
FROM (VALUES ('smoke8-exited'), ('smoke8-active'), ('smoke8-qualified'), ('smoke8-legacy')) AS v(k)
CROSS JOIN vie.candle_series cs CROSS JOIN vie.evidence_snapshots e
WHERE cs.provider = 'smoke8-fixture' AND e.evidence_payload = '{"fixture":"smoke8"}'::jsonb;

-- smoke8-exited: entry -> trailing stop -> partial -> rule exit.
INSERT INTO vie.signal_events (signal_id, event_type, from_state, to_state, event_time, event_payload, sequence_no, event_key, source_candle_open_time)
SELECT signal_id, 'entry_filled', 'qualified', 'active', '2026-01-01T01:00:00Z', '{"reference_price":"100","fill_price":"100.1"}', 1, 'smoke8-exited:1', NULL
FROM vie.signals WHERE deduplication_key = 'smoke8-exited';
UPDATE vie.signals SET signal_state = 'active', last_event_sequence = 1 WHERE deduplication_key = 'smoke8-exited';
INSERT INTO vie.signal_events (signal_id, event_type, from_state, to_state, event_time, event_payload, sequence_no, event_key, source_candle_open_time)
SELECT signal_id, 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z',
  '{"previous_stop":"90","new_stop":"95","reason":"trail","rule":"atr","reference_price":"104"}', 2, 'smoke8-exited:2', '2026-01-01T01:00:00Z'
FROM vie.signals WHERE deduplication_key = 'smoke8-exited';
UPDATE vie.signals SET current_stop_price = 95, last_event_sequence = 2 WHERE deduplication_key = 'smoke8-exited';
INSERT INTO vie.signal_events (signal_id, event_type, from_state, to_state, event_time, event_payload, sequence_no, event_key, source_candle_open_time)
SELECT signal_id, 'partial_exit', 'active', 'active', '2026-01-01T03:00:00Z',
  '{"quantity":"0.4","remaining_quantity":"0.6","reference_price":"106","fill_price":"105.9","reason":"t1"}', 3, 'smoke8-exited:3', NULL
FROM vie.signals WHERE deduplication_key = 'smoke8-exited';
UPDATE vie.signals SET closed_quantity = 0.4, remaining_quantity = 0.6, last_event_sequence = 3 WHERE deduplication_key = 'smoke8-exited';
INSERT INTO vie.signal_events (signal_id, event_type, from_state, to_state, event_time, event_payload, sequence_no, event_key, source_candle_open_time)
SELECT signal_id, 'rule_exit', 'active', 'exited', '2026-01-01T04:00:00Z',
  '{"reason":"s05_rule_exit","reference_price":"107","fill_price":"106.9","quantity":"0.6"}', 4, 'smoke8-exited:4', NULL
FROM vie.signals WHERE deduplication_key = 'smoke8-exited';
UPDATE vie.signals SET signal_state = 'exited', closed_quantity = 1, remaining_quantity = 0, last_event_sequence = 4, terminal_reason = 's05_rule_exit'
WHERE deduplication_key = 'smoke8-exited';

-- smoke8-active: entry only.
INSERT INTO vie.signal_events (signal_id, event_type, from_state, to_state, event_time, event_payload, sequence_no, event_key, source_candle_open_time)
SELECT signal_id, 'entry_filled', 'qualified', 'active', '2026-01-01T01:30:00Z', '{"reference_price":"100","fill_price":"100"}', 1, 'smoke8-active:1', NULL
FROM vie.signals WHERE deduplication_key = 'smoke8-active';
UPDATE vie.signals SET signal_state = 'active', last_event_sequence = 1 WHERE deduplication_key = 'smoke8-active';
