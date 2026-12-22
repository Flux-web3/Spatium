-- Migration 042: Crypto Fundamental Intelligence Engine (CFIE) foundation.
-- Provenance: adapted from Synodos PR #10 (branch feat/crypto-fundamental-event-foundation, head
-- 1edfd341d3ae6f6829c02281378900b2c8100a4b) migrations 0017, 0019, 0020 and 0021. See
-- docs/fundamentals/MIGRATION-LEDGER.md for the file-by-file source-to-target mapping.
--
-- Additive only. No provider is enabled, no rights are granted, no feed is connected and no data is
-- fetched by this migration. Every source starts disabled with no rights version; an owner must review
-- the provider's terms, append a rights version and then enable the source (the enable is refused
-- without a current approved ingest grant). Public accessibility is never treated as permission.
--
-- Rights are checked independently per purpose (ingest, store headline/excerpt, derive, model, display
-- title/excerpt/derived, alert, export, retain history, replay), both in the engine and in the database.
-- No raw article body, HTML, image or arbitrary provider payload is stored.

-- ---------------------------------------------------------------------------------------------------
-- Source registry (owner-managed configuration; identity fields immutable, never deleted).
CREATE TABLE vie.fi_content_sources (
  source_id      TEXT PRIMARY KEY CHECK (source_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{1,79}$'),
  display_name   TEXT NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 160),
  source_class   TEXT NOT NULL CHECK (source_class IN (
    'OFFICIAL_PRIMARY', 'LICENSED_NEWS', 'AGGREGATOR', 'ONCHAIN_PROVIDER',
    'MACRO_OFFICIAL', 'HAZARD_OFFICIAL', 'USER_SUBMITTED', 'SYNTHETIC_FIXTURE')),
  homepage_url   TEXT CHECK (homepage_url IS NULL OR homepage_url ~ '^https://'),
  enabled        BOOLEAN NOT NULL DEFAULT false,
  enabled_changed_at TIMESTAMPTZ,
  enabled_changed_by TEXT CHECK (enabled_changed_by IS NULL OR length(btrim(enabled_changed_by)) BETWEEN 1 AND 120),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE vie.fi_content_sources IS
  'CFIE source registry. enabled=false by default; enabling requires a current APPROVED rights version that permits ingest.';

CREATE TABLE vie.fi_source_rights (
  source_id              TEXT NOT NULL REFERENCES vie.fi_content_sources (source_id),
  version                INTEGER NOT NULL CHECK (version > 0),
  status                 TEXT NOT NULL CHECK (status IN ('APPROVED', 'SUSPENDED', 'REVOKED')),
  effective_at           TIMESTAMPTZ NOT NULL,
  expires_at             TIMESTAMPTZ NOT NULL,
  revoked_at             TIMESTAMPTZ,
  can_ingest             BOOLEAN NOT NULL DEFAULT false,
  can_store_metadata     BOOLEAN NOT NULL DEFAULT false,
  can_store_headline     BOOLEAN NOT NULL DEFAULT false,
  can_store_excerpt      BOOLEAN NOT NULL DEFAULT false,
  can_derive             BOOLEAN NOT NULL DEFAULT false,
  can_model_process      BOOLEAN NOT NULL DEFAULT false,
  can_display_title      BOOLEAN NOT NULL DEFAULT false,
  can_display_excerpt    BOOLEAN NOT NULL DEFAULT false,
  can_display_derived    BOOLEAN NOT NULL DEFAULT false,
  can_alert              BOOLEAN NOT NULL DEFAULT false,
  can_export             BOOLEAN NOT NULL DEFAULT false,
  can_retain_history     BOOLEAN NOT NULL DEFAULT false,
  can_historical_replay  BOOLEAN NOT NULL DEFAULT false,
  retention_days         INTEGER CHECK (retention_days IS NULL OR retention_days BETWEEN 1 AND 3650),
  attribution_text       TEXT CHECK (attribution_text IS NULL OR length(attribution_text) <= 500),
  max_excerpt_chars      INTEGER NOT NULL DEFAULT 0 CHECK (max_excerpt_chars BETWEEN 0 AND 4000),
  terms_reference        TEXT NOT NULL CHECK (length(btrim(terms_reference)) BETWEEN 1 AND 2048),
  terms_evidence_sha256  TEXT NOT NULL CHECK (terms_evidence_sha256 ~ '^[a-f0-9]{64}$'),
  reviewer               TEXT NOT NULL CHECK (length(btrim(reviewer)) BETWEEN 1 AND 120),
  review_notes           TEXT CHECK (review_notes IS NULL OR length(review_notes) <= 4000),
  recorded_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, version),
  CHECK (expires_at > effective_at),
  CHECK ((status = 'REVOKED') = (revoked_at IS NOT NULL)),
  CHECK (NOT can_store_headline OR can_store_metadata),
  CHECK (NOT can_store_excerpt OR can_store_metadata),
  CHECK (NOT can_derive OR (can_ingest AND can_store_metadata)),
  CHECK (NOT can_model_process OR can_derive),
  CHECK (NOT can_display_title OR (can_store_headline AND can_derive)),
  CHECK (NOT can_display_excerpt OR (can_display_title AND can_store_excerpt)),
  CHECK (NOT can_display_derived OR can_derive),
  CHECK (NOT can_alert OR (can_display_title AND can_derive)),
  CHECK (NOT can_export OR can_display_title),
  CHECK (NOT can_retain_history OR can_store_metadata),
  CHECK (NOT can_historical_replay OR can_retain_history),
  CHECK (can_store_excerpt OR max_excerpt_chars = 0)
);
CREATE INDEX fi_source_rights_current_idx ON vie.fi_source_rights (source_id, version DESC);
COMMENT ON TABLE vie.fi_source_rights IS
  'Append-only, versioned per-purpose rights grants. The latest version is authoritative; a new version (SUSPENDED/REVOKED) withdraws rights.';

-- Rights insertion serialises with engine checks: the engine takes the same advisory lock before reading
-- the current grant, so a revocation either precedes an action or commits after it.
CREATE FUNCTION vie.fi_source_lock_key(p_source_id TEXT) RETURNS BIGINT
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT hashtextextended('vie-fi-source-rights:' || p_source_id, 0);
$$;

CREATE FUNCTION vie.fi_source_rights_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE latest INTEGER;
BEGIN
  PERFORM pg_advisory_xact_lock(vie.fi_source_lock_key(NEW.source_id));
  SELECT max(version) INTO latest FROM vie.fi_source_rights WHERE source_id = NEW.source_id;
  IF NEW.version <> coalesce(latest, 0) + 1 THEN
    RAISE EXCEPTION 'rights versions must be contiguous: expected %, got %', coalesce(latest, 0) + 1, NEW.version
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_source_rights_insert_guard BEFORE INSERT ON vie.fi_source_rights
  FOR EACH ROW EXECUTE FUNCTION vie.fi_source_rights_insert_guard();

-- The single database-side rights gate. Returns NULL when the purpose is permitted at p_at, otherwise
-- a stable refusal code. Only the latest rights version counts (a later SUSPENDED/REVOKED version wins).
-- SECURITY DEFINER (same pattern as vie.market_alert_audience / vie.scan_entitlement): the product role reads only
-- vie_app views and has no access to vie.fi_* tables, yet the views must evaluate rights per row. The function is
-- read-only and STABLE, pins search_path, returns a refusal code (never content), and EXECUTE is limited to the
-- engine and product roles.
CREATE FUNCTION vie.fi_source_rights_refusal(p_source_id TEXT, p_purpose TEXT, p_at TIMESTAMPTZ DEFAULT now()) RETURNS TEXT
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r vie.fi_source_rights%ROWTYPE;
  src vie.fi_content_sources%ROWTYPE;
  allowed BOOLEAN;
BEGIN
  SELECT * INTO src FROM vie.fi_content_sources WHERE source_id = p_source_id;
  IF NOT FOUND THEN RETURN 'unknown_source'; END IF;
  SELECT * INTO r FROM vie.fi_source_rights WHERE source_id = p_source_id ORDER BY version DESC LIMIT 1;
  IF NOT FOUND THEN RETURN 'no_rights_recorded'; END IF;
  IF p_at IS NULL OR r.effective_at > p_at THEN RETURN 'rights_not_yet_effective'; END IF;
  IF r.expires_at <= p_at THEN RETURN 'rights_expired'; END IF;
  IF r.revoked_at IS NOT NULL AND r.revoked_at <= p_at THEN RETURN 'rights_revoked'; END IF;
  IF r.status <> 'APPROVED' THEN RETURN 'rights_' || lower(r.status); END IF;
  allowed := CASE p_purpose
    WHEN 'INGEST' THEN r.can_ingest AND r.can_store_metadata AND src.enabled
    WHEN 'STORE_HEADLINE' THEN r.can_store_headline
    WHEN 'STORE_EXCERPT' THEN r.can_store_excerpt
    WHEN 'DERIVE' THEN r.can_derive
    WHEN 'MODEL' THEN r.can_model_process
    WHEN 'DISPLAY_TITLE' THEN r.can_display_title
    WHEN 'DISPLAY_EXCERPT' THEN r.can_display_excerpt
    WHEN 'DISPLAY_DERIVED' THEN r.can_display_derived
    WHEN 'ALERT' THEN r.can_alert
    WHEN 'EXPORT' THEN r.can_export
    WHEN 'HISTORY' THEN r.can_retain_history
    WHEN 'REPLAY' THEN r.can_retain_history AND r.can_historical_replay
  END;
  IF allowed IS NULL THEN RETURN 'unknown_purpose'; END IF;
  IF p_purpose = 'INGEST' AND NOT src.enabled THEN RETURN 'source_disabled'; END IF;
  IF NOT allowed THEN RETURN 'purpose_not_permitted:' || lower(p_purpose); END IF;
  RETURN NULL;
END;
$$;
COMMENT ON FUNCTION vie.fi_source_rights_refusal(TEXT, TEXT, TIMESTAMPTZ) IS
  'CFIE rights gate: NULL = permitted. Purposes: INGEST, STORE_HEADLINE, STORE_EXCERPT, DERIVE, MODEL, DISPLAY_TITLE, DISPLAY_EXCERPT, DISPLAY_DERIVED, ALERT, EXPORT, HISTORY, REPLAY.';

-- Identity fields are immutable; enabling requires a current approved ingest grant (fail closed).
CREATE FUNCTION vie.fi_content_source_update_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE refusal TEXT;
BEGIN
  IF NEW.source_id <> OLD.source_id OR NEW.source_class <> OLD.source_class
     OR NEW.homepage_url IS DISTINCT FROM OLD.homepage_url OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'source identity fields are immutable; register a new source' USING ERRCODE = 'restrict_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(vie.fi_source_lock_key(OLD.source_id));
  IF NEW.enabled AND NOT OLD.enabled THEN
    SELECT CASE
      WHEN r.source_id IS NULL THEN 'no_rights_recorded'
      WHEN r.status <> 'APPROVED' THEN 'rights_' || lower(r.status)
      WHEN r.effective_at > now() THEN 'rights_not_yet_effective'
      WHEN r.expires_at <= now() THEN 'rights_expired'
      WHEN NOT (r.can_ingest AND r.can_store_metadata) THEN 'purpose_not_permitted:ingest'
      WHEN NOT r.can_retain_history THEN 'purpose_not_permitted:history'
    END INTO refusal
    FROM (SELECT 1) one
    LEFT JOIN LATERAL (SELECT * FROM vie.fi_source_rights x WHERE x.source_id = OLD.source_id ORDER BY x.version DESC LIMIT 1) r ON true;
    IF refusal IS NOT NULL THEN
      RAISE EXCEPTION 'source % cannot be enabled: %', OLD.source_id, refusal USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.enabled_changed_by IS NULL THEN
      RAISE EXCEPTION 'enabling a source requires enabled_changed_by' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.enabled IS DISTINCT FROM OLD.enabled THEN NEW.enabled_changed_at := clock_timestamp(); END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_content_sources_update_guard BEFORE UPDATE ON vie.fi_content_sources
  FOR EACH ROW EXECUTE FUNCTION vie.fi_content_source_update_guard();
CREATE TRIGGER fi_content_sources_no_delete BEFORE DELETE ON vie.fi_content_sources
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
CREATE FUNCTION vie.fi_content_source_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.enabled THEN
    RAISE EXCEPTION 'sources are registered disabled; record rights, then enable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_content_sources_insert_guard BEFORE INSERT ON vie.fi_content_sources
  FOR EACH ROW EXECUTE FUNCTION vie.fi_content_source_insert_guard();

-- ---------------------------------------------------------------------------------------------------
-- Source observations: metadata, optional rights-permitted headline/excerpt, content hash, and six
-- separate timestamps (occurred / published / source-updated / first-seen / ingested / recorded).
CREATE TABLE vie.fi_source_observations (
  observation_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id          TEXT NOT NULL,
  rights_version     INTEGER NOT NULL,
  source_event_id    TEXT NOT NULL CHECK (length(btrim(source_event_id)) BETWEEN 1 AND 240),
  canonical_url      TEXT CHECK (canonical_url IS NULL OR (canonical_url ~ '^https://' AND length(canonical_url) <= 2048)),
  publisher          TEXT CHECK (publisher IS NULL OR length(publisher) <= 160),
  headline           TEXT CHECK (headline IS NULL OR length(headline) <= 500),
  excerpt            TEXT CHECK (excerpt IS NULL OR length(excerpt) <= 4000),
  content_sha256     TEXT NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  language           TEXT CHECK (language IS NULL OR language ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  observed_category  TEXT NOT NULL CHECK (observed_category IN (
    'CEX_LISTING', 'CEX_DELISTING', 'CEX_RESTRICTION', 'TOKEN_LAUNCH', 'TOKEN_UNLOCK',
    'TOKEN_EMISSION', 'TOKEN_BURN', 'TOKEN_BUYBACK', 'TREASURY_ACTIVITY', 'PROTOCOL_LAUNCH',
    'PROTOCOL_UPGRADE', 'INTEGRATION', 'GOVERNANCE', 'EXPLOIT', 'OUTAGE', 'REGULATORY',
    'MACRO', 'INSTITUTIONAL_FLOW', 'ONCHAIN_FLOW', 'DERIVATIVES_POSITIONING', 'GEOPOLITICAL',
    'NATURAL_HAZARD', 'OTHER')),
  published_at       TIMESTAMPTZ,
  event_occurred_at  TIMESTAMPTZ,
  source_updated_at  TIMESTAMPTZ,
  first_seen_at      TIMESTAMPTZ NOT NULL,
  ingested_at        TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  data_class         TEXT NOT NULL CHECK (data_class IN ('SYNTHETIC', 'REPLAY', 'LICENSED_EXTERNAL', 'PUBLIC_EXTERNAL', 'USER_SUBMITTED')),
  ingestion_run_id   UUID,
  recorded_at        TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (source_id, rights_version) REFERENCES vie.fi_source_rights (source_id, version),
  CHECK (published_at IS NULL OR published_at <= first_seen_at),
  CHECK (first_seen_at <= ingested_at),
  CHECK (source_updated_at IS NULL OR source_updated_at <= ingested_at),
  CHECK (ingested_at <= recorded_at)
);
CREATE UNIQUE INDEX fi_source_observations_dedupe_idx ON vie.fi_source_observations (
  source_id, source_event_id, COALESCE(source_updated_at, '-infinity'::timestamptz), content_sha256);
CREATE INDEX fi_source_observations_first_seen_idx ON vie.fi_source_observations (first_seen_at DESC, observation_id);
CREATE INDEX fi_source_observations_event_time_idx ON vie.fi_source_observations (event_occurred_at, observed_category);

-- Database-side enforcement of the ingest gate (defence in depth behind the engine's own checks).
CREATE FUNCTION vie.fi_source_observation_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  src vie.fi_content_sources%ROWTYPE;
  r vie.fi_source_rights%ROWTYPE;
  refusal TEXT;
  ok_class BOOLEAN;
BEGIN
  -- The database clock is authoritative: a caller cannot backdate ingestion or recording to slip past a
  -- later revocation or to make evidence look known before a market move (no look-ahead).
  NEW.recorded_at := clock_timestamp();
  IF NEW.ingested_at > NEW.recorded_at OR NEW.ingested_at < NEW.recorded_at - interval '1 hour' THEN
    RAISE EXCEPTION 'ingested_at must be within the hour before recording' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(vie.fi_source_lock_key(NEW.source_id));
  SELECT * INTO src FROM vie.fi_content_sources WHERE source_id = NEW.source_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown source %', NEW.source_id USING ERRCODE = 'foreign_key_violation'; END IF;
  SELECT * INTO r FROM vie.fi_source_rights WHERE source_id = NEW.source_id ORDER BY version DESC LIMIT 1;
  IF NOT FOUND OR r.version <> NEW.rights_version THEN
    RAISE EXCEPTION 'observation must cite the current rights version of %', NEW.source_id USING ERRCODE = 'check_violation';
  END IF;
  refusal := vie.fi_source_rights_refusal(NEW.source_id, 'INGEST', NEW.recorded_at);
  IF refusal IS NULL THEN refusal := vie.fi_source_rights_refusal(NEW.source_id, 'HISTORY', NEW.recorded_at); END IF;
  IF refusal IS NULL AND NEW.data_class = 'REPLAY' THEN refusal := vie.fi_source_rights_refusal(NEW.source_id, 'REPLAY', NEW.recorded_at); END IF;
  IF refusal IS NULL AND NEW.headline IS NOT NULL AND NOT r.can_store_headline THEN refusal := 'purpose_not_permitted:store_headline'; END IF;
  IF refusal IS NULL AND NEW.excerpt IS NOT NULL AND (NOT r.can_store_excerpt OR length(NEW.excerpt) > r.max_excerpt_chars) THEN
    refusal := 'purpose_not_permitted:store_excerpt';
  END IF;
  IF refusal IS NOT NULL THEN
    RAISE EXCEPTION 'observation refused for %: %', NEW.source_id, refusal USING ERRCODE = 'check_violation';
  END IF;
  ok_class := (NEW.data_class = 'SYNTHETIC' AND src.source_class = 'SYNTHETIC_FIXTURE')
    OR (NEW.data_class = 'LICENSED_EXTERNAL' AND src.source_class IN ('OFFICIAL_PRIMARY','LICENSED_NEWS','AGGREGATOR','ONCHAIN_PROVIDER','MACRO_OFFICIAL','HAZARD_OFFICIAL'))
    OR (NEW.data_class = 'PUBLIC_EXTERNAL' AND src.source_class IN ('MACRO_OFFICIAL','HAZARD_OFFICIAL','OFFICIAL_PRIMARY'))
    OR (NEW.data_class = 'REPLAY' AND src.source_class <> 'USER_SUBMITTED')
    OR (NEW.data_class = 'USER_SUBMITTED' AND src.source_class = 'USER_SUBMITTED');
  IF NOT ok_class THEN
    RAISE EXCEPTION 'data class % is not compatible with source class %', NEW.data_class, src.source_class USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_source_observations_insert_guard BEFORE INSERT ON vie.fi_source_observations
  FOR EACH ROW EXECUTE FUNCTION vie.fi_source_observation_insert_guard();

-- ---------------------------------------------------------------------------------------------------
-- Canonical events, immutable versions and source lineage.
CREATE TABLE vie.fi_events (
  event_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  canonical_key          TEXT NOT NULL CHECK (canonical_key ~ '^[a-f0-9]{64}$'),
  canonical_key_version  TEXT NOT NULL CHECK (canonical_key_version = 'event-key-v1'),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (canonical_key_version, canonical_key)
);

CREATE TABLE vie.fi_event_versions (
  event_id           UUID NOT NULL REFERENCES vie.fi_events (event_id),
  version            INTEGER NOT NULL CHECK (version > 0),
  category           TEXT NOT NULL CHECK (category IN (
    'CEX_LISTING', 'CEX_DELISTING', 'CEX_RESTRICTION', 'TOKEN_LAUNCH', 'TOKEN_UNLOCK',
    'TOKEN_EMISSION', 'TOKEN_BURN', 'TOKEN_BUYBACK', 'TREASURY_ACTIVITY', 'PROTOCOL_LAUNCH',
    'PROTOCOL_UPGRADE', 'INTEGRATION', 'GOVERNANCE', 'EXPLOIT', 'OUTAGE', 'REGULATORY',
    'MACRO', 'INSTITUTIONAL_FLOW', 'ONCHAIN_FLOW', 'DERIVATIVES_POSITIONING', 'GEOPOLITICAL',
    'NATURAL_HAZARD', 'OTHER')),
  status             TEXT NOT NULL CHECK (status IN (
    'SCHEDULED', 'REPORTED_UNCONFIRMED', 'CORROBORATED', 'ESCALATED', 'UPDATED', 'RESOLVED', 'RETRACTED', 'SUPERSEDED')),
  severity           TEXT NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL', 'UNKNOWN')),
  source_confidence  TEXT NOT NULL CHECK (source_confidence IN ('UNVERIFIED', 'SINGLE_SOURCE', 'INDEPENDENTLY_CORROBORATED', 'PRIMARY_CONFIRMED')),
  title              TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 500),
  summary            TEXT CHECK (summary IS NULL OR length(summary) <= 4000),
  event_occurred_at  TIMESTAMPTZ,
  time_precision     TEXT NOT NULL CHECK (time_precision IN ('EXACT', 'DATE', 'ESTIMATED', 'UNKNOWN')),
  facts              JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(facts) = 'array'),
  geographies        JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(geographies) = 'array'),
  content_sha256     TEXT NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  recorded_at        TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (event_id, version),
  UNIQUE (event_id, content_sha256),
  CHECK (status <> 'CORROBORATED' OR source_confidence IN ('INDEPENDENTLY_CORROBORATED', 'PRIMARY_CONFIRMED'))
);
CREATE FUNCTION vie.fi_stamp_event_clock() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'fi_events' THEN NEW.created_at := clock_timestamp(); ELSE NEW.recorded_at := clock_timestamp(); END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_events_clock BEFORE INSERT ON vie.fi_events FOR EACH ROW EXECUTE FUNCTION vie.fi_stamp_event_clock();
CREATE TRIGGER fi_event_versions_clock BEFORE INSERT ON vie.fi_event_versions FOR EACH ROW EXECUTE FUNCTION vie.fi_stamp_event_clock();
CREATE INDEX fi_event_versions_category_idx ON vie.fi_event_versions (category, status, recorded_at DESC);

CREATE TABLE vie.fi_event_observations (
  event_id       UUID NOT NULL,
  event_version  INTEGER NOT NULL,
  observation_id UUID NOT NULL REFERENCES vie.fi_source_observations (observation_id),
  lineage_type   TEXT NOT NULL CHECK (lineage_type IN (
    'ORIGINATES', 'SYNDICATED_COPY', 'INDEPENDENT_CORROBORATION', 'UPDATES', 'CORRECTS', 'RETRACTS')),
  recorded_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (event_id, event_version, observation_id, lineage_type),
  FOREIGN KEY (event_id, event_version) REFERENCES vie.fi_event_versions (event_id, version)
);
CREATE INDEX fi_event_observations_observation_idx ON vie.fi_event_observations (observation_id);

CREATE FUNCTION vie.fi_event_version_lock_key(p_event_id UUID, p_version INTEGER) RETURNS BIGINT
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT hashtextextended('vie-fi-event-version:' || p_event_id::text || ':' || p_version::text, 0);
$$;

-- Linking an observation to an event is "derivation": the source must permit DERIVE at link time.
CREATE FUNCTION vie.fi_event_observation_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE src TEXT; refusal TEXT;
BEGIN
  NEW.recorded_at := clock_timestamp();
  PERFORM pg_advisory_xact_lock(vie.fi_event_version_lock_key(NEW.event_id, NEW.event_version));
  SELECT source_id INTO src FROM vie.fi_source_observations WHERE observation_id = NEW.observation_id;
  refusal := vie.fi_source_rights_refusal(src, 'DERIVE', NEW.recorded_at);
  IF refusal IS NULL AND (SELECT o.recorded_at FROM vie.fi_source_observations o WHERE o.observation_id = NEW.observation_id) > NEW.recorded_at THEN
    refusal := 'observation_recorded_after_link';
  END IF;
  IF refusal IS NOT NULL THEN
    RAISE EXCEPTION 'observation cannot be derived into an event: %', refusal USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_event_observations_insert_guard BEFORE INSERT ON vie.fi_event_observations
  FOR EACH ROW EXECUTE FUNCTION vie.fi_event_observation_insert_guard();

-- ---------------------------------------------------------------------------------------------------
-- Canonical crypto-asset identity. This is NOT a second instrument/market registry: SPATIUM's tradable
-- markets remain vie.scan_markets / vie.instruments. An asset is a network/contract-level identity used
-- to disambiguate colliding tickers; migration 043 maps it to existing scan markets through a verified,
-- revocable crosswalk.
CREATE TABLE vie.fi_assets (
  asset_id           TEXT PRIMARY KEY CHECK (asset_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{1,159}$'),
  symbol             TEXT NOT NULL CHECK (symbol ~ '^[A-Z0-9]{1,32}$'),
  name               TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  chain_id           TEXT CHECK (chain_id IS NULL OR length(btrim(chain_id)) BETWEEN 1 AND 80),
  contract_address   TEXT CHECK (contract_address IS NULL OR length(btrim(contract_address)) BETWEEN 1 AND 160),
  identity_status    TEXT NOT NULL CHECK (identity_status IN ('VERIFIED', 'AMBIGUOUS', 'UNVERIFIED')),
  identity_evidence  TEXT NOT NULL CHECK (length(btrim(identity_evidence)) BETWEEN 1 AND 1000),
  reviewer           TEXT NOT NULL CHECK (length(btrim(reviewer)) BETWEEN 1 AND 120),
  recorded_at        TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (contract_address IS NULL OR chain_id IS NOT NULL)
);
CREATE UNIQUE INDEX fi_assets_contract_uq ON vie.fi_assets (lower(chain_id), lower(contract_address))
  WHERE chain_id IS NOT NULL AND contract_address IS NOT NULL;
CREATE INDEX fi_assets_symbol_idx ON vie.fi_assets (symbol);

CREATE TABLE vie.fi_asset_aliases (
  alias_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id     TEXT NOT NULL REFERENCES vie.fi_assets (asset_id),
  alias        TEXT NOT NULL CHECK (length(btrim(alias)) BETWEEN 1 AND 160),
  alias_type   TEXT NOT NULL CHECK (alias_type IN ('TICKER', 'NAME', 'EXCHANGE_SYMBOL', 'CONTRACT', 'LEGACY_SYMBOL')),
  source_id    TEXT REFERENCES vie.fi_content_sources (source_id),
  valid_from   TIMESTAMPTZ,
  valid_to     TIMESTAMPTZ,
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to > valid_from)
);
CREATE INDEX fi_asset_aliases_lookup_idx ON vie.fi_asset_aliases (lower(alias), alias_type);

CREATE TABLE vie.fi_asset_alias_retirements (
  alias_id      UUID PRIMARY KEY REFERENCES vie.fi_asset_aliases (alias_id),
  retired_at    TIMESTAMPTZ NOT NULL,
  reason        TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 8 AND 500),
  evidence_url  TEXT NOT NULL CHECK (evidence_url ~ '^https://'),
  recorded_at   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE vie.fi_event_asset_links (
  link_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  link_fingerprint  TEXT NOT NULL UNIQUE CHECK (link_fingerprint ~ '^[a-f0-9]{64}$'),
  event_id          UUID NOT NULL,
  event_version     INTEGER NOT NULL,
  asset_id          TEXT NOT NULL REFERENCES vie.fi_assets (asset_id),
  relationship      TEXT NOT NULL CHECK (relationship IN ('DIRECT', 'INDIRECT', 'SPECULATIVE')),
  mechanism         TEXT NOT NULL CHECK (length(btrim(mechanism)) BETWEEN 12 AND 1200),
  confidence        TEXT NOT NULL CHECK (confidence IN ('HIGH', 'MEDIUM', 'LOW')),
  recorded_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (event_id, event_version) REFERENCES vie.fi_event_versions (event_id, version)
);
CREATE INDEX fi_event_asset_links_asset_idx ON vie.fi_event_asset_links (asset_id, recorded_at DESC);
CREATE INDEX fi_event_asset_links_event_idx ON vie.fi_event_asset_links (event_id, event_version);

CREATE TABLE vie.fi_event_asset_link_evidence (
  link_id         UUID NOT NULL REFERENCES vie.fi_event_asset_links (link_id),
  observation_id  UUID NOT NULL REFERENCES vie.fi_source_observations (observation_id),
  PRIMARY KEY (link_id, observation_id)
);

CREATE FUNCTION vie.fi_event_asset_link_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE status TEXT;
BEGIN
  NEW.recorded_at := clock_timestamp();
  PERFORM pg_advisory_xact_lock(vie.fi_event_version_lock_key(NEW.event_id, NEW.event_version));
  SELECT identity_status INTO status FROM vie.fi_assets WHERE asset_id = NEW.asset_id;
  IF status IS DISTINCT FROM 'VERIFIED' THEN
    RAISE EXCEPTION 'event-asset links require a VERIFIED asset identity' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_event_asset_links_insert_guard BEFORE INSERT ON vie.fi_event_asset_links
  FOR EACH ROW EXECUTE FUNCTION vie.fi_event_asset_link_insert_guard();

CREATE FUNCTION vie.fi_event_asset_link_evidence_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE k RECORD;
BEGIN
  SELECT event_id, event_version INTO k FROM vie.fi_event_asset_links WHERE link_id = NEW.link_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'event asset link not found' USING ERRCODE = 'foreign_key_violation'; END IF;
  PERFORM pg_advisory_xact_lock(vie.fi_event_version_lock_key(k.event_id, k.event_version));
  IF NOT EXISTS (SELECT 1 FROM vie.fi_event_observations eo
                  WHERE eo.event_id = k.event_id AND eo.event_version = k.event_version AND eo.observation_id = NEW.observation_id) THEN
    RAISE EXCEPTION 'link evidence must be an observation linked to the same event version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_event_asset_link_evidence_insert_guard BEFORE INSERT ON vie.fi_event_asset_link_evidence
  FOR EACH ROW EXECUTE FUNCTION vie.fi_event_asset_link_evidence_insert_guard();

-- ---------------------------------------------------------------------------------------------------
-- Bounded ingestion run ledger (replaces the Synodos jobs queue; SPATIUM runs on Render Free without a
-- dedicated worker, so ingestion is an explicit, bounded, owner-invoked or in-process scheduled run).
CREATE TABLE vie.fi_ingestion_runs (
  run_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id        TEXT NOT NULL REFERENCES vie.fi_content_sources (source_id),
  trigger_kind     TEXT NOT NULL CHECK (trigger_kind IN ('manual', 'scheduled', 'replay', 'test')),
  status           TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'refused')),
  refusal_reason   TEXT CHECK (refusal_reason IS NULL OR length(refusal_reason) <= 200),
  error_class      TEXT CHECK (error_class IS NULL OR length(error_class) <= 80),
  error_message    TEXT CHECK (error_message IS NULL OR length(error_message) <= 1000),
  fetched_count    INTEGER NOT NULL DEFAULT 0 CHECK (fetched_count >= 0),
  inserted_count   INTEGER NOT NULL DEFAULT 0 CHECK (inserted_count >= 0),
  duplicate_count  INTEGER NOT NULL DEFAULT 0 CHECK (duplicate_count >= 0),
  rejected_count   INTEGER NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
  response_sha256  TEXT CHECK (response_sha256 IS NULL OR response_sha256 ~ '^[a-f0-9]{64}$'),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  finished_at      TIMESTAMPTZ,
  CHECK ((status = 'running') = (finished_at IS NULL)),
  CHECK (status <> 'refused' OR refusal_reason IS NOT NULL),
  CHECK (finished_at IS NULL OR finished_at >= started_at)
);
CREATE INDEX fi_ingestion_runs_source_idx ON vie.fi_ingestion_runs (source_id, started_at DESC);
CREATE UNIQUE INDEX fi_ingestion_runs_one_running_idx ON vie.fi_ingestion_runs (source_id) WHERE status = 'running';
ALTER TABLE vie.fi_source_observations
  ADD CONSTRAINT fi_source_observations_run_fk FOREIGN KEY (ingestion_run_id) REFERENCES vie.fi_ingestion_runs (run_id);

CREATE FUNCTION vie.fi_ingestion_run_update_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status <> 'running' THEN
    RAISE EXCEPTION 'finished ingestion runs are immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.run_id <> OLD.run_id OR NEW.source_id <> OLD.source_id OR NEW.trigger_kind <> OLD.trigger_kind OR NEW.started_at <> OLD.started_at THEN
    RAISE EXCEPTION 'ingestion run identity is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_ingestion_runs_update_guard BEFORE UPDATE ON vie.fi_ingestion_runs
  FOR EACH ROW EXECUTE FUNCTION vie.fi_ingestion_run_update_guard();
CREATE TRIGGER fi_ingestion_runs_no_delete BEFORE DELETE ON vie.fi_ingestion_runs
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- Append-only evidence and identity tables.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'fi_source_rights', 'fi_source_observations', 'fi_events', 'fi_event_versions', 'fi_event_observations',
    'fi_assets', 'fi_asset_aliases', 'fi_asset_alias_retirements', 'fi_event_asset_links', 'fi_event_asset_link_evidence'
  ] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON vie.%I FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation()',
      t || '_append_only', t);
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Product read surface. Views run with owner privileges; the product role sees only rights-filtered rows.
-- An event version is displayable only when EVERY observation linked to it is non-synthetic and its
-- source currently permits DISPLAY_TITLE, DISPLAY_DERIVED and HISTORY. Revoking any one hides the event.
-- SECURITY DEFINER for the same reason as vie.fi_source_rights_refusal (read-only; returns a refusal code only).
CREATE FUNCTION vie.fi_event_version_display_refusal(p_event_id UUID, p_version INTEGER, p_at TIMESTAMPTZ DEFAULT now()) RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM vie.fi_event_observations eo WHERE eo.event_id = p_event_id AND eo.event_version = p_version) THEN 'no_source_lineage'
    ELSE (
      SELECT min(reason) FROM (
        SELECT CASE WHEN o.data_class = 'SYNTHETIC' THEN 'synthetic_data'
                    ELSE coalesce(vie.fi_source_rights_refusal(o.source_id, 'DISPLAY_TITLE', p_at),
                                  vie.fi_source_rights_refusal(o.source_id, 'DISPLAY_DERIVED', p_at),
                                  vie.fi_source_rights_refusal(o.source_id, 'HISTORY', p_at)) END AS reason
          FROM vie.fi_event_observations eo JOIN vie.fi_source_observations o ON o.observation_id = eo.observation_id
         WHERE eo.event_id = p_event_id AND eo.event_version = p_version) r)
  END;
$$;

CREATE VIEW vie_app.v_fi_events AS
  SELECT v.event_id, v.version, v.category, v.status, v.severity, v.source_confidence, v.title, v.summary,
         v.event_occurred_at, v.time_precision, v.recorded_at AS version_recorded_at, e.created_at AS first_recorded_at,
         (SELECT min(o.published_at) FROM vie.fi_event_observations eo JOIN vie.fi_source_observations o ON o.observation_id = eo.observation_id
           WHERE eo.event_id = v.event_id AND eo.event_version = v.version) AS first_published_at,
         (SELECT min(o.first_seen_at) FROM vie.fi_event_observations eo JOIN vie.fi_source_observations o ON o.observation_id = eo.observation_id
           WHERE eo.event_id = v.event_id AND eo.event_version = v.version) AS first_seen_at,
         (SELECT jsonb_agg(jsonb_build_object('sourceId', s.source_id, 'displayName', s.display_name, 'sourceClass', s.source_class,
                    'lineage', eo.lineage_type, 'publishedAt', o.published_at, 'firstSeenAt', o.first_seen_at,
                    'url', o.canonical_url, 'attribution', r.attribution_text) ORDER BY o.first_seen_at, o.observation_id)
            FROM vie.fi_event_observations eo
            JOIN vie.fi_source_observations o ON o.observation_id = eo.observation_id
            JOIN vie.fi_content_sources s ON s.source_id = o.source_id
            JOIN vie.fi_source_rights r ON r.source_id = o.source_id AND r.version = (SELECT max(x.version) FROM vie.fi_source_rights x WHERE x.source_id = o.source_id)
           WHERE eo.event_id = v.event_id AND eo.event_version = v.version) AS sources
    FROM vie.fi_event_versions v
    JOIN vie.fi_events e ON e.event_id = v.event_id
   WHERE v.version = (SELECT max(x.version) FROM vie.fi_event_versions x WHERE x.event_id = v.event_id)
     AND vie.fi_event_version_display_refusal(v.event_id, v.version, now()) IS NULL;
COMMENT ON VIEW vie_app.v_fi_events IS
  'Latest version of each fundamental event whose every source currently permits display; causality is never implied.';

CREATE VIEW vie_app.v_fi_event_assets AS
  SELECT l.event_id, l.event_version, l.asset_id, a.symbol, a.name, l.relationship, l.confidence, l.mechanism, l.recorded_at
    FROM vie.fi_event_asset_links l
    JOIN vie.fi_assets a ON a.asset_id = l.asset_id
    JOIN vie_app.v_fi_events ev ON ev.event_id = l.event_id AND ev.version = l.event_version
   WHERE a.identity_status = 'VERIFIED';

-- Honest coverage: every registered source and whether it can currently contribute anything at all.
CREATE VIEW vie_app.v_fi_source_coverage AS
  SELECT s.source_id, s.display_name, s.source_class, s.enabled,
         vie.fi_source_rights_refusal(s.source_id, 'INGEST', now()) AS ingest_refusal,
         vie.fi_source_rights_refusal(s.source_id, 'DISPLAY_TITLE', now()) AS display_refusal,
         (SELECT max(run.finished_at) FROM vie.fi_ingestion_runs run WHERE run.source_id = s.source_id AND run.status = 'succeeded') AS last_success_at,
         (SELECT max(run.finished_at) FROM vie.fi_ingestion_runs run WHERE run.source_id = s.source_id AND run.status IN ('failed','refused')) AS last_failure_at,
         (SELECT count(*) FROM vie.fi_source_observations o WHERE o.source_id = s.source_id AND o.first_seen_at > now() - interval '7 days')::INTEGER AS observations_7d
    FROM vie.fi_content_sources s
   WHERE s.source_class <> 'SYNTHETIC_FIXTURE';

-- ---------------------------------------------------------------------------------------------------
-- Disabled official sources with no rights. BLS and the Federal Reserve publish US macro schedules that
-- move crypto volatility; they are seeded as candidates only. USGS hazard feeds from the source PR are
-- intentionally not seeded (no crypto relevance; see the ledger).
INSERT INTO vie.fi_content_sources (source_id, display_name, source_class, homepage_url, enabled) VALUES
  ('bls-release-calendar', 'U.S. Bureau of Labor Statistics — Release Calendar', 'MACRO_OFFICIAL', 'https://www.bls.gov/schedule/news_release/bls.ics', false),
  ('fed-board-monetary-policy', 'Federal Reserve Board — Monetary Policy Press Releases', 'MACRO_OFFICIAL', 'https://www.federalreserve.gov/feeds/press_monetary.xml', false)
ON CONFLICT (source_id) DO NOTHING;

-- ---------------------------------------------------------------------------------------------------
-- Grants. The engine role may append evidence and run ledgers but can never grant rights, enable a
-- source or register asset identity (owner/admin only). The product role reads rights-filtered views only.
REVOKE ALL ON vie.fi_content_sources, vie.fi_source_rights, vie.fi_source_observations, vie.fi_events, vie.fi_event_versions,
  vie.fi_event_observations, vie.fi_assets, vie.fi_asset_aliases, vie.fi_asset_alias_retirements, vie.fi_event_asset_links,
  vie.fi_event_asset_link_evidence, vie.fi_ingestion_runs FROM PUBLIC;
REVOKE ALL ON FUNCTION vie.fi_source_rights_refusal(TEXT, TEXT, TIMESTAMPTZ), vie.fi_event_version_display_refusal(UUID, INTEGER, TIMESTAMPTZ) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT SELECT ON vie.fi_content_sources, vie.fi_source_rights, vie.fi_source_observations, vie.fi_events, vie.fi_event_versions,
      vie.fi_event_observations, vie.fi_assets, vie.fi_asset_aliases, vie.fi_asset_alias_retirements, vie.fi_event_asset_links,
      vie.fi_event_asset_link_evidence, vie.fi_ingestion_runs TO vie_engine;
    GRANT INSERT ON vie.fi_source_observations, vie.fi_events, vie.fi_event_versions, vie.fi_event_observations,
      vie.fi_event_asset_links, vie.fi_event_asset_link_evidence, vie.fi_ingestion_runs TO vie_engine;
    GRANT UPDATE (status, refusal_reason, error_class, error_message, fetched_count, inserted_count, duplicate_count, rejected_count, response_sha256, finished_at)
      ON vie.fi_ingestion_runs TO vie_engine;
    GRANT EXECUTE ON FUNCTION vie.fi_source_rights_refusal(TEXT, TEXT, TIMESTAMPTZ), vie.fi_event_version_display_refusal(UUID, INTEGER, TIMESTAMPTZ) TO vie_engine;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    GRANT SELECT ON vie_app.v_fi_events, vie_app.v_fi_event_assets, vie_app.v_fi_source_coverage TO vie_product_app;
    GRANT EXECUTE ON FUNCTION vie.fi_source_rights_refusal(TEXT, TEXT, TIMESTAMPTZ), vie.fi_event_version_display_refusal(UUID, INTEGER, TIMESTAMPTZ) TO vie_product_app;
  END IF;
END
$$;

-- Foreign-key support indexes (lineage joins in the views and guards; append-only tables, so these are small).
CREATE INDEX fi_source_observations_run_idx ON vie.fi_source_observations (ingestion_run_id);
CREATE INDEX fi_source_observations_rights_idx ON vie.fi_source_observations (source_id, rights_version);
CREATE INDEX fi_asset_aliases_asset_idx ON vie.fi_asset_aliases (asset_id);
CREATE INDEX fi_asset_aliases_source_idx ON vie.fi_asset_aliases (source_id);
CREATE INDEX fi_event_asset_link_evidence_observation_idx ON vie.fi_event_asset_link_evidence (observation_id);

INSERT INTO vie.schema_migrations(version) VALUES ('042_fundamental_intelligence_foundation');
