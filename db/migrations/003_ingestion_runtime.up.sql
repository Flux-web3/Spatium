-- VIE migration 003: instrument registry lifecycle, metadata snapshots,
-- source-aware coverage states, durable gap records and runtime checkpoints.
-- No credentials, order, account or execution structures are introduced.

ALTER TABLE vie.schema_migrations
  ADD COLUMN checksum TEXT CHECK (checksum IS NULL OR checksum ~ '^[0-9a-f]{64}$');

-- ---------------------------------------------------------------------------
-- Exchange metadata snapshots (exact decimals kept as JSON strings).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.instrument_metadata_snapshots (
  snapshot_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  venue TEXT NOT NULL CHECK (venue IN ('binance', 'bybit')),
  product_type TEXT NOT NULL CHECK (product_type IN ('spot', 'linear_perpetual')),
  venue_instrument_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  candidate JSONB NOT NULL CHECK (jsonb_typeof(candidate) = 'object'),
  exchange_status TEXT NOT NULL,
  is_trading BOOLEAN NOT NULL,
  source_endpoint TEXT NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (candidate ->> 'venue' = venue),
  CHECK (candidate ->> 'productType' = product_type),
  CHECK (candidate ->> 'venueInstrumentId' = venue_instrument_id),
  UNIQUE (venue, product_type, venue_instrument_id, fingerprint)
);

CREATE TRIGGER instrument_metadata_snapshots_append_only
  BEFORE UPDATE OR DELETE ON vie.instrument_metadata_snapshots
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- Mapping lifecycle and retained exchange constraints.
-- ---------------------------------------------------------------------------
ALTER TABLE vie.venue_instrument_mappings
  ADD COLUMN lifecycle_state TEXT NOT NULL DEFAULT 'discovered'
    CHECK (lifecycle_state IN (
      'discovered', 'metadata_validated', 'quantity_unit_verified', 'rights_reviewed',
      'approved', 'active', 'suspended', 'retired'
    )),
  ADD COLUMN metadata_snapshot_id UUID REFERENCES vie.instrument_metadata_snapshots(snapshot_id),
  ADD COLUMN contract_type TEXT,
  ADD COLUMN exchange_status TEXT,
  ADD COLUMN price_tick_size NUMERIC CHECK (price_tick_size IS NULL OR price_tick_size > 0),
  ADD COLUMN quantity_step NUMERIC CHECK (quantity_step IS NULL OR quantity_step > 0),
  ADD COLUMN min_source_quantity NUMERIC CHECK (min_source_quantity IS NULL OR min_source_quantity >= 0),
  ADD COLUMN max_source_quantity NUMERIC CHECK (max_source_quantity IS NULL OR max_source_quantity >= 0),
  ADD COLUMN max_market_source_quantity NUMERIC CHECK (max_market_source_quantity IS NULL OR max_market_source_quantity >= 0),
  ADD COLUMN min_notional_or_order_amount NUMERIC CHECK (min_notional_or_order_amount IS NULL OR min_notional_or_order_amount >= 0),
  ADD COLUMN base_precision NUMERIC CHECK (base_precision IS NULL OR base_precision > 0),
  ADD COLUMN quote_precision NUMERIC CHECK (quote_precision IS NULL OR quote_precision > 0),
  ADD COLUMN quantity_unit_evidence_kind TEXT
    CHECK (quantity_unit_evidence_kind IS NULL OR quantity_unit_evidence_kind IN ('official_documentation', 'trade_kline_reconciliation')),
  ADD COLUMN quantity_unit_evidence_uri TEXT,
  ADD COLUMN quantity_unit_verified_at TIMESTAMPTZ,
  ADD COLUMN entitlement_id UUID REFERENCES vie.provider_entitlements(entitlement_id),
  ADD COLUMN rights_reviewed_at TIMESTAMPTZ,
  ADD COLUMN approved_at TIMESTAMPTZ,
  ADD COLUMN approved_by TEXT,
  ADD COLUMN activated_at TIMESTAMPTZ,
  ADD COLUMN suspended_at TIMESTAMPTZ,
  ADD COLUMN suspension_reason TEXT,
  ADD COLUMN metadata_checked_at TIMESTAMPTZ,
  ADD COLUMN metadata_drift BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- The quantity unit is unknown until verified with evidence; it must never
-- default to base-asset units at discovery.
ALTER TABLE vie.venue_instrument_mappings
  ALTER COLUMN source_quantity_unit DROP NOT NULL;

-- Legacy rows carry no metadata snapshot, rights review or lifecycle evidence.
-- They are demoted (fail closed) rather than assumed approved.
UPDATE vie.venue_instrument_mappings
SET lifecycle_state = CASE mapping_status
      WHEN 'blocked' THEN 'suspended'
      WHEN 'retired' THEN 'retired'
      ELSE 'discovered'
    END,
    mapping_status = CASE mapping_status
      WHEN 'blocked' THEN 'blocked'
      WHEN 'retired' THEN 'retired'
      ELSE 'pending'
    END,
    suspended_at = CASE WHEN mapping_status = 'blocked' THEN now() ELSE NULL END,
    suspension_reason = CASE WHEN mapping_status = 'blocked' THEN 'legacy_blocked_before_migration_003' ELSE NULL END;

ALTER TABLE vie.venue_instrument_mappings
  ADD CONSTRAINT mapping_lifecycle_status_consistent CHECK (
    (lifecycle_state IN ('discovered', 'metadata_validated', 'quantity_unit_verified', 'rights_reviewed') AND mapping_status = 'pending')
    OR (lifecycle_state IN ('approved', 'active') AND mapping_status = 'verified')
    OR (lifecycle_state = 'suspended' AND mapping_status = 'blocked')
    OR (lifecycle_state = 'retired' AND mapping_status = 'retired')
  ),
  ADD CONSTRAINT mapping_metadata_evidence_required CHECK (
    lifecycle_state NOT IN ('metadata_validated', 'quantity_unit_verified', 'rights_reviewed', 'approved', 'active')
    OR (metadata_snapshot_id IS NOT NULL AND price_tick_size IS NOT NULL AND exchange_status IS NOT NULL)
  ),
  ADD CONSTRAINT mapping_quantity_unit_evidence_required CHECK (
    lifecycle_state NOT IN ('quantity_unit_verified', 'rights_reviewed', 'approved', 'active')
    OR (
      quantity_unit_evidence_kind IS NOT NULL
      AND quantity_unit_evidence_uri IS NOT NULL
      AND length(trim(quantity_unit_evidence_uri)) > 0
      AND quantity_unit_verified_at IS NOT NULL
      AND source_quantity_unit IS NOT NULL
      AND (source_quantity_unit = 'base_asset' OR contract_size_in_base_asset IS NOT NULL)
    )
  ),
  ADD CONSTRAINT mapping_rights_review_required CHECK (
    lifecycle_state NOT IN ('rights_reviewed', 'approved', 'active')
    OR (entitlement_id IS NOT NULL AND rights_reviewed_at IS NOT NULL)
  ),
  ADD CONSTRAINT mapping_approval_required CHECK (
    lifecycle_state NOT IN ('approved', 'active') OR approved_at IS NOT NULL
  ),
  ADD CONSTRAINT mapping_activation_recorded CHECK (
    lifecycle_state <> 'active' OR activated_at IS NOT NULL
  ),
  ADD CONSTRAINT mapping_suspension_recorded CHECK (
    lifecycle_state <> 'suspended' OR (suspended_at IS NOT NULL AND suspension_reason IS NOT NULL)
  );

-- Rights entitlement must be approved, current and match venue/product
-- whenever a mapping is (or remains) rights-reviewed, approved or active.
CREATE FUNCTION vie.enforce_mapping_entitlement() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  ent RECORD;
BEGIN
  IF NEW.lifecycle_state IN ('rights_reviewed', 'approved', 'active') THEN
    SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = NEW.entitlement_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Mapping % requires an existing provider entitlement', NEW.mapping_id
        USING ERRCODE = '23514';
    END IF;
    IF ent.rights_status <> 'approved'
       OR ent.venue <> NEW.venue
       OR ent.product_type <> NEW.product_type
       OR (ent.expires_at IS NOT NULL AND ent.expires_at <= now())
       OR (ent.effective_at IS NOT NULL AND ent.effective_at > now()) THEN
      RAISE EXCEPTION 'Mapping % entitlement % is not approved and current for %/%',
        NEW.mapping_id, NEW.entitlement_id, NEW.venue, NEW.product_type
        USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER venue_instrument_mappings_entitlement_gate
  BEFORE INSERT OR UPDATE ON vie.venue_instrument_mappings
  FOR EACH ROW EXECUTE FUNCTION vie.enforce_mapping_entitlement();

-- ---------------------------------------------------------------------------
-- Checkpoints: durable finalized-window watermark.
-- ---------------------------------------------------------------------------
ALTER TABLE vie.ingestion_checkpoints
  ADD COLUMN last_finalized_window_end TIMESTAMPTZ,
  ADD COLUMN commit_count BIGINT NOT NULL DEFAULT 0 CHECK (commit_count >= 0),
  ADD CONSTRAINT checkpoint_finalized_window_aligned CHECK (
    last_finalized_window_end IS NULL
    OR date_trunc('minute', last_finalized_window_end) = last_finalized_window_end
  );

-- ---------------------------------------------------------------------------
-- Aggregates: explicit coverage state; unavailable is never zero.
-- ---------------------------------------------------------------------------
ALTER TABLE vie.market_aggregates_1m
  ALTER COLUMN trade_count DROP NOT NULL,
  ADD COLUMN coverage_state TEXT NOT NULL DEFAULT 'incomplete'
    CHECK (coverage_state IN ('complete', 'incomplete', 'stale', 'degraded', 'sequence_gap', 'unverified_mapping', 'unavailable')),
  ADD COLUMN covered_duration_ms INTEGER CHECK (covered_duration_ms IS NULL OR covered_duration_ms BETWEEN 0 AND 60000),
  ADD COLUMN source_event_time_min TIMESTAMPTZ,
  ADD COLUMN first_source_event_id TEXT,
  ADD COLUMN last_source_event_id TEXT,
  ADD COLUMN adapter_versions JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(adapter_versions) = 'array'),
  ADD COLUMN block_trade_classification_status TEXT NOT NULL DEFAULT 'not_reported'
    CHECK (block_trade_classification_status IN ('not_reported', 'partial', 'complete')),
  ADD COLUMN block_trade_quote_turnover NUMERIC CHECK (block_trade_quote_turnover IS NULL OR block_trade_quote_turnover >= 0),
  ADD COLUMN non_block_trade_quote_turnover NUMERIC CHECK (non_block_trade_quote_turnover IS NULL OR non_block_trade_quote_turnover >= 0),
  ADD COLUMN block_trade_unclassified_quote_turnover NUMERIC
    CHECK (block_trade_unclassified_quote_turnover IS NULL OR block_trade_unclassified_quote_turnover >= 0),
  ADD COLUMN late_event_count INTEGER NOT NULL DEFAULT 0 CHECK (late_event_count >= 0),
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

UPDATE vie.market_aggregates_1m SET coverage_state = 'complete', covered_duration_ms = 60000
WHERE quality_status = 'valid';

ALTER TABLE vie.market_aggregates_1m
  ADD CONSTRAINT market_aggregates_valid_iff_complete CHECK (
    (coverage_state = 'complete') = (quality_status = 'valid')
  ),
  ADD CONSTRAINT market_aggregates_complete_full_coverage CHECK (
    coverage_state <> 'complete' OR covered_duration_ms IS NULL OR covered_duration_ms = 60000
  ),
  ADD CONSTRAINT market_aggregates_unavailable_has_no_measurements CHECK (
    coverage_state <> 'unavailable'
    OR (
      trade_count IS NULL AND base_quantity IS NULL AND quote_turnover IS NULL
      AND open_price IS NULL AND high_price IS NULL AND low_price IS NULL AND close_price IS NULL
      AND taker_buy_quote_turnover IS NULL AND taker_sell_quote_turnover IS NULL
    )
  ),
  ADD CONSTRAINT market_aggregates_unknown_count_only_when_unavailable CHECK (
    trade_count IS NOT NULL OR coverage_state = 'unavailable'
  ),
  ADD CONSTRAINT market_aggregates_block_breakdown_consistent CHECK (
    (
      block_trade_classification_status = 'not_reported'
      AND block_trade_quote_turnover IS NULL
      AND non_block_trade_quote_turnover IS NULL
      AND block_trade_unclassified_quote_turnover IS NULL
    )
    OR
    (
      block_trade_classification_status IN ('partial', 'complete')
      AND provenance = 'trade_derived'
      AND quote_turnover IS NOT NULL
      AND block_trade_quote_turnover IS NOT NULL
      AND non_block_trade_quote_turnover IS NOT NULL
      AND block_trade_unclassified_quote_turnover IS NOT NULL
      AND block_trade_quote_turnover + non_block_trade_quote_turnover + block_trade_unclassified_quote_turnover = quote_turnover
      AND (
        (block_trade_classification_status = 'complete' AND block_trade_unclassified_quote_turnover = 0)
        OR (block_trade_classification_status = 'partial' AND block_trade_unclassified_quote_turnover > 0)
      )
    )
  ),
  ADD CONSTRAINT market_aggregates_taker_sides_reconcile CHECK (
    taker_buy_quote_turnover IS NULL OR taker_sell_quote_turnover IS NULL OR quote_turnover IS NULL
    OR taker_buy_quote_turnover + taker_sell_quote_turnover = quote_turnover
  );

-- Aggregates may only reference a mapping that has passed full approval and
-- must carry that mapping's exact version.
CREATE FUNCTION vie.enforce_aggregate_mapping() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  m RECORD;
BEGIN
  SELECT approved_at, mapping_version INTO m FROM vie.venue_instrument_mappings WHERE mapping_id = NEW.mapping_id;
  IF NEW.provenance = 'trade_derived' AND (m.approved_at IS NULL OR m.mapping_version <> NEW.mapping_version) THEN
    RAISE EXCEPTION 'Aggregate for mapping % requires an approved mapping with version %', NEW.mapping_id, NEW.mapping_version
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER market_aggregates_mapping_gate
  BEFORE INSERT ON vie.market_aggregates_1m
  FOR EACH ROW EXECUTE FUNCTION vie.enforce_aggregate_mapping();

-- ---------------------------------------------------------------------------
-- Durable gap records (recovered and unrecoverable).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.ingestion_gaps (
  gap_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mapping_id UUID NOT NULL REFERENCES vie.venue_instrument_mappings(mapping_id),
  gap_start TIMESTAMPTZ NOT NULL,
  gap_end TIMESTAMPTZ NOT NULL,
  cause TEXT NOT NULL CHECK (length(trim(cause)) > 0),
  recovery_status TEXT NOT NULL CHECK (recovery_status IN ('recovered', 'unrecoverable')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (gap_end >= gap_start),
  UNIQUE (mapping_id, gap_start, gap_end, cause, recovery_status)
);

CREATE INDEX ingestion_gaps_mapping_time_lookup
  ON vie.ingestion_gaps (mapping_id, gap_start DESC);

CREATE TRIGGER ingestion_gaps_append_only
  BEFORE UPDATE OR DELETE ON vie.ingestion_gaps
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

INSERT INTO vie.schema_migrations (version) VALUES ('003_ingestion_runtime');
