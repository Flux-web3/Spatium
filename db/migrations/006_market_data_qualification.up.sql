-- VIE migration 006: market-data rights register enforcement and real-data
-- qualification evidence. NON-PRODUCTION qualification infrastructure: it
-- enables nothing by itself; every collection path stays refused until an
-- owner records an approved, current, matching entitlement.

-- ---------------------------------------------------------------------------
-- Operating profile: where VIE runs and for what purpose (append-only; the
-- latest row is current). Entitlements must match its territory.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.operating_profiles (
  profile_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  territory_code TEXT NOT NULL CHECK (territory_code ~ '^[A-Z]{2}$'),
  location_label TEXT NOT NULL CHECK (length(trim(location_label)) > 0),
  location_kind TEXT NOT NULL CHECK (location_kind IN ('owner_local', 'cloud_region', 'ci', 'test')),
  purpose TEXT NOT NULL CHECK (purpose IN ('private_research')),
  recorded_by TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER operating_profiles_append_only BEFORE UPDATE OR DELETE ON vie.operating_profiles FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE FUNCTION vie.current_territory() RETURNS TEXT
LANGUAGE sql STABLE
AS $$
  SELECT territory_code FROM vie.operating_profiles ORDER BY recorded_at DESC, profile_id DESC LIMIT 1;
$$;

-- ---------------------------------------------------------------------------
-- Granular entitlements. One row = one provider × venue × product × dataset ×
-- access channel × purpose × territory × terms version. Existing rows keep
-- their values; new constraints are NOT VALID so history is not rewritten.
-- ---------------------------------------------------------------------------
-- Purposes (one per entitlement row; an approval for one purpose never covers another):
--   private_historical_research  owner-only historical retrieval, storage and backtesting
--   private_forward_research     owner-only forward collection (live klines/trades) and forward shadow
--   internal_derivation          internally derived features/signals retained beyond research
--   internal_display             display of SPATIUM output inside the product to the owner/team
--   third_party_display          display to anyone else
--   commercial_use               any commercial SPATIUM service
-- The register's permission state is 'approved_' || purpose when rights_status = 'approved'.
ALTER TABLE vie.provider_entitlements DROP CONSTRAINT provider_entitlements_rights_status_check;
ALTER TABLE vie.provider_entitlements
  ADD CONSTRAINT provider_entitlements_rights_status_check CHECK (rights_status IN (
    'unknown', 'pending', 'pending_terms_review', 'pending_written_clarification', 'owner_acceptance_required',
    'approved', 'restricted', 'rejected', 'suspended', 'expired', 'revoked')),
  ADD COLUMN legal_entity TEXT,
  ADD COLUMN data_type TEXT,
  ADD COLUMN endpoint TEXT,
  ADD COLUMN register_source_id TEXT,
  ADD COLUMN terms_document TEXT,
  ADD COLUMN terms_effective_at TIMESTAMPTZ,
  ADD COLUMN terms_retrieved_at TIMESTAMPTZ,
  ADD COLUMN document_hash TEXT CHECK (document_hash IS NULL OR document_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN relevant_clauses JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(relevant_clauses) = 'array'),
  ADD COLUMN storage_permission TEXT NOT NULL DEFAULT 'not_assessed',
  ADD COLUMN retention_permission TEXT NOT NULL DEFAULT 'not_assessed',
  ADD COLUMN historical_backtesting_permission TEXT NOT NULL DEFAULT 'not_assessed',
  ADD COLUMN forward_research_permission TEXT NOT NULL DEFAULT 'not_assessed',
  ADD COLUMN internal_signal_permission TEXT NOT NULL DEFAULT 'not_assessed',
  ADD COLUMN derived_data_permission TEXT NOT NULL DEFAULT 'not_assessed',
  ADD COLUMN internal_display_permission TEXT NOT NULL DEFAULT 'not_assessed',
  ADD COLUMN third_party_display_permission TEXT NOT NULL DEFAULT 'not_assessed',
  ADD COLUMN redistribution_permission TEXT NOT NULL DEFAULT 'not_assessed',
  ADD COLUMN commercial_use_permission TEXT NOT NULL DEFAULT 'not_assessed',
  ADD COLUMN service_monitoring_permission TEXT NOT NULL DEFAULT 'not_assessed',
  ADD COLUMN territorial_constraints TEXT,
  ADD COLUMN attribution_obligations TEXT,
  ADD COLUMN clarification_required TEXT,
  ADD COLUMN written_clarification_ref TEXT,
  ADD COLUMN written_clarification_at TIMESTAMPTZ,
  ADD COLUMN reviewer TEXT,
  ADD COLUMN review_due_at TIMESTAMPTZ;

CREATE FUNCTION vie.is_permission_value(v TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE
AS $$ SELECT v IN ('permitted', 'not_permitted', 'pending_terms_review', 'pending_written_clarification', 'owner_acceptance_required', 'not_assessed') $$;

ALTER TABLE vie.provider_entitlements
  ADD CONSTRAINT provider_entitlements_permission_values CHECK (
    vie.is_permission_value(storage_permission) AND vie.is_permission_value(retention_permission)
    AND vie.is_permission_value(historical_backtesting_permission) AND vie.is_permission_value(forward_research_permission)
    AND vie.is_permission_value(internal_signal_permission) AND vie.is_permission_value(derived_data_permission)
    AND vie.is_permission_value(internal_display_permission) AND vie.is_permission_value(third_party_display_permission)
    AND vie.is_permission_value(redistribution_permission) AND vie.is_permission_value(commercial_use_permission)
    AND vie.is_permission_value(service_monitoring_permission)),
  ADD CONSTRAINT provider_entitlements_channel_values CHECK (
    access_channel IN ('public_rest', 'public_websocket', 'public_websocket_and_rest', 'archive_download')) NOT VALID,
  ADD CONSTRAINT provider_entitlements_purpose_values CHECK (
    purpose IN ('private_historical_research', 'private_forward_research', 'internal_derivation', 'internal_display', 'third_party_display', 'commercial_use')) NOT VALID,
  ADD CONSTRAINT provider_entitlements_dataset_values CHECK (dataset IN ('klines', 'trades', 'risk_limits', 'funding_history', 'fee_schedule')) NOT VALID,
  -- Binance Vision archives: personal, non-production historical backtesting only (Vision Dataset Terms,
  -- last updated 2026-08-26). Never forward/live, display, redistribution or commercial use.
  ADD CONSTRAINT provider_entitlements_vision_scope CHECK (
    provider <> 'binance-vision' OR (
      access_channel = 'archive_download' AND purpose = 'private_historical_research'
      AND forward_research_permission = 'not_permitted' AND third_party_display_permission = 'not_permitted'
      AND redistribution_permission = 'not_permitted' AND commercial_use_permission = 'not_permitted')) NOT VALID,
  -- An approval records who reviewed which retrieved terms, until when, and the purpose-specific
  -- permission; it can never rest on "HTTP 200" or a public endpoint.
  ADD CONSTRAINT provider_entitlements_approval_evidence CHECK (
    rights_status <> 'approved' OR (
      reviewer IS NOT NULL AND length(trim(reviewer)) > 0 AND terms_retrieved_at IS NOT NULL
      AND review_due_at IS NOT NULL AND terms_document IS NOT NULL AND storage_permission = 'permitted'
      AND CASE purpose
        WHEN 'private_historical_research' THEN historical_backtesting_permission = 'permitted'
        WHEN 'private_forward_research' THEN forward_research_permission = 'permitted'
        WHEN 'internal_derivation' THEN derived_data_permission = 'permitted'
        WHEN 'internal_display' THEN internal_display_permission = 'permitted'
        WHEN 'third_party_display' THEN third_party_display_permission = 'permitted'
        WHEN 'commercial_use' THEN commercial_use_permission = 'permitted'
        ELSE false END)) NOT VALID;

-- Register view: the permission state in the register's vocabulary.
CREATE VIEW vie.entitlement_register AS
  SELECT e.*, CASE WHEN e.rights_status = 'approved' THEN 'approved_' || e.purpose ELSE e.rights_status END AS permission_state
    FROM vie.provider_entitlements e;

-- Append-only decision history: every insert and change is recorded in full.
CREATE TABLE vie.entitlement_history (
  history_id BIGSERIAL PRIMARY KEY,
  entitlement_id UUID NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('INSERT', 'UPDATE')),
  row_after JSONB NOT NULL,
  changed_by TEXT NOT NULL DEFAULT current_user,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER entitlement_history_append_only BEFORE UPDATE OR DELETE ON vie.entitlement_history FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE FUNCTION vie.guard_entitlement_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Entitlements are never deleted; record a new status instead' USING ERRCODE = '23514';
  END IF;
  -- The scope of a decision is immutable: a different scope is a different entitlement.
  IF NEW.provider IS DISTINCT FROM OLD.provider OR NEW.venue IS DISTINCT FROM OLD.venue OR NEW.product_type IS DISTINCT FROM OLD.product_type
     OR NEW.dataset IS DISTINCT FROM OLD.dataset OR NEW.access_channel IS DISTINCT FROM OLD.access_channel OR NEW.purpose IS DISTINCT FROM OLD.purpose
     OR NEW.territory_code IS DISTINCT FROM OLD.territory_code OR NEW.terms_version IS DISTINCT FROM OLD.terms_version
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Entitlement scope (provider, venue, product, dataset, channel, purpose, territory, terms version) is immutable' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER provider_entitlements_guard BEFORE UPDATE OR DELETE ON vie.provider_entitlements FOR EACH ROW EXECUTE FUNCTION vie.guard_entitlement_change();

CREATE FUNCTION vie.record_entitlement_history() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO vie.entitlement_history (entitlement_id, operation, row_after) VALUES (NEW.entitlement_id, TG_OP, to_jsonb(NEW));
  RETURN NEW;
END;
$$;
CREATE TRIGGER provider_entitlements_history AFTER INSERT OR UPDATE ON vie.provider_entitlements FOR EACH ROW EXECUTE FUNCTION vie.record_entitlement_history();
-- Existing rows get a baseline history entry.
INSERT INTO vie.entitlement_history (entitlement_id, operation, row_after)
  SELECT entitlement_id, 'INSERT', to_jsonb(e) FROM vie.provider_entitlements e;

-- The single rights decision function. NULL = permitted; otherwise the reason.
CREATE FUNCTION vie.entitlement_refusal(
  p_entitlement_id UUID, p_venue TEXT, p_product TEXT, p_dataset TEXT, p_channel TEXT, p_purpose TEXT, p_at TIMESTAMPTZ
) RETURNS TEXT
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  ent RECORD;
  purpose_permission TEXT;
  territory TEXT := vie.current_territory();
BEGIN
  IF p_entitlement_id IS NULL THEN RETURN 'no_entitlement'; END IF;
  SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = p_entitlement_id;
  IF NOT FOUND THEN RETURN 'unknown_entitlement'; END IF;
  IF ent.rights_status <> 'approved' THEN RETURN 'entitlement_' || ent.rights_status; END IF;
  IF ent.effective_at IS NOT NULL AND ent.effective_at > p_at THEN RETURN 'entitlement_not_yet_effective'; END IF;
  IF ent.expires_at IS NOT NULL AND ent.expires_at <= p_at THEN RETURN 'entitlement_expired'; END IF;
  IF ent.review_due_at IS NULL OR ent.review_due_at <= p_at THEN RETURN 'entitlement_review_overdue'; END IF;
  IF ent.venue <> p_venue THEN RETURN 'venue_mismatch'; END IF;
  IF ent.product_type <> p_product THEN RETURN 'product_mismatch'; END IF;
  IF ent.dataset <> p_dataset THEN RETURN 'dataset_mismatch'; END IF;
  IF ent.access_channel <> p_channel THEN RETURN 'access_channel_mismatch'; END IF;
  IF ent.purpose <> p_purpose THEN RETURN 'purpose_mismatch'; END IF;
  IF territory IS NULL THEN RETURN 'no_operating_territory_recorded'; END IF;
  IF ent.territory_code <> territory THEN RETURN 'territory_mismatch'; END IF;
  IF ent.storage_permission <> 'permitted' THEN RETURN 'storage_not_permitted'; END IF;
  purpose_permission := CASE ent.purpose
    WHEN 'private_historical_research' THEN ent.historical_backtesting_permission
    WHEN 'private_forward_research' THEN ent.forward_research_permission
    WHEN 'internal_derivation' THEN ent.derived_data_permission
    WHEN 'internal_display' THEN ent.internal_display_permission
    WHEN 'third_party_display' THEN ent.third_party_display_permission
    WHEN 'commercial_use' THEN ent.commercial_use_permission END;
  IF purpose_permission IS DISTINCT FROM 'permitted' THEN RETURN 'purpose_permission_' || coalesce(purpose_permission, 'unknown'); END IF;
  IF ent.provider = 'binance-vision' AND (p_channel <> 'archive_download' OR p_purpose <> 'private_historical_research') THEN RETURN 'binance_vision_archive_scope'; END IF;
  IF ent.reviewer IS NULL OR ent.terms_retrieved_at IS NULL OR ent.terms_document IS NULL THEN RETURN 'approval_evidence_incomplete'; END IF;
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Candle series: purpose; REST collection and archive imports each need their
-- own matching entitlement (an archive licence never authorises REST/WS).
-- ---------------------------------------------------------------------------
-- A series is bound to one purpose: historical backfill and forward collection are separate series
-- (a historical entitlement never authorises forward ingestion).
ALTER TABLE vie.candle_series ADD COLUMN purpose TEXT NOT NULL DEFAULT 'private_historical_research'
  CHECK (purpose IN ('private_historical_research', 'private_forward_research'));

DO $$
DECLARE
  c TEXT;
BEGIN
  SELECT conname INTO c FROM pg_constraint
   WHERE conrelid = 'vie.candle_series'::regclass AND contype = 'u'
     AND pg_get_constraintdef(oid) = 'UNIQUE (venue, product_type, symbol, timeframe, source_kind)';
  EXECUTE format('ALTER TABLE vie.candle_series DROP CONSTRAINT %I', c);
END;
$$;
ALTER TABLE vie.candle_series
  ADD CONSTRAINT candle_series_identity UNIQUE (venue, product_type, symbol, timeframe, source_kind, purpose),
  -- Forward shadow evaluation is forward research: never on a historical-purpose series.
  ADD CONSTRAINT candle_series_forward_evaluation_purpose CHECK (NOT forward_evaluation_enabled OR purpose = 'private_forward_research') NOT VALID,
  -- Archive imports (e.g. Binance Vision) are historical research only: never forward/live series.
  ADD CONSTRAINT candle_series_archive_historical CHECK (source_kind <> 'local_import' OR purpose = 'private_historical_research');

-- Resumable backfill progress (mutable progress row per series and run key; evidence lives in candle_fetch_log).
CREATE TABLE vie.candle_backfill_checkpoints (
  series_id UUID NOT NULL REFERENCES vie.candle_series(series_id),
  run_key TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('historical', 'forward')),
  from_time TIMESTAMPTZ NOT NULL,
  until_time TIMESTAMPTZ NOT NULL CHECK (until_time >= from_time),
  cursor_time TIMESTAMPTZ NOT NULL,
  pages INTEGER NOT NULL CHECK (pages >= 0),
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'failed', 'blocked')),
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (series_id, run_key)
);

-- Collection-mode gate used by the collector before its first request.
CREATE FUNCTION vie.series_collection_refusal(p_series_id UUID, p_mode TEXT, p_at TIMESTAMPTZ) RETURNS TEXT
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  s RECORD;
BEGIN
  SELECT * INTO s FROM vie.candle_series WHERE series_id = p_series_id;
  IF NOT FOUND THEN RETURN 'unknown_series'; END IF;
  IF p_mode NOT IN ('historical', 'forward') THEN RETURN 'unknown_collection_mode'; END IF;
  IF p_mode = 'historical' AND s.purpose <> 'private_historical_research' THEN RETURN 'series_purpose_not_historical'; END IF;
  IF p_mode = 'forward' AND s.purpose <> 'private_forward_research' THEN RETURN 'series_purpose_not_forward'; END IF;
  IF s.source_kind <> 'exchange_rest' THEN RETURN 'series_not_exchange_rest'; END IF;
  IF NOT s.collection_enabled THEN RETURN 'collection_not_enabled'; END IF;
  RETURN vie.entitlement_refusal(s.entitlement_id, s.venue, s.product_type, 'klines', 'public_rest', s.purpose, p_at);
END;
$$;

CREATE OR REPLACE FUNCTION vie.enforce_candle_series_rights() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  refusal TEXT;
BEGIN
  IF NEW.collection_enabled THEN
    refusal := vie.entitlement_refusal(NEW.entitlement_id, NEW.venue, NEW.product_type, 'klines', 'public_rest', NEW.purpose, now());
    IF refusal IS NOT NULL THEN
      RAISE EXCEPTION 'Candle collection for %/%/% refused: % (requires an approved, current klines public_rest entitlement for this venue, product, purpose and territory)',
        NEW.venue, NEW.product_type, NEW.symbol, refusal USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.source_kind = 'local_import' AND NEW.entitlement_id IS NOT NULL THEN
    refusal := vie.entitlement_refusal(NEW.entitlement_id, NEW.venue, NEW.product_type, 'klines', 'archive_download', NEW.purpose, now());
    IF refusal IS NOT NULL THEN
      RAISE EXCEPTION 'Archive import entitlement for %/%/% refused: %', NEW.venue, NEW.product_type, NEW.symbol, refusal USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- Every candle write re-checks rights at write time (expiry/revocation stops collection).
CREATE FUNCTION vie.enforce_candle_write_rights() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  s RECORD;
  refusal TEXT;
BEGIN
  SELECT * INTO s FROM vie.candle_series WHERE series_id = NEW.series_id;
  IF s.source_kind = 'fixture' THEN
    RETURN NEW;
  ELSIF s.source_kind = 'exchange_rest' THEN
    IF NOT s.collection_enabled THEN
      RAISE EXCEPTION 'Exchange candles refused: collection is not enabled for series %', s.series_id USING ERRCODE = '23514';
    END IF;
    refusal := vie.entitlement_refusal(s.entitlement_id, s.venue, s.product_type, 'klines', 'public_rest', s.purpose, now());
  ELSE
    refusal := vie.entitlement_refusal(s.entitlement_id, s.venue, s.product_type, 'klines', 'archive_download', s.purpose, now());
  END IF;
  IF refusal IS NOT NULL THEN
    RAISE EXCEPTION 'Candle write refused for series %: %', s.series_id, refusal USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER market_candles_rights_gate BEFORE INSERT ON vie.market_candles FOR EACH ROW EXECUTE FUNCTION vie.enforce_candle_write_rights();

-- Trade-stream mappings are forward ingestion: dataset trades, public WebSocket+REST, private forward research.
CREATE OR REPLACE FUNCTION vie.enforce_mapping_entitlement() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  refusal TEXT;
BEGIN
  IF NEW.lifecycle_state IN ('rights_reviewed', 'approved', 'active') THEN
    IF NEW.entitlement_id IS NULL THEN
      RAISE EXCEPTION 'Mapping % requires an existing provider entitlement', NEW.mapping_id USING ERRCODE = '23514';
    END IF;
    refusal := vie.entitlement_refusal(NEW.entitlement_id, NEW.venue, NEW.product_type, 'trades', 'public_websocket_and_rest', 'private_forward_research', now());
    IF refusal IS NOT NULL THEN
      RAISE EXCEPTION 'Mapping % entitlement % is not approved and current for %/% trades: %',
        NEW.mapping_id, NEW.entitlement_id, NEW.venue, NEW.product_type, refusal USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- External publication needs a separate third-party-display (or commercial) approval; private research,
-- archive data and Binance Vision provenance never qualify.
CREATE FUNCTION vie.series_publication_refusal(p_series_id UUID) RETURNS TEXT
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  s RECORD;
  ent RECORD;
BEGIN
  SELECT * INTO s FROM vie.candle_series WHERE series_id = p_series_id;
  IF NOT FOUND THEN RETURN 'unknown_series'; END IF;
  IF s.source_kind = 'fixture' THEN RETURN 'synthetic_fixture_never_publishable'; END IF;
  IF s.source_kind = 'local_import' THEN RETURN 'archive_import_never_publishable'; END IF;
  IF s.entitlement_id IS NULL THEN RETURN 'no_entitlement'; END IF;
  SELECT * INTO ent FROM vie.provider_entitlements WHERE entitlement_id = s.entitlement_id;
  IF ent.provider = 'binance-vision' THEN RETURN 'binance_vision_archive_never_publishable'; END IF;
  IF ent.purpose NOT IN ('third_party_display', 'commercial_use') THEN RETURN 'entitlement_purpose_' || ent.purpose; END IF;
  IF ent.rights_status <> 'approved' THEN RETURN 'entitlement_' || ent.rights_status; END IF;
  IF ent.third_party_display_permission <> 'permitted' THEN RETURN 'third_party_display_' || ent.third_party_display_permission; END IF;
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Endpoint access blocks (403/418/451 etc.): append-only block/clear events.
-- While the latest event for an origin is a block, collection refuses to call it.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.endpoint_access_events (
  event_id BIGSERIAL PRIMARY KEY,
  origin TEXT NOT NULL CHECK (origin ~ '^https://[a-z0-9.-]+$' OR origin ~ '^wss://[a-z0-9.-]+(:[0-9]+)?$'),
  event TEXT NOT NULL CHECK (event IN ('blocked', 'cleared')),
  http_status INTEGER,
  reason TEXT NOT NULL,
  location_label TEXT,
  recorded_by TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER endpoint_access_events_append_only BEFORE UPDATE OR DELETE ON vie.endpoint_access_events FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE FUNCTION vie.endpoint_block_reason(p_origin TEXT) RETURNS TEXT
LANGUAGE sql STABLE
AS $$
  SELECT CASE WHEN event = 'blocked' THEN 'endpoint_blocked_http_' || coalesce(http_status::text, 'unknown') || ': ' || reason END
    FROM vie.endpoint_access_events WHERE origin = p_origin ORDER BY event_id DESC LIMIT 1;
$$;

-- ---------------------------------------------------------------------------
-- Connectivity qualification results (one row per endpoint test).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.endpoint_qualifications (
  qualification_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id TEXT NOT NULL,
  location_label TEXT NOT NULL,
  location_kind TEXT NOT NULL CHECK (location_kind IN ('owner_local', 'cloud_region', 'ci', 'dev_sandbox', 'test')),
  endpoint_key TEXT NOT NULL,
  url TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('reachable_schema_valid', 'reachable_schema_invalid', 'blocked_region', 'banned', 'rate_limited', 'http_error', 'unreachable', 'skipped')),
  result JSONB NOT NULL CHECK (jsonb_typeof(result) = 'object'),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  UNIQUE (run_id, endpoint_key)
);
CREATE TRIGGER endpoint_qualifications_append_only BEFORE UPDATE OR DELETE ON vie.endpoint_qualifications FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- Candle fetch evidence: one row per REST page (provenance, page hash, counts).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.candle_fetch_log (
  fetch_id BIGSERIAL PRIMARY KEY,
  series_id UUID NOT NULL REFERENCES vie.candle_series(series_id),
  endpoint TEXT NOT NULL,
  requested_start TIMESTAMPTZ NOT NULL,
  page_limit INTEGER NOT NULL CHECK (page_limit > 0),
  fetched_at TIMESTAMPTZ NOT NULL,
  rows_received INTEGER NOT NULL CHECK (rows_received >= 0),
  closed_rows INTEGER NOT NULL CHECK (closed_rows >= 0),
  open_rows_skipped INTEGER NOT NULL CHECK (open_rows_skipped >= 0),
  invalid_rows INTEGER NOT NULL CHECK (invalid_rows >= 0),
  out_of_order_rows INTEGER NOT NULL CHECK (out_of_order_rows >= 0),
  duplicate_rows_in_page INTEGER NOT NULL CHECK (duplicate_rows_in_page >= 0),
  inserted INTEGER NOT NULL CHECK (inserted >= 0),
  identical_duplicates INTEGER NOT NULL CHECK (identical_duplicates >= 0),
  conflicts INTEGER NOT NULL CHECK (conflicts >= 0),
  rejected INTEGER NOT NULL CHECK (rejected >= 0),
  page_content_hash TEXT NOT NULL CHECK (page_content_hash ~ '^[0-9a-f]{64}$'),
  invalid_samples JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(invalid_samples) = 'array')
);
CREATE TRIGGER candle_fetch_log_append_only BEFORE UPDATE OR DELETE ON vie.candle_fetch_log FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- Deterministic coverage reports (immutable; identical content stored once).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.candle_coverage_reports (
  report_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  series_id UUID NOT NULL REFERENCES vie.candle_series(series_id),
  report_version TEXT NOT NULL,
  as_of TIMESTAMPTZ NOT NULL,
  integrity_status TEXT NOT NULL CHECK (integrity_status IN ('pass', 'fail')),
  data_class TEXT NOT NULL CHECK (data_class IN ('exchange', 'synthetic', 'local_import')),
  data_snapshot_hash TEXT NOT NULL CHECK (data_snapshot_hash ~ '^[0-9a-f]{64}$'),
  report JSONB NOT NULL CHECK (jsonb_typeof(report) = 'object'),
  report_hash TEXT NOT NULL CHECK (report_hash ~ '^[0-9a-f]{64}$'),
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (series_id, report_hash)
);
CREATE TRIGGER candle_coverage_reports_append_only BEFORE UPDATE OR DELETE ON vie.candle_coverage_reports FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- Forward data-quality: runtime health samples and daily reports.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.runtime_health_samples (
  sample_id BIGSERIAL PRIMARY KEY,
  sampled_at TIMESTAMPTZ NOT NULL,
  location_label TEXT NOT NULL,
  mode TEXT NOT NULL,
  sample JSONB NOT NULL CHECK (jsonb_typeof(sample) = 'object')
);
CREATE INDEX runtime_health_samples_time ON vie.runtime_health_samples (sampled_at);
CREATE TRIGGER runtime_health_samples_append_only BEFORE UPDATE OR DELETE ON vie.runtime_health_samples FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE TABLE vie.feed_quality_daily (
  report_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  report_date DATE NOT NULL,
  report_version TEXT NOT NULL,
  report JSONB NOT NULL CHECK (jsonb_typeof(report) = 'object'),
  report_hash TEXT NOT NULL CHECK (report_hash ~ '^[0-9a-f]{64}$'),
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (report_date, report_hash)
);
CREATE TRIGGER feed_quality_daily_append_only BEFORE UPDATE OR DELETE ON vie.feed_quality_daily FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- Frozen research protocol: the final out-of-sample evaluation is one-shot.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.protocol_oos_evaluations (
  protocol_hash TEXT NOT NULL CHECK (protocol_hash ~ '^[0-9a-f]{64}$'),
  series_id UUID NOT NULL REFERENCES vie.candle_series(series_id),
  run_key TEXT NOT NULL,
  config_hash TEXT NOT NULL CHECK (config_hash ~ '^[0-9a-f]{64}$'),
  evaluated_by TEXT NOT NULL,
  evaluated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (protocol_hash, series_id)
);
CREATE TRIGGER protocol_oos_evaluations_append_only BEFORE UPDATE OR DELETE ON vie.protocol_oos_evaluations FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

INSERT INTO vie.schema_migrations (version) VALUES ('006_market_data_qualification');
