-- VIE migration 004: typed signal lifecycle (VIE-005), public OHLCV candle
-- store, VIE-001 slot-baseline observations, research runs, strategy
-- evaluations and the per-signal shadow-simulation ledger (VIE-004).
-- Simulation/research records only: no orders, accounts, balances or keys.

-- ---------------------------------------------------------------------------
-- Candle series and candles (public OHLCV, one series per venue/product/
-- symbol/timeframe/source; series are never blended).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.candle_series (
  series_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  venue TEXT NOT NULL CHECK (venue IN ('binance', 'bybit')),
  product_type TEXT NOT NULL CHECK (product_type IN ('spot', 'linear_perpetual')),
  symbol TEXT NOT NULL CHECK (symbol ~ '^[A-Z0-9]{2,30}$'),
  timeframe TEXT NOT NULL CHECK (timeframe IN ('1m', '5m', '15m', '1h', '4h', '1d')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('exchange_rest', 'fixture', 'local_import')),
  provider TEXT NOT NULL,
  source_endpoint TEXT,
  entitlement_id UUID REFERENCES vie.provider_entitlements(entitlement_id),
  collection_enabled BOOLEAN NOT NULL DEFAULT false,
  forward_evaluation_enabled BOOLEAN NOT NULL DEFAULT false,
  last_success_at TIMESTAMPTZ,
  last_error TEXT,
  last_error_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (venue, product_type, symbol, timeframe, source_kind),
  -- Live collection requires an exchange source and a rights record.
  CHECK (NOT collection_enabled OR (source_kind = 'exchange_rest' AND entitlement_id IS NOT NULL)),
  CHECK (NOT forward_evaluation_enabled OR collection_enabled)
);

CREATE FUNCTION vie.timeframe_interval(tf TEXT) RETURNS INTERVAL
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE tf
    WHEN '1m' THEN INTERVAL '1 minute'
    WHEN '5m' THEN INTERVAL '5 minutes'
    WHEN '15m' THEN INTERVAL '15 minutes'
    WHEN '1h' THEN INTERVAL '1 hour'
    WHEN '4h' THEN INTERVAL '4 hours'
    WHEN '1d' THEN INTERVAL '1 day'
  END
$$;

CREATE FUNCTION vie.enforce_candle_series_rights() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  ent RECORD;
BEGIN
  IF NEW.collection_enabled THEN
    SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = NEW.entitlement_id;
    IF NOT FOUND OR ent.rights_status <> 'approved' OR ent.venue <> NEW.venue OR ent.product_type <> NEW.product_type
       OR ent.dataset <> 'klines'
       OR (ent.expires_at IS NOT NULL AND ent.expires_at <= now())
       OR (ent.effective_at IS NOT NULL AND ent.effective_at > now()) THEN
      RAISE EXCEPTION 'Candle collection for %/%/% requires an approved, current klines entitlement for that venue/product',
        NEW.venue, NEW.product_type, NEW.symbol USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER candle_series_rights_gate
  BEFORE INSERT OR UPDATE ON vie.candle_series
  FOR EACH ROW EXECUTE FUNCTION vie.enforce_candle_series_rights();

CREATE TABLE vie.market_candles (
  series_id UUID NOT NULL REFERENCES vie.candle_series(series_id),
  open_time TIMESTAMPTZ NOT NULL,
  close_time TIMESTAMPTZ NOT NULL,
  open_price NUMERIC NOT NULL CHECK (open_price > 0),
  high_price NUMERIC NOT NULL CHECK (high_price > 0),
  low_price NUMERIC NOT NULL CHECK (low_price > 0),
  close_price NUMERIC NOT NULL CHECK (close_price > 0),
  base_volume NUMERIC NOT NULL CHECK (base_volume >= 0),
  quote_volume NUMERIC CHECK (quote_volume IS NULL OR quote_volume >= 0),
  trade_count BIGINT CHECK (trade_count IS NULL OR trade_count >= 0),
  source_endpoint TEXT NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (series_id, open_time),
  CHECK (high_price >= low_price),
  CHECK (high_price >= open_price AND high_price >= close_price),
  CHECK (low_price <= open_price AND low_price <= close_price),
  CHECK (close_time > open_time)
);

-- Only final candles are stored: alignment, exact duration and a close time
-- that has already passed are enforced at insert.
CREATE FUNCTION vie.validate_market_candle() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  tf TEXT;
  step INTERVAL;
BEGIN
  SELECT timeframe INTO tf FROM vie.candle_series WHERE series_id = NEW.series_id;
  step := vie.timeframe_interval(tf);
  IF NEW.close_time <> NEW.open_time + step THEN
    RAISE EXCEPTION 'Candle close_time must equal open_time + %', tf USING ERRCODE = '23514';
  END IF;
  IF (extract(epoch FROM NEW.open_time) * 1000)::bigint % (extract(epoch FROM step) * 1000)::bigint <> 0 THEN
    RAISE EXCEPTION 'Candle open_time is not aligned to the % UTC grid', tf USING ERRCODE = '23514';
  END IF;
  IF NEW.close_time > NEW.fetched_at THEN
    RAISE EXCEPTION 'Candle was not closed when fetched; incomplete candles are never stored' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER market_candles_validate
  BEFORE INSERT ON vie.market_candles
  FOR EACH ROW EXECUTE FUNCTION vie.validate_market_candle();

CREATE TRIGGER market_candles_append_only
  BEFORE UPDATE OR DELETE ON vie.market_candles
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- Provider revisions of an already-stored final candle are kept as evidence,
-- never applied silently.
CREATE TABLE vie.candle_conflicts (
  conflict_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  series_id UUID NOT NULL REFERENCES vie.candle_series(series_id),
  open_time TIMESTAMPTZ NOT NULL,
  stored JSONB NOT NULL CHECK (jsonb_typeof(stored) = 'object'),
  incoming JSONB NOT NULL CHECK (jsonb_typeof(incoming) = 'object'),
  source_endpoint TEXT NOT NULL,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (series_id, open_time, incoming)
);

CREATE TRIGGER candle_conflicts_append_only
  BEFORE UPDATE OR DELETE ON vie.candle_conflicts
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- VIE-001 slot-aligned baseline observations (separately observable fields).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.volume_baseline_observations (
  series_id UUID NOT NULL REFERENCES vie.candle_series(series_id),
  observation_open_time TIMESTAMPTZ NOT NULL,
  policy_version TEXT NOT NULL,
  provisional BOOLEAN NOT NULL,
  volume_field TEXT NOT NULL CHECK (volume_field IN ('quoteVolume', 'baseVolume')),
  status TEXT NOT NULL CHECK (status IN (
    'ready', 'warmup', 'insufficient_sample', 'current_missing', 'current_volume_unreported',
    'current_stale', 'zero_baseline', 'below_floor', 'unsupported_timeframe'
  )),
  raw_volume NUMERIC CHECK (raw_volume IS NULL OR raw_volume >= 0),
  baseline_mean NUMERIC CHECK (baseline_mean IS NULL OR baseline_mean >= 0),
  sample_count INTEGER NOT NULL CHECK (sample_count BETWEEN 0 AND 7),
  required_samples INTEGER NOT NULL CHECK (required_samples BETWEEN 1 AND 7),
  relative_volume NUMERIC CHECK (relative_volume IS NULL OR relative_volume >= 0),
  robust_median NUMERIC,
  robust_mad NUMERIC,
  outlier_open_times JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(outlier_open_times) = 'array'),
  excluded_slots JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(excluded_slots) = 'array'),
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (series_id, observation_open_time, policy_version),
  CHECK (status <> 'ready' OR (baseline_mean IS NOT NULL AND relative_volume IS NOT NULL AND sample_count >= required_samples)),
  CHECK (status = 'ready' OR relative_volume IS NULL),
  CHECK (status NOT IN ('warmup', 'insufficient_sample') OR (baseline_mean IS NULL AND sample_count < required_samples))
);

-- ---------------------------------------------------------------------------
-- Research runs and strategy evaluations.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.research_runs (
  run_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_key TEXT NOT NULL UNIQUE,
  run_kind TEXT NOT NULL CHECK (run_kind IN ('backtest', 'walk_forward_test', 'walk_forward_train', 'forward_shadow')),
  strategy_id TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  config_hash TEXT NOT NULL CHECK (config_hash ~ '^[0-9a-f]{64}$'),
  series_id UUID NOT NULL REFERENCES vie.candle_series(series_id),
  manifest JSONB NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  manifest_hash TEXT NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  data_snapshot_hash TEXT NOT NULL CHECK (data_snapshot_hash ~ '^[0-9a-f]{64}$'),
  window_label TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL CHECK (window_end > window_start),
  cost_model JSONB,
  fill_model JSONB NOT NULL,
  funding_status TEXT NOT NULL CHECK (funding_status IN ('not_applicable', 'unavailable', 'available')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  summary JSONB,
  error TEXT,
  code_version TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  FOREIGN KEY (strategy_id, strategy_version) REFERENCES vie.strategy_versions(strategy_id, strategy_version),
  CHECK (status <> 'completed' OR (finished_at IS NOT NULL AND summary IS NOT NULL)),
  CHECK (status <> 'failed' OR (finished_at IS NOT NULL AND error IS NOT NULL))
);

CREATE TABLE vie.strategy_evaluations (
  evaluation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_key TEXT NOT NULL,
  series_id UUID NOT NULL REFERENCES vie.candle_series(series_id),
  strategy_id TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  config_hash TEXT NOT NULL CHECK (config_hash ~ '^[0-9a-f]{64}$'),
  source_candle_open_time TIMESTAMPTZ NOT NULL,
  evaluation_status TEXT NOT NULL CHECK (evaluation_status IN (
    'evaluated', 'not_ready', 'data_gap', 'data_unavailable', 'data_stale', 'data_invalid'
  )),
  decision TEXT NOT NULL CHECK (decision IN (
    'enter', 'exit', 'hold', 'partial_exit', 'no_signal', 'not_ready', 'blocked', 'outside_window',
    'data_unavailable', 'data_stale', 'data_invalid', 'in_position'
  )),
  decision_detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(decision_detail) = 'object'),
  long_count INTEGER CHECK (long_count IS NULL OR long_count >= 0),
  component_count INTEGER CHECK (component_count IS NULL OR component_count > 0),
  score NUMERIC CHECK (score IS NULL OR (score >= 0 AND score <= 1)),
  components JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(components) = 'array'),
  input_snapshot_hash TEXT,
  signal_id UUID REFERENCES vie.signals(signal_id),
  evaluated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_key, series_id, config_hash, source_candle_open_time),
  FOREIGN KEY (strategy_id, strategy_version) REFERENCES vie.strategy_versions(strategy_id, strategy_version),
  -- A failed or skipped evaluation can never be recorded as a decision.
  CHECK (evaluation_status IN ('evaluated', 'data_gap') OR decision IN ('not_ready', 'data_unavailable', 'data_stale', 'data_invalid', 'outside_window', 'in_position', 'exit', 'hold', 'partial_exit')),
  CHECK (decision <> 'enter' OR (evaluation_status = 'evaluated' AND signal_id IS NOT NULL))
);

CREATE TRIGGER strategy_evaluations_append_only
  BEFORE UPDATE OR DELETE ON vie.strategy_evaluations
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- Typed signal lifecycle (VIE-005).
-- ---------------------------------------------------------------------------
ALTER TABLE vie.signals DROP CONSTRAINT IF EXISTS signals_signal_state_check;
ALTER TABLE vie.signals
  ADD CONSTRAINT signals_signal_state_check CHECK (
    signal_state IN (
      'observation', 'developing', 'qualified', 'triggered', 'active',
      'target_reached', 'stopped', 'exited', 'invalidated', 'expired', 'cancelled', 'superseded'
    )
  ),
  ALTER COLUMN mapping_id DROP NOT NULL,
  ADD COLUMN record_class TEXT NOT NULL DEFAULT 'forward_shadow' CHECK (record_class IN ('forward_shadow', 'backtest')),
  ADD COLUMN research_run_id UUID REFERENCES vie.research_runs(run_id),
  ADD COLUMN candle_series_id UUID REFERENCES vie.candle_series(series_id),
  ADD COLUMN source_candle_open_time TIMESTAMPTZ,
  ADD COLUMN config_hash TEXT CHECK (config_hash IS NULL OR config_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN data_snapshot_ref TEXT,
  ADD COLUMN signal_quantity NUMERIC CHECK (signal_quantity IS NULL OR signal_quantity > 0),
  ADD COLUMN entry_deadline TIMESTAMPTZ,
  ADD COLUMN lifecycle_version TEXT,
  ADD COLUMN current_stop_price NUMERIC,
  ADD COLUMN closed_quantity NUMERIC CHECK (closed_quantity IS NULL OR closed_quantity >= 0),
  ADD COLUMN remaining_quantity NUMERIC CHECK (remaining_quantity IS NULL OR remaining_quantity >= 0),
  ADD COLUMN last_event_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_event_sequence >= 0),
  ADD COLUMN terminal_reason TEXT,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD CONSTRAINT signals_have_market_reference CHECK (mapping_id IS NOT NULL OR candle_series_id IS NOT NULL),
  ADD CONSTRAINT signals_backtest_has_run CHECK ((record_class = 'backtest') = (research_run_id IS NOT NULL)),
  ADD CONSTRAINT signals_typed_lifecycle_complete CHECK (
    lifecycle_version IS NULL OR (
      source_candle_open_time IS NOT NULL AND config_hash IS NOT NULL AND data_snapshot_ref IS NOT NULL
      AND signal_quantity IS NOT NULL AND entry_deadline IS NOT NULL AND current_stop_price IS NOT NULL
      AND closed_quantity IS NOT NULL AND remaining_quantity IS NOT NULL
      AND closed_quantity + remaining_quantity = signal_quantity
      AND entry_deadline >= issued_at
      AND signal_state IN ('qualified', 'active', 'stopped', 'exited', 'expired', 'invalidated', 'cancelled')
      AND (direction <> 'long' OR (stop_price < entry_price AND current_stop_price >= stop_price))
      AND (signal_state NOT IN ('stopped', 'exited') OR remaining_quantity = 0)
      AND (signal_state NOT IN ('stopped', 'exited', 'expired', 'invalidated', 'cancelled') OR terminal_reason IS NOT NULL)
    )
  );

-- Issuance evidence is immutable; only the lifecycle projection may change,
-- and only together with an appended event (enforced by the repository).
CREATE FUNCTION vie.protect_signal_issuance() RETURNS trigger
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

CREATE TRIGGER signals_protect_issuance
  BEFORE UPDATE OR DELETE ON vie.signals
  FOR EACH ROW EXECUTE FUNCTION vie.protect_signal_issuance();

ALTER TABLE vie.signal_events
  ADD COLUMN sequence_no INTEGER CHECK (sequence_no IS NULL OR sequence_no > 0),
  ADD COLUMN event_key TEXT,
  ADD COLUMN source_candle_open_time TIMESTAMPTZ,
  ADD CONSTRAINT signal_events_sequence_unique UNIQUE (signal_id, sequence_no),
  ADD CONSTRAINT signal_events_key_unique UNIQUE (signal_id, event_key),
  ADD CONSTRAINT signal_events_typed_payload CHECK (
    sequence_no IS NULL
    OR (
      event_key IS NOT NULL AND length(trim(event_key)) > 0
      AND (
        (event_type = 'entry_filled' AND to_state = 'active'
          AND event_payload ?& ARRAY['reference_price', 'fill_price']
          AND (event_payload->>'fill_price')::numeric > 0)
        OR (event_type = 'stop_adjusted' AND to_state = 'active'
          AND event_payload ?& ARRAY['previous_stop', 'new_stop', 'reason', 'rule', 'reference_price']
          AND (event_payload->>'new_stop')::numeric > (event_payload->>'previous_stop')::numeric
          AND (event_payload->>'new_stop')::numeric < (event_payload->>'reference_price')::numeric
          AND source_candle_open_time IS NOT NULL)
        OR (event_type = 'partial_exit' AND to_state = 'active'
          AND event_payload ?& ARRAY['quantity', 'remaining_quantity', 'reference_price', 'fill_price', 'reason']
          AND (event_payload->>'quantity')::numeric > 0
          AND (event_payload->>'remaining_quantity')::numeric > 0)
        OR (event_type = 'stop_hit' AND to_state = 'stopped'
          AND event_payload ?& ARRAY['stop_kind', 'stop_price', 'fill_price', 'quantity']
          AND event_payload->>'stop_kind' IN ('initial', 'trailing')
          AND (event_payload->>'fill_price')::numeric <= (event_payload->>'stop_price')::numeric)
        OR (event_type = 'rule_exit' AND to_state = 'exited'
          AND event_payload ?& ARRAY['reason', 'reference_price', 'fill_price', 'quantity'])
        OR (event_type IN ('expired', 'invalidated', 'cancelled') AND to_state = event_type
          AND event_payload ? 'reason')
      )
    )
  );

-- A typed event must extend the signal's sequence by exactly one and cannot
-- follow a terminal state.
CREATE FUNCTION vie.enforce_signal_event_sequence() RETURNS trigger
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

CREATE TRIGGER signal_events_sequence_gate
  BEFORE INSERT ON vie.signal_events
  FOR EACH ROW EXECUTE FUNCTION vie.enforce_signal_event_sequence();

-- Effective stop derived from immutable issuance + append-only adjustments.
CREATE VIEW vie.signal_effective_stop AS
SELECT s.signal_id,
       s.stop_price AS initial_stop_price,
       COALESCE(
         (SELECT (e.event_payload->>'new_stop')::numeric
          FROM vie.signal_events e
          WHERE e.signal_id = s.signal_id AND e.event_type = 'stop_adjusted' AND e.sequence_no IS NOT NULL
          ORDER BY e.sequence_no DESC LIMIT 1),
         s.stop_price) AS effective_stop_price,
       (SELECT count(*) FROM vie.signal_events e
        WHERE e.signal_id = s.signal_id AND e.event_type = 'stop_adjusted' AND e.sequence_no IS NOT NULL) AS adjustment_count
FROM vie.signals s;

-- ---------------------------------------------------------------------------
-- Per-signal shadow simulation ledger (VIE-004). Append-only revisions.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.signal_simulation_runs (
  simulation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id UUID NOT NULL REFERENCES vie.signals(signal_id),
  research_run_id UUID REFERENCES vie.research_runs(run_id),
  simulation_version TEXT NOT NULL,
  lifecycle_sequence INTEGER NOT NULL CHECK (lifecycle_sequence >= 0),
  cutoff_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('not_filled', 'open', 'closed')),
  lifecycle_state TEXT NOT NULL,
  exit_reason TEXT,
  product_type TEXT NOT NULL CHECK (product_type IN ('spot', 'linear_perpetual')),
  quantity NUMERIC NOT NULL CHECK (quantity > 0),
  closed_quantity NUMERIC NOT NULL CHECK (closed_quantity >= 0),
  remaining_quantity NUMERIC NOT NULL CHECK (remaining_quantity >= 0),
  entry_at TIMESTAMPTZ,
  entry_reference_price NUMERIC,
  entry_fill_price NUMERIC,
  entry_notional NUMERIC,
  realized_gross_pnl NUMERIC NOT NULL,
  realized_net_pnl NUMERIC,
  fees NUMERIC,
  spread_cost NUMERIC,
  slippage_cost NUMERIC,
  funding_status TEXT NOT NULL CHECK (funding_status IN ('not_applicable', 'unavailable', 'available')),
  funding_cost NUMERIC,
  mark_price NUMERIC,
  mark_at TIMESTAMPTZ,
  unrealized_gross_pnl NUMERIC,
  unrealized_net_pnl NUMERIC,
  gross_return NUMERIC,
  net_return NUMERIC,
  holding_ms BIGINT,
  max_favorable_excursion NUMERIC CHECK (max_favorable_excursion IS NULL OR max_favorable_excursion >= 0),
  max_adverse_excursion NUMERIC CHECK (max_adverse_excursion IS NULL OR max_adverse_excursion <= 0),
  leverage JSONB,
  cost_model_version TEXT,
  fill_model_version TEXT NOT NULL,
  flags JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(flags) = 'array'),
  calculated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (signal_id, simulation_version, lifecycle_sequence, cutoff_at),
  CHECK (status = 'not_filled' OR closed_quantity + remaining_quantity = quantity),
  CHECK (status <> 'not_filled' OR (closed_quantity = 0 AND remaining_quantity = 0 AND entry_at IS NULL)),
  CHECK (status <> 'closed' OR (remaining_quantity = 0 AND gross_return IS NOT NULL AND unrealized_gross_pnl IS NULL)),
  CHECK (status <> 'open' OR gross_return IS NULL),
  -- Net results exist only when costs were modelled.
  CHECK (cost_model_version IS NOT NULL OR (realized_net_pnl IS NULL AND net_return IS NULL AND fees IS NULL)),
  -- Funding never applies to Spot and is never fabricated.
  CHECK (product_type <> 'spot' OR (funding_status = 'not_applicable' AND funding_cost IS NULL)),
  CHECK (funding_status = 'available' OR funding_cost IS NULL),
  CHECK (product_type <> 'spot' OR leverage IS NULL)
);

CREATE TABLE vie.signal_simulation_legs (
  simulation_id UUID NOT NULL REFERENCES vie.signal_simulation_runs(simulation_id),
  leg_no INTEGER NOT NULL CHECK (leg_no >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('entry', 'partial_exit', 'final_exit')),
  event_key TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  quantity NUMERIC NOT NULL CHECK (quantity > 0),
  reference_price NUMERIC NOT NULL CHECK (reference_price > 0),
  fill_price NUMERIC NOT NULL CHECK (fill_price > 0),
  fee NUMERIC,
  spread_cost NUMERIC,
  slippage_cost NUMERIC,
  funding_cost NUMERIC,
  gross_pnl NUMERIC,
  net_pnl NUMERIC,
  PRIMARY KEY (simulation_id, leg_no),
  CHECK ((kind = 'entry') = (gross_pnl IS NULL))
);

CREATE TRIGGER signal_simulation_runs_append_only
  BEFORE UPDATE OR DELETE ON vie.signal_simulation_runs
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE TRIGGER signal_simulation_legs_append_only
  BEFORE UPDATE OR DELETE ON vie.signal_simulation_legs
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

INSERT INTO vie.schema_migrations (version) VALUES ('004_research_engine');
