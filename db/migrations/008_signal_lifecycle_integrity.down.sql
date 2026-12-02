-- Reverse migration 008 (disposable databases only). Restores the 004 lifecycle
-- functions, drops the integrity triggers/functions and the fingerprint columns.
-- Signal and event rows are untouched.
DROP TRIGGER signal_events_projection_integrity ON vie.signal_events;
DROP TRIGGER signals_projection_integrity ON vie.signals;
DROP FUNCTION vie.check_signal_projection();
DROP FUNCTION vie.signal_projection_mismatch(UUID);
CREATE OR REPLACE FUNCTION vie.enforce_signal_event_sequence() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  sig RECORD;
BEGIN
  IF NEW.sequence_no IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT last_event_sequence, signal_state, lifecycle_version INTO sig FROM vie.signals WHERE signal_id = NEW.signal_id FOR UPDATE;
  IF sig.lifecycle_version IS NULL THEN
    RAISE EXCEPTION 'Typed events require a typed signal' USING ERRCODE = '23514';
  END IF;
  IF NEW.sequence_no <> sig.last_event_sequence + 1 THEN
    RAISE EXCEPTION 'Signal event sequence % does not follow %', NEW.sequence_no, sig.last_event_sequence USING ERRCODE = '23514';
  END IF;
  IF sig.signal_state IN ('stopped', 'exited', 'expired', 'invalidated', 'cancelled') THEN
    RAISE EXCEPTION 'Signal is terminal (%)', sig.signal_state USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP FUNCTION vie.signal_event_violation(vie.signal_events);
DROP FUNCTION vie.signal_history_state(UUID, INTEGER);
CREATE OR REPLACE FUNCTION vie.protect_signal_issuance() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Signals are never deleted' USING ERRCODE = '55000';
  END IF;
  IF (NEW.signal_id, NEW.deduplication_key, NEW.strategy_id, NEW.strategy_version, NEW.mapping_id,
      NEW.candle_series_id, NEW.record_class, NEW.research_run_id, NEW.direction, NEW.timeframe_seconds,
      NEW.entry_type, NEW.entry_price, NEW.stop_price, NEW.target_prices, NEW.risk_reward, NEW.quality_score,
      NEW.quality_score_definition, NEW.invalidation_rule_version, NEW.issued_at, NEW.expires_at,
      NEW.evidence_snapshot_id, NEW.created_at, NEW.source_candle_open_time, NEW.config_hash,
      NEW.data_snapshot_ref, NEW.signal_quantity, NEW.entry_deadline, NEW.lifecycle_version)
     IS DISTINCT FROM
     (OLD.signal_id, OLD.deduplication_key, OLD.strategy_id, OLD.strategy_version, OLD.mapping_id,
      OLD.candle_series_id, OLD.record_class, OLD.research_run_id, OLD.direction, OLD.timeframe_seconds,
      OLD.entry_type, OLD.entry_price, OLD.stop_price, OLD.target_prices, OLD.risk_reward, OLD.quality_score,
      OLD.quality_score_definition, OLD.invalidation_rule_version, OLD.issued_at, OLD.expires_at,
      OLD.evidence_snapshot_id, OLD.created_at, OLD.source_candle_open_time, OLD.config_hash,
      OLD.data_snapshot_ref, OLD.signal_quantity, OLD.entry_deadline, OLD.lifecycle_version) THEN
    RAISE EXCEPTION 'Signal issuance fields (including the initial stop) are immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.lifecycle_version IS NOT NULL AND NEW.last_event_sequence <> OLD.last_event_sequence + 1 THEN
    RAISE EXCEPTION 'A typed signal projection changes only with exactly one appended event' USING ERRCODE = '55000';
  END IF;
  IF OLD.signal_state IN ('stopped', 'exited', 'expired', 'invalidated', 'cancelled') AND OLD.lifecycle_version IS NOT NULL THEN
    RAISE EXCEPTION 'Terminal signals cannot change' USING ERRCODE = '55000';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

ALTER TABLE vie.signals DROP CONSTRAINT signals_fingerprint_versioned, DROP COLUMN issuance_fingerprint_version, DROP COLUMN issuance_fingerprint;

DELETE FROM vie.schema_migrations WHERE version = '008_signal_lifecycle_integrity';
