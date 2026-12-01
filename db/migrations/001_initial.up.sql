-- VIE initial PostgreSQL schema.
-- Exact numeric columns use unconstrained NUMERIC to avoid hidden scale rounding.
-- This migration intentionally stores no credentials and adds no order/execution tables.

CREATE SCHEMA IF NOT EXISTS vie;

CREATE TABLE vie.schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE vie.instruments (
  canonical_instrument_id TEXT PRIMARY KEY,
  base_asset TEXT NOT NULL,
  quote_asset TEXT NOT NULL,
  instrument_status TEXT NOT NULL DEFAULT 'candidate'
    CHECK (instrument_status IN ('candidate', 'active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (base_asset <> quote_asset),
  CHECK (canonical_instrument_id = base_asset || '/' || quote_asset),
  UNIQUE (base_asset, quote_asset)
);

CREATE TABLE vie.provider_entitlements (
  entitlement_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL,
  venue TEXT NOT NULL CHECK (venue IN ('binance', 'bybit')),
  product_type TEXT NOT NULL CHECK (product_type IN ('spot', 'linear_perpetual')),
  dataset TEXT NOT NULL,
  access_channel TEXT NOT NULL,
  purpose TEXT NOT NULL,
  territory_code TEXT NOT NULL,
  terms_version TEXT,
  rights_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (rights_status IN ('pending', 'approved', 'rejected', 'suspended', 'expired')),
  evidence_uri TEXT,
  reviewed_at TIMESTAMPTZ,
  effective_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  review_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at IS NULL OR effective_at IS NULL OR expires_at > effective_at),
  CHECK (
    rights_status <> 'approved'
    OR (
      terms_version IS NOT NULL
      AND length(trim(terms_version)) > 0
      AND evidence_uri IS NOT NULL
      AND length(trim(evidence_uri)) > 0
      AND reviewed_at IS NOT NULL
    )
  ),
  UNIQUE (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version)
);

CREATE TABLE vie.venue_instrument_mappings (
  mapping_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  venue TEXT NOT NULL CHECK (venue IN ('binance', 'bybit')),
  product_type TEXT NOT NULL CHECK (product_type IN ('spot', 'linear_perpetual')),
  venue_instrument_id TEXT NOT NULL,
  canonical_instrument_id TEXT NOT NULL REFERENCES vie.instruments(canonical_instrument_id),
  settlement_asset TEXT,
  source_quantity_unit TEXT NOT NULL CHECK (source_quantity_unit IN ('base_asset', 'contracts')),
  contract_size_in_base_asset NUMERIC,
  mapping_version TEXT NOT NULL,
  mapping_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (mapping_status IN ('pending', 'verified', 'blocked', 'retired')),
  mapping_evidence_uri TEXT,
  verified_at TIMESTAMPTZ,
  valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_to TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (contract_size_in_base_asset IS NULL OR contract_size_in_base_asset > 0),
  CHECK (
    (source_quantity_unit = 'base_asset' AND contract_size_in_base_asset IS NULL)
    OR
    (source_quantity_unit = 'contracts')
  ),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  CHECK (
    mapping_status <> 'verified'
    OR (
      verified_at IS NOT NULL
      AND mapping_evidence_uri IS NOT NULL
      AND length(trim(mapping_evidence_uri)) > 0
      AND (source_quantity_unit <> 'contracts' OR contract_size_in_base_asset IS NOT NULL)
    )
  ),
  UNIQUE (venue, product_type, venue_instrument_id, mapping_version)
);

CREATE UNIQUE INDEX venue_instrument_mappings_one_current_verified
  ON vie.venue_instrument_mappings (venue, product_type, venue_instrument_id)
  WHERE mapping_status = 'verified' AND valid_to IS NULL;

CREATE TABLE vie.ingestion_checkpoints (
  checkpoint_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  venue TEXT NOT NULL CHECK (venue IN ('binance', 'bybit')),
  product_type TEXT NOT NULL CHECK (product_type IN ('spot', 'linear_perpetual')),
  mapping_id UUID NOT NULL REFERENCES vie.venue_instrument_mappings(mapping_id),
  stream_name TEXT NOT NULL,
  endpoint_group TEXT NOT NULL,
  last_event_time TIMESTAMPTZ,
  last_received_at TIMESTAMPTZ,
  last_source_event_id TEXT,
  last_sequence TEXT,
  last_update_id TEXT,
  recovery_state TEXT NOT NULL DEFAULT 'initialising'
    CHECK (recovery_state IN ('initialising', 'healthy', 'gap_detected', 'recovering', 'degraded', 'stopped')),
  last_error_code TEXT,
  last_error_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (mapping_id, stream_name, endpoint_group)
);

CREATE TABLE vie.market_aggregates_1m (
  aggregate_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mapping_id UUID NOT NULL REFERENCES vie.venue_instrument_mappings(mapping_id),
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL,
  open_price NUMERIC,
  high_price NUMERIC,
  low_price NUMERIC,
  close_price NUMERIC,
  base_quantity NUMERIC,
  quote_turnover NUMERIC,
  trade_count BIGINT NOT NULL DEFAULT 0 CHECK (trade_count >= 0),
  taker_buy_quote_turnover NUMERIC,
  taker_sell_quote_turnover NUMERIC,
  quote_asset TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK (provenance IN ('trade_derived', 'exchange_kline', 'licensed_historical')),
  quality_status TEXT NOT NULL CHECK (quality_status IN ('valid', 'degraded', 'invalid')),
  is_complete BOOLEAN NOT NULL,
  is_fresh BOOLEAN NOT NULL,
  has_sequence_gap BOOLEAN NOT NULL DEFAULT false,
  event_coverage_ratio NUMERIC,
  source_event_time_max TIMESTAMPTZ,
  last_received_at TIMESTAMPTZ,
  mapping_version TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  aggregation_version TEXT NOT NULL,
  quality_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (window_end = window_start + INTERVAL '1 minute'),
  CHECK (open_price IS NULL OR open_price > 0),
  CHECK (high_price IS NULL OR high_price > 0),
  CHECK (low_price IS NULL OR low_price > 0),
  CHECK (close_price IS NULL OR close_price > 0),
  CHECK (base_quantity IS NULL OR base_quantity >= 0),
  CHECK (quote_turnover IS NULL OR quote_turnover >= 0),
  CHECK (taker_buy_quote_turnover IS NULL OR taker_buy_quote_turnover >= 0),
  CHECK (taker_sell_quote_turnover IS NULL OR taker_sell_quote_turnover >= 0),
  CHECK (event_coverage_ratio IS NULL OR (event_coverage_ratio >= 0 AND event_coverage_ratio <= 1)),
  CHECK (jsonb_typeof(quality_reasons) = 'array'),
  CHECK (
    quality_status <> 'valid'
    OR (
      is_complete
      AND is_fresh
      AND NOT has_sequence_gap
      AND event_coverage_ratio IS NOT NULL
      AND event_coverage_ratio = 1
    )
  ),
  UNIQUE (mapping_id, window_start)
);

CREATE INDEX market_aggregates_1m_window_lookup
  ON vie.market_aggregates_1m (mapping_id, window_start DESC);

CREATE TABLE vie.baseline_snapshots (
  baseline_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mapping_id UUID NOT NULL REFERENCES vie.venue_instrument_mappings(mapping_id),
  observation_window_start TIMESTAMPTZ NOT NULL,
  observation_window_end TIMESTAMPTZ NOT NULL,
  timeframe_seconds INTEGER NOT NULL CHECK (timeframe_seconds > 0),
  lookback_calendar_days INTEGER NOT NULL CHECK (lookback_calendar_days = 7),
  statistic TEXT NOT NULL CHECK (statistic = 'arithmetic_mean'),
  quote_asset TEXT NOT NULL,
  baseline_quote_turnover NUMERIC,
  eligible_sample_count INTEGER NOT NULL CHECK (eligible_sample_count >= 0),
  minimum_eligible_samples INTEGER NOT NULL CHECK (minimum_eligible_samples > 0),
  alignment_policy_version TEXT NOT NULL,
  partial_current_window_policy TEXT NOT NULL
    CHECK (partial_current_window_policy IN ('exclude', 'elapsed_time_normalize')),
  baseline_status TEXT NOT NULL CHECK (baseline_status IN ('ready', 'insufficient_sample')),
  excluded_window_reasons JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_watermark TIMESTAMPTZ,
  calculation_version TEXT NOT NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (observation_window_end > observation_window_start),
  CHECK (baseline_quote_turnover IS NULL OR baseline_quote_turnover >= 0),
  CHECK (jsonb_typeof(excluded_window_reasons) = 'object'),
  CHECK (
    (baseline_status = 'ready'
      AND eligible_sample_count >= minimum_eligible_samples
      AND baseline_quote_turnover IS NOT NULL)
    OR
    (baseline_status = 'insufficient_sample'
      AND eligible_sample_count < minimum_eligible_samples
      AND baseline_quote_turnover IS NULL)
  ),
  UNIQUE (
    mapping_id,
    observation_window_start,
    timeframe_seconds,
    alignment_policy_version,
    calculation_version
  )
);

CREATE TABLE vie.strategy_definitions (
  strategy_id TEXT PRIMARY KEY,
  strategy_name TEXT NOT NULL,
  strategy_family TEXT NOT NULL,
  strategy_status TEXT NOT NULL DEFAULT 'research'
    CHECK (strategy_status IN ('research', 'historically_validated', 'shadow', 'production_enabled', 'rejected', 'deferred')),
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE vie.strategy_versions (
  strategy_id TEXT NOT NULL REFERENCES vie.strategy_definitions(strategy_id),
  strategy_version TEXT NOT NULL,
  rule_specification JSONB NOT NULL,
  parameter_specification JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('research', 'historically_validated', 'shadow', 'production_enabled', 'rejected')),
  approval_evidence_uri TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (strategy_id, strategy_version),
  CHECK (jsonb_typeof(rule_specification) = 'object'),
  CHECK (jsonb_typeof(parameter_specification) = 'object'),
  CHECK (
    status NOT IN ('shadow', 'production_enabled')
    OR (approval_evidence_uri IS NOT NULL AND approved_at IS NOT NULL)
  )
);

CREATE TABLE vie.evidence_snapshots (
  evidence_snapshot_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  evidence_type TEXT NOT NULL,
  source_references JSONB NOT NULL,
  evidence_payload JSONB,
  storage_uri TEXT,
  content_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  retention_until TIMESTAMPTZ,
  CHECK (jsonb_typeof(source_references) = 'array'),
  CHECK (evidence_payload IS NOT NULL OR storage_uri IS NOT NULL),
  CHECK (retention_until IS NULL OR retention_until > created_at)
);

CREATE TABLE vie.signals (
  signal_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deduplication_key TEXT NOT NULL UNIQUE,
  strategy_id TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  mapping_id UUID NOT NULL REFERENCES vie.venue_instrument_mappings(mapping_id),
  direction TEXT NOT NULL CHECK (direction IN ('long', 'short')),
  signal_state TEXT NOT NULL CHECK (
    signal_state IN (
      'observation', 'developing', 'qualified', 'triggered', 'active',
      'target_reached', 'stopped', 'invalidated', 'expired', 'cancelled', 'superseded'
    )
  ),
  timeframe_seconds INTEGER NOT NULL CHECK (timeframe_seconds > 0),
  entry_type TEXT NOT NULL,
  entry_price NUMERIC NOT NULL CHECK (entry_price > 0),
  stop_price NUMERIC NOT NULL CHECK (stop_price > 0),
  target_prices JSONB NOT NULL,
  risk_reward NUMERIC,
  quality_score NUMERIC,
  quality_score_definition TEXT,
  invalidation_rule_version TEXT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  evidence_snapshot_id UUID NOT NULL REFERENCES vie.evidence_snapshots(evidence_snapshot_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (strategy_id, strategy_version)
    REFERENCES vie.strategy_versions(strategy_id, strategy_version),
  CHECK (expires_at > issued_at),
  CHECK (jsonb_typeof(target_prices) = 'array'),
  CHECK (risk_reward IS NULL OR risk_reward >= 0),
  CHECK (
    quality_score IS NULL
    OR (quality_score_definition IS NOT NULL AND length(trim(quality_score_definition)) > 0)
  )
);

CREATE INDEX signals_state_issued_at_lookup
  ON vie.signals (signal_state, issued_at DESC);

CREATE TABLE vie.signal_events (
  signal_event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id UUID NOT NULL REFERENCES vie.signals(signal_id),
  event_type TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT,
  event_time TIMESTAMPTZ NOT NULL,
  event_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(event_payload) = 'object')
);

CREATE INDEX signal_events_signal_time_lookup
  ON vie.signal_events (signal_id, event_time DESC);

CREATE TABLE vie.notification_outbox (
  notification_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id UUID REFERENCES vie.signals(signal_id),
  signal_event_id UUID REFERENCES vie.signal_events(signal_event_id),
  notification_type TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('telegram', 'whatsapp')),
  recipient_key TEXT NOT NULL,
  template_version TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  priority TEXT NOT NULL CHECK (priority IN ('critical', 'high', 'medium', 'summary')),
  notification_payload JSONB NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery_status IN ('pending', 'processing', 'sent', 'delivered', 'failed', 'dead_letter')),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  provider_message_id TEXT,
  last_error_code TEXT,
  last_error_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (signal_id IS NOT NULL OR signal_event_id IS NOT NULL),
  CHECK (jsonb_typeof(notification_payload) = 'object'),
  CHECK (
    (delivery_status = 'processing' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR
    (delivery_status <> 'processing' AND lease_token IS NULL AND lease_expires_at IS NULL)
  )
);

CREATE INDEX notification_outbox_pending_lookup
  ON vie.notification_outbox (next_attempt_at, priority, created_at)
  WHERE delivery_status IN ('pending', 'failed');

CREATE TABLE vie.notification_attempts (
  attempt_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id UUID NOT NULL REFERENCES vie.notification_outbox(notification_id),
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  outcome TEXT NOT NULL CHECK (outcome IN ('sent', 'delivered', 'transient_failure', 'permanent_failure')),
  provider_message_id TEXT,
  provider_error_code TEXT,
  provider_response_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  CHECK (jsonb_typeof(provider_response_metadata) = 'object')
);

CREATE TABLE vie.watchlists (
  watchlist_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_key TEXT NOT NULL DEFAULT 'owner',
  watchlist_name TEXT NOT NULL,
  watchlist_status TEXT NOT NULL DEFAULT 'active' CHECK (watchlist_status IN ('active', 'paused', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_key, watchlist_name)
);

CREATE TABLE vie.watchlist_members (
  watchlist_id UUID NOT NULL REFERENCES vie.watchlists(watchlist_id) ON DELETE CASCADE,
  mapping_id UUID NOT NULL REFERENCES vie.venue_instrument_mappings(mapping_id),
  added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (watchlist_id, mapping_id)
);

CREATE TABLE vie.owner_preferences (
  preference_key TEXT PRIMARY KEY,
  preference_value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(preference_value) IN ('object', 'array', 'string', 'number', 'boolean', 'null'))
);

CREATE TABLE vie.audit_events (
  audit_event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_key TEXT NOT NULL DEFAULT 'owner',
  event_type TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  event_time TIMESTAMPTZ NOT NULL DEFAULT now(),
  event_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  CHECK (jsonb_typeof(event_payload) = 'object')
);

CREATE FUNCTION vie.reject_mutation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Rows in %.% are append-only', TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER strategy_versions_append_only
  BEFORE UPDATE OR DELETE ON vie.strategy_versions
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE TRIGGER signal_events_append_only
  BEFORE UPDATE OR DELETE ON vie.signal_events
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE TRIGGER notification_attempts_append_only
  BEFORE UPDATE OR DELETE ON vie.notification_attempts
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE TRIGGER baseline_snapshots_append_only
  BEFORE UPDATE OR DELETE ON vie.baseline_snapshots
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE TRIGGER evidence_snapshots_append_only
  BEFORE UPDATE OR DELETE ON vie.evidence_snapshots
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE TRIGGER audit_events_append_only
  BEFORE UPDATE OR DELETE ON vie.audit_events
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

INSERT INTO vie.schema_migrations (version) VALUES ('001_initial');
