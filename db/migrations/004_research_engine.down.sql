-- Reverse migration 004. WARNING: lossy — drops candles, baselines, research
-- runs, evaluations and simulation ledgers, and deletes typed (lifecycle_version
-- set) or non-mapping signals together with their events. Disposable
-- databases only, or with an approved backup and rollback plan.

DROP TABLE vie.strategy_evaluations;
DROP TABLE vie.signal_simulation_legs;
DROP TABLE vie.signal_simulation_runs;
DROP VIEW vie.signal_effective_stop;

DROP TRIGGER signal_events_sequence_gate ON vie.signal_events;
DROP FUNCTION vie.enforce_signal_event_sequence();
DROP TRIGGER signals_protect_issuance ON vie.signals;
DROP FUNCTION vie.protect_signal_issuance();

-- Remove typed lifecycle rows (append-only triggers must be bypassed for removal).
ALTER TABLE vie.signal_events DISABLE TRIGGER signal_events_append_only;
DELETE FROM vie.notification_outbox WHERE signal_id IN (SELECT signal_id FROM vie.signals WHERE lifecycle_version IS NOT NULL OR mapping_id IS NULL);
DELETE FROM vie.signal_events WHERE sequence_no IS NOT NULL
   OR signal_id IN (SELECT signal_id FROM vie.signals WHERE lifecycle_version IS NOT NULL OR mapping_id IS NULL);
ALTER TABLE vie.signal_events ENABLE TRIGGER signal_events_append_only;
DELETE FROM vie.signals WHERE lifecycle_version IS NOT NULL OR mapping_id IS NULL;

ALTER TABLE vie.signal_events
  DROP CONSTRAINT signal_events_typed_payload,
  DROP CONSTRAINT signal_events_key_unique,
  DROP CONSTRAINT signal_events_sequence_unique,
  DROP COLUMN source_candle_open_time,
  DROP COLUMN event_key,
  DROP COLUMN sequence_no;

UPDATE vie.signals SET signal_state = 'invalidated' WHERE signal_state = 'exited';
ALTER TABLE vie.signals
  DROP CONSTRAINT signals_typed_lifecycle_complete,
  DROP CONSTRAINT signals_backtest_has_run,
  DROP CONSTRAINT signals_have_market_reference,
  DROP COLUMN updated_at,
  DROP COLUMN terminal_reason,
  DROP COLUMN last_event_sequence,
  DROP COLUMN remaining_quantity,
  DROP COLUMN closed_quantity,
  DROP COLUMN current_stop_price,
  DROP COLUMN lifecycle_version,
  DROP COLUMN entry_deadline,
  DROP COLUMN signal_quantity,
  DROP COLUMN data_snapshot_ref,
  DROP COLUMN config_hash,
  DROP COLUMN source_candle_open_time,
  DROP COLUMN candle_series_id,
  DROP COLUMN research_run_id,
  DROP COLUMN record_class,
  ALTER COLUMN mapping_id SET NOT NULL,
  DROP CONSTRAINT signals_signal_state_check,
  ADD CONSTRAINT signals_signal_state_check CHECK (
    signal_state IN (
      'observation', 'developing', 'qualified', 'triggered', 'active',
      'target_reached', 'stopped', 'invalidated', 'expired', 'cancelled', 'superseded'
    )
  );

DROP TABLE vie.research_runs;
DROP TABLE vie.volume_baseline_observations;
DROP TABLE vie.candle_conflicts;
DROP TABLE vie.market_candles;
DROP FUNCTION vie.validate_market_candle();
DROP TABLE vie.candle_series;
DROP FUNCTION vie.enforce_candle_series_rights();
DROP FUNCTION vie.timeframe_interval(TEXT);

DELETE FROM vie.schema_migrations WHERE version = '004_research_engine';
