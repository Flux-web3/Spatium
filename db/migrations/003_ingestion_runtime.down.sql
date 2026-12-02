-- Reverse migration 003 schema changes.
-- WARNING: lossy. Gap records, metadata snapshots and lifecycle evidence are
-- dropped, and aggregate rows whose trade count is unknown ("unavailable")
-- are deleted rather than converted to zero. Legacy mapping demotion
-- performed by 003 up is not reversed. Use only on disposable databases or
-- with an approved backup and rollback plan.

DROP TABLE vie.ingestion_gaps;

DROP TRIGGER market_aggregates_mapping_gate ON vie.market_aggregates_1m;
DROP FUNCTION vie.enforce_aggregate_mapping();

DELETE FROM vie.market_aggregates_1m WHERE trade_count IS NULL;

ALTER TABLE vie.market_aggregates_1m
  DROP CONSTRAINT market_aggregates_taker_sides_reconcile,
  DROP CONSTRAINT market_aggregates_block_breakdown_consistent,
  DROP CONSTRAINT market_aggregates_unknown_count_only_when_unavailable,
  DROP CONSTRAINT market_aggregates_unavailable_has_no_measurements,
  DROP CONSTRAINT market_aggregates_complete_full_coverage,
  DROP CONSTRAINT market_aggregates_valid_iff_complete,
  DROP COLUMN updated_at,
  DROP COLUMN late_event_count,
  DROP COLUMN block_trade_unclassified_quote_turnover,
  DROP COLUMN non_block_trade_quote_turnover,
  DROP COLUMN block_trade_quote_turnover,
  DROP COLUMN block_trade_classification_status,
  DROP COLUMN adapter_versions,
  DROP COLUMN last_source_event_id,
  DROP COLUMN first_source_event_id,
  DROP COLUMN source_event_time_min,
  DROP COLUMN covered_duration_ms,
  DROP COLUMN coverage_state,
  ALTER COLUMN trade_count SET NOT NULL;

ALTER TABLE vie.ingestion_checkpoints
  DROP CONSTRAINT checkpoint_finalized_window_aligned,
  DROP COLUMN commit_count,
  DROP COLUMN last_finalized_window_end;

DROP TRIGGER venue_instrument_mappings_entitlement_gate ON vie.venue_instrument_mappings;
DROP FUNCTION vie.enforce_mapping_entitlement();

ALTER TABLE vie.venue_instrument_mappings
  DROP CONSTRAINT mapping_suspension_recorded,
  DROP CONSTRAINT mapping_activation_recorded,
  DROP CONSTRAINT mapping_approval_required,
  DROP CONSTRAINT mapping_rights_review_required,
  DROP CONSTRAINT mapping_quantity_unit_evidence_required,
  DROP CONSTRAINT mapping_metadata_evidence_required,
  DROP CONSTRAINT mapping_lifecycle_status_consistent,
  DROP COLUMN updated_at,
  DROP COLUMN metadata_drift,
  DROP COLUMN metadata_checked_at,
  DROP COLUMN suspension_reason,
  DROP COLUMN suspended_at,
  DROP COLUMN activated_at,
  DROP COLUMN approved_by,
  DROP COLUMN approved_at,
  DROP COLUMN rights_reviewed_at,
  DROP COLUMN entitlement_id,
  DROP COLUMN quantity_unit_verified_at,
  DROP COLUMN quantity_unit_evidence_uri,
  DROP COLUMN quantity_unit_evidence_kind,
  DROP COLUMN quote_precision,
  DROP COLUMN base_precision,
  DROP COLUMN min_notional_or_order_amount,
  DROP COLUMN max_market_source_quantity,
  DROP COLUMN max_source_quantity,
  DROP COLUMN min_source_quantity,
  DROP COLUMN quantity_step,
  DROP COLUMN price_tick_size,
  DROP COLUMN exchange_status,
  DROP COLUMN contract_type,
  DROP COLUMN metadata_snapshot_id,
  DROP COLUMN lifecycle_state;

DROP TABLE vie.instrument_metadata_snapshots;

-- Mappings discovered without a verified unit cannot satisfy the original
-- NOT NULL column; remove them (and only them) rather than invent a unit.
DELETE FROM vie.ingestion_checkpoints c USING vie.venue_instrument_mappings m
  WHERE c.mapping_id = m.mapping_id AND m.source_quantity_unit IS NULL;
DELETE FROM vie.venue_instrument_mappings WHERE source_quantity_unit IS NULL;
ALTER TABLE vie.venue_instrument_mappings ALTER COLUMN source_quantity_unit SET NOT NULL;

DELETE FROM vie.schema_migrations WHERE version = '003_ingestion_runtime';

ALTER TABLE vie.schema_migrations DROP COLUMN checksum;
