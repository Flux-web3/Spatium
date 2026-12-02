-- SPATIUM migration 008: VIE-005 signal lifecycle integrity.
-- 1. Complete issuance fingerprint (set once; legacy NULL may be established
--    only after the repository proves an incoming request equivalent).
-- 2. Database-side validation of every typed lifecycle event against the
--    state rebuilt from the append-only event history (not the projection).
-- 3. Deferred, transaction-level reconciliation of the signal projection
--    against issuance + ordered events.
-- Additive: no historical row is rewritten. Existing typed signals must
-- already reconcile; otherwise the migration fails loudly.

ALTER TABLE vie.signals
  ADD COLUMN issuance_fingerprint TEXT CHECK (issuance_fingerprint IS NULL OR issuance_fingerprint ~ '^[0-9a-f]{64}$'),
  ADD COLUMN issuance_fingerprint_version TEXT,
  ADD CONSTRAINT signals_fingerprint_versioned CHECK ((issuance_fingerprint IS NULL) = (issuance_fingerprint_version IS NULL));

-- Issuance immutability, now including the fingerprint (NULL → value once, nothing else).
CREATE OR REPLACE FUNCTION vie.protect_signal_issuance() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  fingerprint_only BOOLEAN;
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
  IF OLD.issuance_fingerprint IS NOT NULL AND (NEW.issuance_fingerprint, NEW.issuance_fingerprint_version)
       IS DISTINCT FROM (OLD.issuance_fingerprint, OLD.issuance_fingerprint_version) THEN
    RAISE EXCEPTION 'The issuance fingerprint is immutable once established' USING ERRCODE = '55000';
  END IF;
  fingerprint_only := OLD.issuance_fingerprint IS NULL AND NEW.issuance_fingerprint IS NOT NULL
    AND (NEW.signal_state, NEW.current_stop_price, NEW.closed_quantity, NEW.remaining_quantity, NEW.last_event_sequence, NEW.terminal_reason)
        IS NOT DISTINCT FROM (OLD.signal_state, OLD.current_stop_price, OLD.closed_quantity, OLD.remaining_quantity, OLD.last_event_sequence, OLD.terminal_reason);
  IF NOT fingerprint_only THEN
    IF OLD.lifecycle_version IS NOT NULL AND NEW.last_event_sequence <> OLD.last_event_sequence + 1 THEN
      RAISE EXCEPTION 'A typed signal projection changes only with exactly one appended event' USING ERRCODE = '55000';
    END IF;
    IF OLD.signal_state IN ('stopped', 'exited', 'expired', 'invalidated', 'cancelled') AND OLD.lifecycle_version IS NOT NULL THEN
      RAISE EXCEPTION 'Terminal signals cannot change' USING ERRCODE = '55000';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- Lifecycle state rebuilt from the append-only event history up to (excluding) a sequence number.
CREATE FUNCTION vie.signal_history_state(p_signal UUID, p_before_sequence INTEGER)
RETURNS TABLE (state TEXT, effective_stop NUMERIC, closed_quantity NUMERIC, remaining_quantity NUMERIC, last_sequence INTEGER,
               last_event_time TIMESTAMPTZ, last_stop_candle TIMESTAMPTZ, adjusted BOOLEAN, terminal_reason TEXT, problem TEXT)
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  s RECORD;
  e RECORD;
  q NUMERIC;
BEGIN
  SELECT * INTO s FROM vie.signals WHERE signal_id = p_signal;
  state := 'qualified'; effective_stop := s.stop_price; closed_quantity := 0; remaining_quantity := s.signal_quantity;
  last_sequence := 0; last_event_time := s.issued_at; last_stop_candle := s.source_candle_open_time; adjusted := false;
  terminal_reason := NULL; problem := NULL;
  FOR e IN SELECT * FROM vie.signal_events WHERE signal_id = p_signal AND sequence_no IS NOT NULL
             AND (p_before_sequence IS NULL OR sequence_no < p_before_sequence) ORDER BY sequence_no LOOP
    IF e.sequence_no <> last_sequence + 1 AND problem IS NULL THEN problem := 'sequence_gap_at_' || e.sequence_no; END IF;
    last_sequence := e.sequence_no;
    last_event_time := e.event_time;
    state := e.to_state;
    CASE e.event_type
      WHEN 'stop_adjusted' THEN
        effective_stop := (e.event_payload->>'new_stop')::numeric; adjusted := true; last_stop_candle := e.source_candle_open_time;
      WHEN 'partial_exit' THEN
        q := (e.event_payload->>'quantity')::numeric; closed_quantity := closed_quantity + q; remaining_quantity := remaining_quantity - q;
      WHEN 'stop_hit' THEN
        q := (e.event_payload->>'quantity')::numeric; closed_quantity := closed_quantity + q; remaining_quantity := remaining_quantity - q;
        terminal_reason := (e.event_payload->>'stop_kind') || '_stop_hit';
      WHEN 'rule_exit' THEN
        q := (e.event_payload->>'quantity')::numeric; closed_quantity := closed_quantity + q; remaining_quantity := remaining_quantity - q;
        terminal_reason := e.event_payload->>'reason';
      WHEN 'expired', 'invalidated', 'cancelled' THEN
        terminal_reason := e.event_payload->>'reason';
      ELSE NULL;
    END CASE;
  END LOOP;
  RETURN NEXT;
END;
$$;

-- Validate one typed event against the history before it. NULL = valid; otherwise the reason.
CREATE FUNCTION vie.signal_event_violation(p_event vie.signal_events) RETURNS TEXT
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  s RECORD;
  h RECORD;
  p JSONB := p_event.event_payload;
  qty NUMERIC;
  expected_kind TEXT;
BEGIN
  IF p_event.sequence_no IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO s FROM vie.signals WHERE signal_id = p_event.signal_id;
  IF NOT FOUND OR s.lifecycle_version IS NULL THEN RETURN 'typed_event_requires_typed_signal'; END IF;
  SELECT * INTO h FROM vie.signal_history_state(p_event.signal_id, p_event.sequence_no);
  IF h.problem IS NOT NULL THEN RETURN h.problem; END IF;
  IF p_event.sequence_no <> h.last_sequence + 1 THEN RETURN 'non_contiguous_sequence'; END IF;
  IF h.state IN ('stopped', 'exited', 'expired', 'invalidated', 'cancelled') THEN RETURN 'event_after_terminal_state'; END IF;
  IF p_event.from_state IS DISTINCT FROM h.state THEN RETURN 'from_state_mismatch:' || coalesce(p_event.from_state, 'null') || '<>' || h.state; END IF;
  IF p_event.event_time < h.last_event_time THEN RETURN 'event_time_before_previous_event'; END IF;
  -- Legal transitions (long-only, VIE-005 canonical contract).
  IF NOT ((h.state = 'qualified' AND p_event.event_type IN ('entry_filled', 'expired', 'invalidated', 'cancelled'))
       OR (h.state = 'active' AND p_event.event_type IN ('stop_adjusted', 'partial_exit', 'stop_hit', 'rule_exit'))) THEN
    RETURN 'illegal_transition:' || p_event.event_type || '_from_' || h.state;
  END IF;
  CASE p_event.event_type
    WHEN 'entry_filled' THEN
      IF p_event.event_time > s.entry_deadline THEN RETURN 'entry_after_deadline'; END IF;
      IF (p->>'reference_price')::numeric <= 0 OR (p->>'fill_price')::numeric <= 0 THEN RETURN 'invalid_price'; END IF;
    WHEN 'expired' THEN
      IF p_event.event_time < s.entry_deadline THEN RETURN 'expired_before_deadline'; END IF;
    WHEN 'stop_adjusted' THEN
      IF (p->>'previous_stop')::numeric <> h.effective_stop THEN RETURN 'previous_stop_not_effective_stop'; END IF;
      IF (p->>'new_stop')::numeric <= 0 THEN RETURN 'invalid_price'; END IF;
      IF (p->>'new_stop')::numeric <= h.effective_stop THEN RETURN 'stop_not_tightened'; END IF;
      IF (p->>'new_stop')::numeric >= (p->>'reference_price')::numeric THEN RETURN 'stop_not_below_reference'; END IF;
      IF p_event.source_candle_open_time IS NULL THEN RETURN 'missing_source_candle'; END IF;
      IF p_event.source_candle_open_time <= h.last_stop_candle THEN RETURN 'stale_source_candle'; END IF;
    WHEN 'partial_exit' THEN
      qty := (p->>'quantity')::numeric;
      IF qty <= 0 THEN RETURN 'non_positive_quantity'; END IF;
      IF qty >= h.remaining_quantity THEN RETURN 'partial_exit_closes_position'; END IF;
      IF (p->>'remaining_quantity')::numeric <> h.remaining_quantity - qty THEN RETURN 'remaining_quantity_mismatch'; END IF;
      IF (p->>'fill_price')::numeric <= 0 OR (p->>'reference_price')::numeric <= 0 THEN RETURN 'invalid_price'; END IF;
    WHEN 'stop_hit' THEN
      IF (p->>'quantity')::numeric <> h.remaining_quantity THEN RETURN 'final_quantity_mismatch'; END IF;
      IF (p->>'stop_price')::numeric <> h.effective_stop THEN RETURN 'stop_price_not_effective_stop'; END IF;
      expected_kind := CASE WHEN h.adjusted THEN 'trailing' ELSE 'initial' END;
      IF (p->>'stop_kind') IS DISTINCT FROM expected_kind THEN RETURN 'stop_kind_mismatch'; END IF;
      IF (p->>'fill_price')::numeric <= 0 THEN RETURN 'invalid_price'; END IF;
      IF (p->>'fill_price')::numeric > (p->>'stop_price')::numeric THEN RETURN 'stop_fill_better_than_stop'; END IF;
      IF p ? 'reference_price' AND ((p->>'reference_price')::numeric >= (p->>'stop_price')::numeric
          OR (p->>'fill_price')::numeric > (p->>'reference_price')::numeric) THEN RETURN 'invalid_gap_reference'; END IF;
    WHEN 'rule_exit' THEN
      IF (p->>'quantity')::numeric <> h.remaining_quantity THEN RETURN 'final_quantity_mismatch'; END IF;
      IF (p->>'fill_price')::numeric <= 0 OR (p->>'reference_price')::numeric <= 0 THEN RETURN 'invalid_price'; END IF;
    ELSE NULL;
  END CASE;
  RETURN NULL;
END;
$$;

-- Replaces the 004 sequence gate (same trigger name): full validation of each typed event.
CREATE OR REPLACE FUNCTION vie.enforce_signal_event_sequence() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  sig RECORD;
  violation TEXT;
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
  violation := vie.signal_event_violation(NEW);
  IF violation IS NOT NULL THEN
    RAISE EXCEPTION 'Signal lifecycle event rejected: %', violation USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- Projection vs history. NULL = consistent.
CREATE FUNCTION vie.signal_projection_mismatch(p_signal UUID) RETURNS TEXT
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  s RECORD;
  h RECORD;
BEGIN
  SELECT * INTO s FROM vie.signals WHERE signal_id = p_signal;
  IF NOT FOUND OR s.lifecycle_version IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO h FROM vie.signal_history_state(p_signal, NULL);
  IF h.problem IS NOT NULL THEN RETURN h.problem; END IF;
  IF s.last_event_sequence <> h.last_sequence THEN RETURN 'last_event_sequence ' || s.last_event_sequence || ' <> history ' || h.last_sequence; END IF;
  IF s.signal_state <> h.state THEN RETURN 'state ' || s.signal_state || ' <> history ' || h.state; END IF;
  IF s.current_stop_price <> h.effective_stop THEN RETURN 'current_stop ' || s.current_stop_price || ' <> history ' || h.effective_stop; END IF;
  IF s.closed_quantity <> h.closed_quantity THEN RETURN 'closed_quantity ' || s.closed_quantity || ' <> history ' || h.closed_quantity; END IF;
  IF s.remaining_quantity <> h.remaining_quantity THEN RETURN 'remaining_quantity ' || s.remaining_quantity || ' <> history ' || h.remaining_quantity; END IF;
  IF s.closed_quantity + s.remaining_quantity <> s.signal_quantity THEN RETURN 'quantities_do_not_reconcile'; END IF;
  IF s.terminal_reason IS DISTINCT FROM h.terminal_reason THEN RETURN 'terminal_reason ' || coalesce(s.terminal_reason, 'null') || ' <> history ' || coalesce(h.terminal_reason, 'null'); END IF;
  RETURN NULL;
END;
$$;

-- Checked at commit: any signal touched in the transaction must reconcile with its history.
CREATE FUNCTION vie.check_signal_projection() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  mismatch TEXT;
BEGIN
  mismatch := vie.signal_projection_mismatch(NEW.signal_id);
  IF mismatch IS NOT NULL THEN
    RAISE EXCEPTION 'Signal % projection is inconsistent with its event history: %', NEW.signal_id, mismatch USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER signals_projection_integrity AFTER INSERT OR UPDATE ON vie.signals
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vie.check_signal_projection();
CREATE CONSTRAINT TRIGGER signal_events_projection_integrity AFTER INSERT ON vie.signal_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vie.check_signal_projection();

-- Existing history must already be valid and reconciled; nothing is rewritten to make it fit.
DO $$
DECLARE
  ev vie.signal_events;
  v TEXT;
  sid UUID;
BEGIN
  FOR ev IN SELECT * FROM vie.signal_events WHERE sequence_no IS NOT NULL ORDER BY signal_id, sequence_no LOOP
    v := vie.signal_event_violation(ev);
    IF v IS NOT NULL THEN
      RAISE EXCEPTION 'Migration 008: existing event % (signal %) violates the lifecycle contract: %', ev.event_key, ev.signal_id, v;
    END IF;
  END LOOP;
  FOR sid IN SELECT signal_id FROM vie.signals WHERE lifecycle_version IS NOT NULL LOOP
    v := vie.signal_projection_mismatch(sid);
    IF v IS NOT NULL THEN RAISE EXCEPTION 'Migration 008: signal % projection inconsistent: %', sid, v; END IF;
  END LOOP;
END;
$$;

INSERT INTO vie.schema_migrations (version) VALUES ('008_signal_lifecycle_integrity');
