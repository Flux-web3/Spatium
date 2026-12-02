-- Migration 008 direct-SQL enforcement: every statement goes straight to the
-- database (no repository). Each rejected case runs in a subtransaction with
-- deferred constraints forced immediate, and must fail with the named reason.
CREATE FUNCTION pg_temp.expect_reject(label TEXT, stmt TEXT, pattern TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
    SET CONSTRAINTS ALL IMMEDIATE;
    RAISE EXCEPTION 'SMOKE8_NOT_REJECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'SMOKE8_NOT_REJECTED' THEN
      RAISE EXCEPTION 'smoke_008 [%]: statement was accepted but must be rejected', label;
    ELSIF SQLERRM !~ pattern THEN
      RAISE EXCEPTION 'smoke_008 [%]: rejected for the wrong reason: %', label, SQLERRM;
    END IF;
  END;
  SET CONSTRAINTS ALL DEFERRED;
END;
$$;

CREATE FUNCTION pg_temp.ev(k TEXT, typ TEXT, fs TEXT, ts TEXT, at TEXT, payload TEXT, seq INT, ekey TEXT, candle TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('INSERT INTO vie.signal_events (signal_id, event_type, from_state, to_state, event_time, event_payload, sequence_no, event_key, source_candle_open_time)
                 SELECT signal_id, %L, %L, %L, %L::timestamptz, %L::jsonb, %s, %L, %L::timestamptz FROM vie.signals WHERE deduplication_key = %L',
                typ, fs, ts, at, payload, seq, ekey, candle, k)
$$;

DO $$
DECLARE
  adj TEXT := '{"previous_stop":"90","new_stop":"95","reason":"trail","rule":"atr","reference_price":"104"}';
BEGIN
  -- Seeded history is valid and reconciled.
  IF (SELECT count(*) FROM vie.signals WHERE deduplication_key LIKE 'smoke8-%' AND vie.signal_projection_mismatch(signal_id) IS NOT NULL) <> 0 THEN
    RAISE EXCEPTION 'smoke_008: seeded projections must reconcile';
  END IF;
  IF (SELECT count(*) FROM vie.signals WHERE deduplication_key LIKE 'smoke8-%' AND issuance_fingerprint IS NULL) <> 4 THEN
    RAISE EXCEPTION 'smoke_008: pre-008 rows must have no fingerprint (nothing rewritten)';
  END IF;

  -- Event-level rejections (smoke8-active: active, stop 90, qty 1, last seq 1 at 01:30).
  PERFORM pg_temp.expect_reject('wrong from_state', pg_temp.ev('smoke8-active', 'stop_adjusted', 'qualified', 'active', '2026-01-01T02:00:00Z', adj, 2, 'x1', '2026-01-01T01:00:00Z'), 'from_state_mismatch');
  PERFORM pg_temp.expect_reject('illegal transition', pg_temp.ev('smoke8-active', 'entry_filled', 'active', 'active', '2026-01-01T02:00:00Z', '{"reference_price":"100","fill_price":"100"}', 2, 'x2', NULL), 'illegal_transition');
  PERFORM pg_temp.expect_reject('sequence gap', pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', adj, 3, 'x3', '2026-01-01T01:00:00Z'), 'does not follow');
  PERFORM pg_temp.expect_reject('sequence replay', pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', adj, 1, 'x4', '2026-01-01T01:00:00Z'), 'does not follow');
  PERFORM pg_temp.expect_reject('event key reuse', pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', adj, 2, 'smoke8-active:1', '2026-01-01T01:00:00Z'), 'signal_events_key_unique');
  PERFORM pg_temp.expect_reject('earlier timestamp', pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T01:15:00Z', adj, 2, 'x5', '2026-01-01T01:00:00Z'), 'event_time_before_previous_event');
  PERFORM pg_temp.expect_reject('after terminal', pg_temp.ev('smoke8-exited', 'rule_exit', 'exited', 'exited', '2026-01-01T05:00:00Z', '{"reason":"r","reference_price":"1","fill_price":"1","quantity":"0"}', 5, 'x6', NULL), 'terminal');
  PERFORM pg_temp.expect_reject('expiry before deadline', pg_temp.ev('smoke8-qualified', 'expired', 'qualified', 'expired', '2026-01-01T02:59:59Z', '{"reason":"entry_window_elapsed"}', 1, 'x7', NULL), 'expired_before_deadline');
  PERFORM pg_temp.expect_reject('entry after deadline', pg_temp.ev('smoke8-qualified', 'entry_filled', 'qualified', 'active', '2026-01-01T03:00:01Z', '{"reference_price":"100","fill_price":"100"}', 1, 'x8', NULL), 'entry_after_deadline');
  PERFORM pg_temp.expect_reject('stop adjust before entry', pg_temp.ev('smoke8-qualified', 'stop_adjusted', 'qualified', 'active', '2026-01-01T02:00:00Z', adj, 1, 'x9', '2026-01-01T01:00:00Z'), 'illegal_transition');
  PERFORM pg_temp.expect_reject('previous != effective stop', pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', '{"previous_stop":"89","new_stop":"95","reason":"t","rule":"r","reference_price":"104"}', 2, 'x10', '2026-01-01T01:00:00Z'), 'previous_stop_not_effective_stop');
  PERFORM pg_temp.expect_reject('loosening stop', pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', '{"previous_stop":"90","new_stop":"89","reason":"t","rule":"r","reference_price":"104"}', 2, 'x11', '2026-01-01T01:00:00Z'), 'stop_not_tightened');
  PERFORM pg_temp.expect_reject('unchanged stop', pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', '{"previous_stop":"90","new_stop":"90.0","reason":"t","rule":"r","reference_price":"104"}', 2, 'x12', '2026-01-01T01:00:00Z'), 'stop_not_tightened');
  PERFORM pg_temp.expect_reject('stop >= reference', pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', '{"previous_stop":"90","new_stop":"104","reason":"t","rule":"r","reference_price":"104"}', 2, 'x13', '2026-01-01T01:00:00Z'), 'stop_not_below_reference');
  PERFORM pg_temp.expect_reject('missing source candle', pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', adj, 2, 'x14', NULL), 'missing_source_candle');
  PERFORM pg_temp.expect_reject('stale source candle', pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', adj, 2, 'x15', '2026-01-01T00:00:00Z'), 'stale_source_candle');
  PERFORM pg_temp.expect_reject('partial remaining mismatch', pg_temp.ev('smoke8-active', 'partial_exit', 'active', 'active', '2026-01-01T02:00:00Z', '{"quantity":"0.4","remaining_quantity":"0.5","reference_price":"101","fill_price":"101","reason":"t1"}', 2, 'x16', NULL), 'remaining_quantity_mismatch');
  PERFORM pg_temp.expect_reject('partial closes all', pg_temp.ev('smoke8-active', 'partial_exit', 'active', 'active', '2026-01-01T02:00:00Z', '{"quantity":"1","remaining_quantity":"0.000001","reference_price":"101","fill_price":"101","reason":"t1"}', 2, 'x17', NULL), 'partial_exit_closes_position');
  PERFORM pg_temp.expect_reject('final quantity mismatch', pg_temp.ev('smoke8-active', 'rule_exit', 'active', 'exited', '2026-01-01T02:00:00Z', '{"reason":"r","reference_price":"101","fill_price":"101","quantity":"0.5"}', 2, 'x18', NULL), 'final_quantity_mismatch');
  PERFORM pg_temp.expect_reject('stop price != effective', pg_temp.ev('smoke8-active', 'stop_hit', 'active', 'stopped', '2026-01-01T02:00:00Z', '{"stop_kind":"initial","stop_price":"89","fill_price":"89","quantity":"1"}', 2, 'x19', NULL), 'stop_price_not_effective_stop');
  PERFORM pg_temp.expect_reject('wrong stop kind', pg_temp.ev('smoke8-active', 'stop_hit', 'active', 'stopped', '2026-01-01T02:00:00Z', '{"stop_kind":"trailing","stop_price":"90","fill_price":"90","quantity":"1"}', 2, 'x20', NULL), 'stop_kind_mismatch');
  PERFORM pg_temp.expect_reject('stop fill better than stop', pg_temp.ev('smoke8-active', 'stop_hit', 'active', 'stopped', '2026-01-01T02:00:00Z', '{"stop_kind":"initial","stop_price":"90","fill_price":"90.5","quantity":"1"}', 2, 'x21', NULL), 'stop_fill_better_than_stop');
  PERFORM pg_temp.expect_reject('wrong trailing kind after adjust', 'SELECT 1; ' ||
    pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', adj, 2, 'x22a', '2026-01-01T01:00:00Z') ||
    '; UPDATE vie.signals SET current_stop_price = 95, last_event_sequence = 2 WHERE deduplication_key = ''smoke8-active''; ' ||
    pg_temp.ev('smoke8-active', 'stop_hit', 'active', 'stopped', '2026-01-01T03:00:00Z', '{"stop_kind":"initial","stop_price":"95","fill_price":"95","quantity":"1"}', 3, 'x22b', NULL),
    'stop_kind_mismatch');

  -- Projection reconciliation (deferred to commit; forced immediate here).
  PERFORM pg_temp.expect_reject('projection changed without event',
    'UPDATE vie.signals SET current_stop_price = 95 WHERE deduplication_key = ''smoke8-active''', 'exactly one appended event');
  PERFORM pg_temp.expect_reject('projection advanced without event',
    'UPDATE vie.signals SET current_stop_price = 95, last_event_sequence = 2 WHERE deduplication_key = ''smoke8-active''', 'inconsistent with its event history');
  PERFORM pg_temp.expect_reject('event without projection',
    pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', adj, 2, 'x23', '2026-01-01T01:00:00Z'), 'inconsistent with its event history');
  PERFORM pg_temp.expect_reject('wrong projection',
    pg_temp.ev('smoke8-active', 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z', adj, 2, 'x24', '2026-01-01T01:00:00Z') ||
    '; UPDATE vie.signals SET current_stop_price = 94, last_event_sequence = 2 WHERE deduplication_key = ''smoke8-active''', 'current_stop');
  PERFORM pg_temp.expect_reject('mismatched terminal reason',
    pg_temp.ev('smoke8-active', 'rule_exit', 'active', 'exited', '2026-01-01T02:00:00Z', '{"reason":"s05_rule_exit","reference_price":"101","fill_price":"101","quantity":"1"}', 2, 'x25', NULL) ||
    '; UPDATE vie.signals SET signal_state = ''exited'', closed_quantity = 1, remaining_quantity = 0, last_event_sequence = 2, terminal_reason = ''other'' WHERE deduplication_key = ''smoke8-active''',
    'terminal_reason');

  -- Append-only history.
  PERFORM pg_temp.expect_reject('history edit', 'UPDATE vie.signal_events SET event_payload = ''{"reason":"x"}'' WHERE event_key = ''smoke8-exited:4''', 'append-only');
  PERFORM pg_temp.expect_reject('history delete', 'DELETE FROM vie.signal_events WHERE event_key = ''smoke8-exited:4''', 'append-only');
  PERFORM pg_temp.expect_reject('signal delete', 'DELETE FROM vie.signals WHERE deduplication_key = ''smoke8-exited''', 'never deleted');

  -- Fingerprint: NULL -> value once (projection untouched); then immutable.
  UPDATE vie.signals SET issuance_fingerprint = repeat('b', 64), issuance_fingerprint_version = 'vie-issuance-fingerprint-v1'
  WHERE deduplication_key = 'smoke8-legacy';
  PERFORM pg_temp.expect_reject('fingerprint rewrite', 'UPDATE vie.signals SET issuance_fingerprint = repeat(''c'', 64) WHERE deduplication_key = ''smoke8-legacy''', 'immutable once established');
  PERFORM pg_temp.expect_reject('fingerprint without version', 'UPDATE vie.signals SET issuance_fingerprint = repeat(''c'', 64) WHERE deduplication_key = ''smoke8-qualified''', 'signals_fingerprint_versioned');
  PERFORM pg_temp.expect_reject('fingerprint set with projection change',
    'UPDATE vie.signals SET issuance_fingerprint = repeat(''d'', 64), issuance_fingerprint_version = ''v'', current_stop_price = 91 WHERE deduplication_key = ''smoke8-qualified''', 'exactly one appended event');
  PERFORM pg_temp.expect_reject('issuance field change', 'UPDATE vie.signals SET stop_price = 89 WHERE deduplication_key = ''smoke8-qualified''', 'immutable');
END;
$$;

-- Accepted path: a valid trailing adjustment plus its projection, committed for real.
-- Event and projection must share one transaction (checked at COMMIT).
BEGIN;
INSERT INTO vie.signal_events (signal_id, event_type, from_state, to_state, event_time, event_payload, sequence_no, event_key, source_candle_open_time)
SELECT signal_id, 'stop_adjusted', 'active', 'active', '2026-01-01T02:00:00Z',
  '{"previous_stop":"90","new_stop":"95.50","reason":"trail","rule":"atr","reference_price":"104"}', 2, 'smoke8-active:2', '2026-01-01T01:00:00Z'
FROM vie.signals WHERE deduplication_key = 'smoke8-active';
UPDATE vie.signals SET current_stop_price = 95.5, last_event_sequence = 2 WHERE deduplication_key = 'smoke8-active';
COMMIT;
-- Valid expiry at exactly the deadline.
BEGIN;
INSERT INTO vie.signal_events (signal_id, event_type, from_state, to_state, event_time, event_payload, sequence_no, event_key, source_candle_open_time)
SELECT signal_id, 'expired', 'qualified', 'expired', '2026-01-01T03:00:00Z', '{"reason":"entry_window_elapsed"}', 1, 'smoke8-qualified:1', NULL
FROM vie.signals WHERE deduplication_key = 'smoke8-qualified';
UPDATE vie.signals SET signal_state = 'expired', last_event_sequence = 1, terminal_reason = 'entry_window_elapsed' WHERE deduplication_key = 'smoke8-qualified';
COMMIT;

DO $$
BEGIN
  IF (SELECT current_stop_price FROM vie.signals WHERE deduplication_key = 'smoke8-active') <> 95.5 THEN RAISE EXCEPTION 'smoke_008: accepted adjustment missing'; END IF;
  IF (SELECT count(*) FROM vie.signal_events e JOIN vie.signals s USING (signal_id) WHERE s.deduplication_key LIKE 'smoke8-%') <> 7 THEN
    RAISE EXCEPTION 'smoke_008: rejected statements must leave no events behind';
  END IF;
  IF (SELECT count(*) FROM vie.signals WHERE deduplication_key LIKE 'smoke8-%' AND vie.signal_projection_mismatch(signal_id) IS NOT NULL) <> 0 THEN
    RAISE EXCEPTION 'smoke_008: projections must still reconcile';
  END IF;
END;
$$;
