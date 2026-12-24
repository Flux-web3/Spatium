-- Migration 043: CFIE market crosswalk, surge investigations and event-study evidence.
-- Provenance: adapted from Synodos PR #10 migrations 0022 (crosswalk + event studies), 0023 (study
-- fingerprint), 0024 (crosswalk retirements, evidence locks) and 0025 (VIE surge attribution). The
-- Synodos `instruments` registry is replaced by SPATIUM's existing vie.scan_markets (no duplicate
-- market registry), and the external "VIE surge" bridge is replaced by a native link to
-- vie.volume_surge_events.
--
-- A surge investigation is retrospective context, never a causal claim or a trade signal:
-- causality is fixed to NOT_ESTABLISHED and directional impact to NOT_INFERRED by CHECK constraints.

-- The foreign keys below lock vie.scan_markets and then vie.volume_surge_events against writes. A scan writes them in the
-- opposite order when it finds a surge, so the two could deadlock. Take the lock every scan starts with (vie.scan_tick)
-- before any table: a scan in progress finishes first, and scans that start meanwhile return "already_running" and
-- leave the work to the next one. Nothing else waits behind this lock, so it may be waited for longer than a table lock.
SELECT set_config('vie.caller_lock_timeout', current_setting('lock_timeout'), true),
       set_config('vie.caller_statement_timeout', current_setting('statement_timeout'), true);
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '35s';
SELECT pg_advisory_xact_lock(hashtext('vie.scan_tick'));
SELECT set_config('lock_timeout', current_setting('vie.caller_lock_timeout'), true),
       set_config('statement_timeout', current_setting('vie.caller_statement_timeout'), true);

-- ---------------------------------------------------------------------------------------------------
-- Verified, revocable asset ↔ scan-market crosswalk.
CREATE TABLE vie.fi_asset_market_crosswalk (
  crosswalk_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id             TEXT NOT NULL REFERENCES vie.fi_assets (asset_id),
  market_id            INTEGER NOT NULL REFERENCES vie.scan_markets (market_id),
  relationship         TEXT NOT NULL CHECK (relationship IN ('SAME_ASSET_SPOT', 'SAME_ASSET_PERPETUAL')),
  verification_status  TEXT NOT NULL CHECK (verification_status IN ('VERIFIED', 'REJECTED')),
  evidence_url         TEXT NOT NULL CHECK (evidence_url ~ '^https://'),
  evidence_sha256      TEXT NOT NULL CHECK (evidence_sha256 ~ '^[a-f0-9]{64}$'),
  reviewer             TEXT NOT NULL CHECK (length(btrim(reviewer)) BETWEEN 1 AND 120),
  valid_from           TIMESTAMPTZ NOT NULL,
  valid_to             TIMESTAMPTZ,
  recorded_at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  UNIQUE (asset_id, market_id, valid_from)
);
CREATE INDEX fi_asset_market_crosswalk_market_idx ON vie.fi_asset_market_crosswalk (market_id, verification_status, valid_from);

CREATE TABLE vie.fi_asset_market_crosswalk_retirements (
  crosswalk_id     UUID PRIMARY KEY REFERENCES vie.fi_asset_market_crosswalk (crosswalk_id),
  retired_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  reason           TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 12 AND 1200),
  evidence_url     TEXT NOT NULL CHECK (evidence_url ~ '^https://'),
  evidence_sha256  TEXT NOT NULL CHECK (evidence_sha256 ~ '^[a-f0-9]{64}$'),
  reviewer         TEXT NOT NULL CHECK (length(btrim(reviewer)) BETWEEN 1 AND 120),
  recorded_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION vie.fi_crosswalk_lock_key(p_market_id INTEGER) RETURNS BIGINT
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT hashtextextended('vie-fi-crosswalk:' || p_market_id::text, 0);
$$;

-- A crosswalk needs a VERIFIED asset, a relationship that matches the market's product type, and a
-- market base asset equal to the asset symbol or one of its active ticker/exchange-symbol aliases.
CREATE FUNCTION vie.fi_asset_market_crosswalk_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE a vie.fi_assets%ROWTYPE; m vie.scan_markets%ROWTYPE;
BEGIN
  NEW.recorded_at := clock_timestamp();
  PERFORM pg_advisory_xact_lock(vie.fi_crosswalk_lock_key(NEW.market_id));
  SELECT * INTO a FROM vie.fi_assets WHERE asset_id = NEW.asset_id;
  IF a.identity_status IS DISTINCT FROM 'VERIFIED' THEN
    RAISE EXCEPTION 'crosswalk requires a VERIFIED canonical asset' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO m FROM vie.scan_markets WHERE market_id = NEW.market_id;
  IF (NEW.relationship = 'SAME_ASSET_SPOT' AND m.product_type <> 'spot')
     OR (NEW.relationship = 'SAME_ASSET_PERPETUAL' AND m.product_type <> 'linear_perpetual') THEN
    RAISE EXCEPTION 'crosswalk relationship does not match the market product type' USING ERRCODE = 'check_violation';
  END IF;
  IF m.base_asset <> a.symbol AND NOT EXISTS (
       SELECT 1 FROM vie.fi_asset_aliases al
        WHERE al.asset_id = a.asset_id AND al.alias_type IN ('TICKER', 'EXCHANGE_SYMBOL', 'LEGACY_SYMBOL')
          AND upper(al.alias) = m.base_asset
          AND NOT EXISTS (SELECT 1 FROM vie.fi_asset_alias_retirements r WHERE r.alias_id = al.alias_id AND r.retired_at <= NEW.valid_from)) THEN
    RAISE EXCEPTION 'market base asset % does not match the asset symbol or an active alias', m.base_asset USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_asset_market_crosswalk_guard BEFORE INSERT ON vie.fi_asset_market_crosswalk
  FOR EACH ROW EXECUTE FUNCTION vie.fi_asset_market_crosswalk_guard();

CREATE FUNCTION vie.fi_crosswalk_retirement_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE mk INTEGER;
BEGIN
  NEW.recorded_at := clock_timestamp();
  SELECT market_id INTO mk FROM vie.fi_asset_market_crosswalk WHERE crosswalk_id = NEW.crosswalk_id;
  PERFORM pg_advisory_xact_lock(vie.fi_crosswalk_lock_key(mk));
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_crosswalk_retirement_guard BEFORE INSERT ON vie.fi_asset_market_crosswalk_retirements
  FOR EACH ROW EXECUTE FUNCTION vie.fi_crosswalk_retirement_guard();

-- The verified crosswalks for a market at an instant (retirements recorded by p_known_at count).
-- Callers must treat anything other than exactly one distinct asset as "identity not established".
CREATE FUNCTION vie.fi_market_crosswalks_at(p_market_id INTEGER, p_at TIMESTAMPTZ, p_known_at TIMESTAMPTZ DEFAULT now())
RETURNS TABLE (crosswalk_id UUID, asset_id TEXT, relationship TEXT)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.crosswalk_id, c.asset_id, c.relationship
    FROM vie.fi_asset_market_crosswalk c
    JOIN vie.fi_assets a ON a.asset_id = c.asset_id AND a.identity_status = 'VERIFIED'
   WHERE c.market_id = p_market_id AND c.verification_status = 'VERIFIED'
     AND c.valid_from <= p_at AND (c.valid_to IS NULL OR c.valid_to > p_at)
     AND c.recorded_at <= p_known_at
     AND NOT EXISTS (SELECT 1 FROM vie.fi_asset_market_crosswalk_retirements r
                      WHERE r.crosswalk_id = c.crosswalk_id AND r.recorded_at <= p_known_at);
$$;

-- ---------------------------------------------------------------------------------------------------
-- Surge investigations: retrospective, rights-checked event context for an existing scanner surge.
CREATE TABLE vie.fi_surge_investigations (
  investigation_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  surge_event_id            UUID NOT NULL REFERENCES vie.volume_surge_events (event_id),
  market_id                 INTEGER NOT NULL REFERENCES vie.scan_markets (market_id),
  crosswalk_id              UUID NOT NULL REFERENCES vie.fi_asset_market_crosswalk (crosswalk_id),
  asset_id                  TEXT NOT NULL REFERENCES vie.fi_assets (asset_id),
  methodology_version       TEXT NOT NULL CHECK (methodology_version ~ '^[a-z0-9][a-z0-9.-]{2,63}$'),
  move_started_at           TIMESTAMPTZ NOT NULL,
  observed_at               TIMESTAMPTZ NOT NULL,
  attribution_as_of         TIMESTAMPTZ NOT NULL,
  status                    TEXT NOT NULL CHECK (status IN ('POTENTIAL_CATALYST_CANDIDATE', 'RELATED_CONTEXT_ONLY', 'NO_MATCHING_EVENT_CONTEXT')),
  causality                 TEXT NOT NULL DEFAULT 'NOT_ESTABLISHED' CHECK (causality = 'NOT_ESTABLISHED'),
  directional_impact        TEXT NOT NULL DEFAULT 'NOT_INFERRED' CHECK (directional_impact = 'NOT_INFERRED'),
  event_count               INTEGER NOT NULL CHECK (event_count >= 0),
  potential_catalyst_count  INTEGER NOT NULL CHECK (potential_catalyst_count BETWEEN 0 AND event_count),
  source_policy_versions    JSONB NOT NULL CHECK (jsonb_typeof(source_policy_versions) = 'array'),
  input_metrics             JSONB NOT NULL CHECK (jsonb_typeof(input_metrics) = 'object'),
  attribution_hash          TEXT NOT NULL CHECK (attribution_hash ~ '^[a-f0-9]{64}$'),
  created_at                TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (surge_event_id, methodology_version, attribution_hash),
  CHECK (observed_at > move_started_at),
  CHECK (attribution_as_of >= observed_at),
  CHECK ((status = 'NO_MATCHING_EVENT_CONTEXT') = (event_count = 0)),
  CHECK ((status = 'POTENTIAL_CATALYST_CANDIDATE') = (potential_catalyst_count > 0))
);
CREATE INDEX fi_surge_investigations_surge_idx ON vie.fi_surge_investigations (surge_event_id, created_at DESC);
CREATE INDEX fi_surge_investigations_asset_idx ON vie.fi_surge_investigations (asset_id, move_started_at DESC);

CREATE FUNCTION vie.fi_surge_investigation_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE s vie.volume_surge_events%ROWTYPE; n INTEGER; ok BOOLEAN;
BEGIN
  NEW.created_at := clock_timestamp();
  IF NEW.attribution_as_of > NEW.created_at THEN
    RAISE EXCEPTION 'attribution_as_of cannot be in the future' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO s FROM vie.volume_surge_events WHERE event_id = NEW.surge_event_id;
  IF s.market_id <> NEW.market_id OR s.window_start <> NEW.move_started_at OR s.window_end <> NEW.observed_at THEN
    RAISE EXCEPTION 'investigation does not match its surge event' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(vie.fi_crosswalk_lock_key(NEW.market_id));
  SELECT count(DISTINCT x.asset_id), bool_or(x.crosswalk_id = NEW.crosswalk_id AND x.asset_id = NEW.asset_id)
    INTO n, ok FROM vie.fi_market_crosswalks_at(NEW.market_id, NEW.move_started_at, NEW.attribution_as_of) x;
  IF n <> 1 OR NOT coalesce(ok, false) THEN
    RAISE EXCEPTION 'investigations require exactly one verified crosswalk valid at the move start (found % assets)', n
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_surge_investigations_guard BEFORE INSERT ON vie.fi_surge_investigations
  FOR EACH ROW EXECUTE FUNCTION vie.fi_surge_investigation_guard();

CREATE TABLE vie.fi_surge_investigation_events (
  investigation_id     UUID NOT NULL REFERENCES vie.fi_surge_investigations (investigation_id),
  event_id             UUID NOT NULL,
  event_version        INTEGER NOT NULL,
  tier                 TEXT NOT NULL CHECK (tier IN ('POTENTIAL_CATALYST', 'PRE_MOVE_RELATED_CONTEXT', 'PUBLISHED_PRE_MOVE_NOT_READY',
                                                   'PUBLISHED_AFTER_MOVE_CONTEXT', 'TIMING_UNKNOWN', 'RETRACTED_OR_SUPERSEDED')),
  timing               TEXT NOT NULL CHECK (timing IN ('SCANNER_KNOWN_BEFORE_MOVE', 'PUBLISHED_PRE_MOVE_NOT_READY', 'PUBLISHED_AFTER_MOVE', 'UNKNOWN')),
  relationship         TEXT NOT NULL CHECK (relationship IN ('DIRECT', 'INDIRECT', 'SPECULATIVE')),
  link_confidence      TEXT NOT NULL CHECK (link_confidence IN ('HIGH', 'MEDIUM', 'LOW')),
  reason_codes         TEXT[] NOT NULL DEFAULT '{}',
  first_published_at   TIMESTAMPTZ,
  first_seen_at        TIMESTAMPTZ,
  version_recorded_at  TIMESTAMPTZ NOT NULL,
  link_recorded_at     TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (investigation_id, event_id, event_version),
  FOREIGN KEY (event_id, event_version) REFERENCES vie.fi_event_versions (event_id, version),
  CHECK (tier <> 'POTENTIAL_CATALYST' OR timing = 'SCANNER_KNOWN_BEFORE_MOVE')
);

-- No look-ahead: every cited event version and asset link must have been recorded by the as-of time.
CREATE FUNCTION vie.fi_surge_investigation_event_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE inv vie.fi_surge_investigations%ROWTYPE; vrec TIMESTAMPTZ; lrec TIMESTAMPTZ;
BEGIN
  SELECT * INTO inv FROM vie.fi_surge_investigations WHERE investigation_id = NEW.investigation_id;
  SELECT recorded_at INTO vrec FROM vie.fi_event_versions WHERE event_id = NEW.event_id AND version = NEW.event_version;
  SELECT min(recorded_at) INTO lrec FROM vie.fi_event_asset_links
   WHERE event_id = NEW.event_id AND event_version = NEW.event_version AND asset_id = inv.asset_id;
  IF lrec IS NULL THEN
    RAISE EXCEPTION 'cited event version is not linked to the investigated asset' USING ERRCODE = 'check_violation';
  END IF;
  IF vrec <> NEW.version_recorded_at OR lrec <> NEW.link_recorded_at THEN
    RAISE EXCEPTION 'cited recording times do not match the evidence' USING ERRCODE = 'check_violation';
  END IF;
  IF vrec > inv.attribution_as_of OR lrec > inv.attribution_as_of THEN
    RAISE EXCEPTION 'cited evidence was recorded after attribution_as_of (look-ahead)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.timing = 'SCANNER_KNOWN_BEFORE_MOVE' AND (vrec > inv.move_started_at OR lrec > inv.move_started_at
     OR NEW.first_seen_at IS NULL OR NEW.first_seen_at > inv.move_started_at) THEN
    RAISE EXCEPTION 'known-before-move timing contradicts recorded evidence times' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_surge_investigation_events_guard BEFORE INSERT ON vie.fi_surge_investigation_events
  FOR EACH ROW EXECUTE FUNCTION vie.fi_surge_investigation_event_guard();

-- ---------------------------------------------------------------------------------------------------
-- Event studies (research evidence; never shown as signals). Stored timeframes only: 5m, 15m, 1h.
-- 10m/30m/45m are memory-only derived intervals and 4h/1d are outside the trade-timeframe policy.
CREATE TABLE vie.fi_event_study_runs (
  study_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  study_fingerprint    TEXT NOT NULL UNIQUE CHECK (study_fingerprint ~ '^[a-f0-9]{64}$'),
  methodology_version  TEXT NOT NULL CHECK (methodology_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$'),
  asset_id             TEXT NOT NULL REFERENCES vie.fi_assets (asset_id),
  event_id             UUID NOT NULL,
  event_version        INTEGER NOT NULL,
  market_id            INTEGER NOT NULL REFERENCES vie.scan_markets (market_id),
  crosswalk_id         UUID NOT NULL REFERENCES vie.fi_asset_market_crosswalk (crosswalk_id),
  market_entitlement_id UUID REFERENCES vie.provider_entitlements (entitlement_id),
  source_policy_versions JSONB NOT NULL CHECK (jsonb_typeof(source_policy_versions) = 'array'),
  data_class           TEXT NOT NULL CHECK (data_class IN ('SYNTHETIC', 'VENUE_API')),
  timeframe            TEXT NOT NULL CHECK (timeframe IN ('5m', '15m', '1h')),
  event_anchor_at      TIMESTAMPTZ NOT NULL,
  anchor_basis         TEXT NOT NULL CHECK (anchor_basis IN ('EVENT_OCCURRED', 'FIRST_PUBLISHED', 'FIRST_SEEN')),
  window_spec          JSONB NOT NULL CHECK (jsonb_typeof(window_spec) = 'object'),
  quality              JSONB NOT NULL CHECK (jsonb_typeof(quality) = 'object'),
  computed_at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (event_id, event_version) REFERENCES vie.fi_event_versions (event_id, version),
  CHECK (data_class = 'SYNTHETIC' OR market_entitlement_id IS NOT NULL)
);
CREATE INDEX fi_event_study_runs_asset_idx ON vie.fi_event_study_runs (asset_id, computed_at DESC);

-- Venue data must have a current market-data entitlement for research use (same gate as the scanner).
CREATE FUNCTION vie.fi_event_study_run_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE m vie.scan_markets%ROWTYPE; c vie.fi_asset_market_crosswalk%ROWTYPE; refusal TEXT;
BEGIN
  NEW.computed_at := clock_timestamp();
  SELECT * INTO c FROM vie.fi_asset_market_crosswalk WHERE crosswalk_id = NEW.crosswalk_id;
  IF c.asset_id <> NEW.asset_id OR c.market_id <> NEW.market_id OR c.verification_status <> 'VERIFIED' THEN
    RAISE EXCEPTION 'study crosswalk does not match asset and market' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.data_class = 'VENUE_API' THEN
    SELECT * INTO m FROM vie.scan_markets WHERE market_id = NEW.market_id;
    refusal := vie.entitlement_refusal(NEW.market_entitlement_id, m.venue, m.product_type, 'klines', 'public_rest', 'private_forward_research', NEW.computed_at);
    IF refusal IS NOT NULL THEN
      RAISE EXCEPTION 'market data rights refuse this study: %', refusal USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fi_event_study_runs_guard BEFORE INSERT ON vie.fi_event_study_runs
  FOR EACH ROW EXECUTE FUNCTION vie.fi_event_study_run_guard();

CREATE TABLE vie.fi_event_study_results (
  study_id                  UUID NOT NULL REFERENCES vie.fi_event_study_runs (study_id),
  horizon_bars              INTEGER NOT NULL CHECK (horizon_bars BETWEEN 1 AND 500),
  pre_return                NUMERIC(24,12),
  post_return               NUMERIC(24,12),
  abnormal_return           NUMERIC(24,12),
  control_count             INTEGER NOT NULL DEFAULT 0 CHECK (control_count >= 0),
  empirical_tail_p          NUMERIC(16,12) CHECK (empirical_tail_p IS NULL OR empirical_tail_p BETWEEN 0 AND 1),
  pre_quote_turnover        NUMERIC(30,10),
  post_quote_turnover       NUMERIC(30,10),
  turnover_ratio            NUMERIC(24,12),
  pre_realized_vol          NUMERIC(24,12),
  post_realized_vol         NUMERIC(24,12),
  realized_vol_ratio        NUMERIC(24,12),
  max_favourable_excursion  NUMERIC(24,12),
  max_adverse_excursion     NUMERIC(24,12),
  pre_bar_count             INTEGER NOT NULL CHECK (pre_bar_count >= 0),
  post_bar_count            INTEGER NOT NULL CHECK (post_bar_count >= 0),
  quality_status            TEXT NOT NULL CHECK (quality_status IN ('VALID', 'INSUFFICIENT', 'GAP', 'RIGHTS_BLOCKED', 'IDENTITY_UNVERIFIED', 'INSUFFICIENT_CONTROLS')),
  reason_codes              TEXT[] NOT NULL DEFAULT '{}',
  recorded_at               TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (study_id, horizon_bars),
  CHECK (quality_status = 'VALID' OR (post_return IS NULL AND abnormal_return IS NULL))
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['fi_asset_market_crosswalk', 'fi_asset_market_crosswalk_retirements', 'fi_surge_investigations',
    'fi_surge_investigation_events', 'fi_event_study_runs', 'fi_event_study_results'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON vie.%I FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation()',
      t || '_append_only', t);
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Product surface: latest investigation per surge. Market audience follows the scanner's existing gate
-- (vie.market_alert_audience); event items are re-filtered through the CFIE display gate at read time,
-- so a later revocation hides them, and hidden items are counted, never silently dropped.
CREATE VIEW vie_app.v_fi_surge_explanations AS
  SELECT i.surge_event_id, i.investigation_id, s.venue, s.product_type, s.symbol, s.rule_id, s.window_minutes,
         s.window_start, s.window_end, s.multiple, s.severity,
         vie.market_alert_audience(s.venue, s.product_type, now()) AS market_audience,
         i.asset_id, a.symbol AS asset_symbol, a.name AS asset_name, i.methodology_version, i.status,
         i.causality, i.directional_impact, i.attribution_as_of, i.created_at, i.event_count, i.potential_catalyst_count,
         coalesce((SELECT jsonb_agg(jsonb_build_object(
                     'eventId', ie.event_id, 'version', ie.event_version, 'tier', ie.tier, 'timing', ie.timing,
                     'relationship', ie.relationship, 'linkConfidence', ie.link_confidence, 'reasonCodes', to_jsonb(ie.reason_codes),
                     'firstPublishedAt', ie.first_published_at, 'firstSeenAt', ie.first_seen_at,
                     'title', v.title, 'category', v.category, 'status', v.status, 'sourceConfidence', v.source_confidence)
                     ORDER BY ie.tier, ie.first_seen_at NULLS LAST, ie.event_id)
                     FROM vie.fi_surge_investigation_events ie
                     JOIN vie.fi_event_versions v ON v.event_id = ie.event_id AND v.version = ie.event_version
                    WHERE ie.investigation_id = i.investigation_id
                      AND vie.fi_event_version_display_refusal(ie.event_id, ie.event_version, now()) IS NULL), '[]'::jsonb) AS events,
         (SELECT count(*) FROM vie.fi_surge_investigation_events ie
           WHERE ie.investigation_id = i.investigation_id
             AND vie.fi_event_version_display_refusal(ie.event_id, ie.event_version, now()) IS NOT NULL)::INTEGER AS hidden_event_count
    FROM vie.fi_surge_investigations i
    JOIN vie.volume_surge_events s ON s.event_id = i.surge_event_id
    JOIN vie.fi_assets a ON a.asset_id = i.asset_id
   WHERE i.created_at = (SELECT max(x.created_at) FROM vie.fi_surge_investigations x WHERE x.surge_event_id = i.surge_event_id);
COMMENT ON VIEW vie_app.v_fi_surge_explanations IS
  'Retrospective fundamental context for scanner surges. causality=NOT_ESTABLISHED and directional_impact=NOT_INFERRED always.';

REVOKE ALL ON vie.fi_asset_market_crosswalk, vie.fi_asset_market_crosswalk_retirements, vie.fi_surge_investigations,
  vie.fi_surge_investigation_events, vie.fi_event_study_runs, vie.fi_event_study_results FROM PUBLIC;
REVOKE ALL ON FUNCTION vie.fi_market_crosswalks_at(INTEGER, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    GRANT SELECT ON vie.fi_asset_market_crosswalk, vie.fi_asset_market_crosswalk_retirements, vie.fi_surge_investigations,
      vie.fi_surge_investigation_events, vie.fi_event_study_runs, vie.fi_event_study_results TO vie_engine;
    GRANT INSERT ON vie.fi_surge_investigations, vie.fi_surge_investigation_events, vie.fi_event_study_runs, vie.fi_event_study_results TO vie_engine;
    GRANT EXECUTE ON FUNCTION vie.fi_market_crosswalks_at(INTEGER, TIMESTAMPTZ, TIMESTAMPTZ) TO vie_engine;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    GRANT SELECT ON vie_app.v_fi_surge_explanations TO vie_product_app;
  END IF;
END
$$;

-- Foreign-key support indexes.
CREATE INDEX fi_surge_investigations_crosswalk_idx ON vie.fi_surge_investigations (crosswalk_id);
CREATE INDEX fi_surge_investigations_market_idx ON vie.fi_surge_investigations (market_id);
CREATE INDEX fi_surge_investigation_events_event_idx ON vie.fi_surge_investigation_events (event_id, event_version);
CREATE INDEX fi_event_study_runs_crosswalk_idx ON vie.fi_event_study_runs (crosswalk_id);
CREATE INDEX fi_event_study_runs_event_idx ON vie.fi_event_study_runs (event_version, event_id);
CREATE INDEX fi_event_study_runs_entitlement_idx ON vie.fi_event_study_runs (market_entitlement_id);
CREATE INDEX fi_event_study_runs_market_idx ON vie.fi_event_study_runs (market_id);

INSERT INTO vie.schema_migrations(version) VALUES ('043_fundamental_surge_context');
