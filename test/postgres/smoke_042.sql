-- Smoke for migration 042 (CFIE foundation). Runs in one transaction and rolls back, so it is repeatable.
-- All rows below are SYNTHETIC test fixtures; nothing here is a real provider grant or observation.
BEGIN;

DO $$
DECLARE
  n INTEGER;
  refusal TEXT;
  obs UUID;
  obs2 UUID;
  ev UUID := gen_random_uuid();
  link UUID := gen_random_uuid();
  failed BOOLEAN;
BEGIN
  -- Seeded official sources exist, are disabled and have no rights.
  SELECT count(*) INTO n FROM vie.fi_content_sources WHERE enabled;
  IF n <> 0 THEN RAISE EXCEPTION 'seeded sources must be disabled'; END IF;
  SELECT count(*) INTO n FROM vie.fi_source_rights;
  IF n <> 0 THEN RAISE EXCEPTION 'no rights may be seeded'; END IF;
  IF vie.fi_source_rights_refusal('bls-release-calendar', 'INGEST') <> 'no_rights_recorded' THEN
    RAISE EXCEPTION 'unrecorded rights must refuse ingest';
  END IF;

  -- A source cannot be registered enabled.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_content_sources (source_id, display_name, source_class, enabled) VALUES ('smoke-enabled', 'x', 'LICENSED_NEWS', true);
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'source registered enabled'; END IF;

  -- Enabling without rights is refused.
  failed := false;
  BEGIN
    UPDATE vie.fi_content_sources SET enabled = true, enabled_changed_by = 'smoke' WHERE source_id = 'bls-release-calendar';
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'enable without rights was accepted'; END IF;

  -- Identity is immutable and sources cannot be deleted.
  failed := false;
  BEGIN UPDATE vie.fi_content_sources SET source_class = 'LICENSED_NEWS' WHERE source_id = 'bls-release-calendar';
  EXCEPTION WHEN restrict_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'source identity changed'; END IF;
  failed := false;
  BEGIN DELETE FROM vie.fi_content_sources WHERE source_id = 'bls-release-calendar';
  EXCEPTION WHEN SQLSTATE '55000' THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'source deleted'; END IF;

  -- Inconsistent rights flags are rejected by CHECK constraints (display title without derive).
  INSERT INTO vie.fi_content_sources (source_id, display_name, source_class) VALUES ('smoke-fixture', 'Smoke fixture (synthetic)', 'SYNTHETIC_FIXTURE');
  failed := false;
  BEGIN
    INSERT INTO vie.fi_source_rights (source_id, version, status, effective_at, expires_at, can_ingest, can_store_metadata,
      can_store_headline, can_display_title, terms_reference, terms_evidence_sha256, reviewer)
    VALUES ('smoke-fixture', 1, 'APPROVED', now() - interval '1 day', now() + interval '1 day', true, true, true, true,
      'synthetic test grant', repeat('a', 64), 'smoke');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'display without derive accepted'; END IF;

  -- Non-contiguous versions are rejected.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_source_rights (source_id, version, status, effective_at, expires_at, terms_reference, terms_evidence_sha256, reviewer)
    VALUES ('smoke-fixture', 2, 'APPROVED', now() - interval '1 day', now() + interval '1 day', 'x', repeat('a', 64), 'smoke');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'version gap accepted'; END IF;

  -- Ingest-only grant (no derive, no display).
  INSERT INTO vie.fi_source_rights (source_id, version, status, effective_at, expires_at, can_ingest, can_store_metadata,
    can_store_headline, can_retain_history, terms_reference, terms_evidence_sha256, reviewer)
  VALUES ('smoke-fixture', 1, 'APPROVED', now() - interval '1 day', now() + interval '30 days', true, true, true, true,
    'synthetic test grant', repeat('b', 64), 'smoke');

  -- Still disabled, so ingest is refused even with a grant.
  IF vie.fi_source_rights_refusal('smoke-fixture', 'INGEST') <> 'source_disabled' THEN RAISE EXCEPTION 'disabled source must refuse ingest'; END IF;
  UPDATE vie.fi_content_sources SET enabled = true, enabled_changed_by = 'smoke' WHERE source_id = 'smoke-fixture';
  IF vie.fi_source_rights_refusal('smoke-fixture', 'INGEST') IS NOT NULL THEN RAISE EXCEPTION 'ingest should be permitted'; END IF;
  IF vie.fi_source_rights_refusal('smoke-fixture', 'DERIVE') <> 'purpose_not_permitted:derive' THEN RAISE EXCEPTION 'derive should be refused'; END IF;
  IF vie.fi_source_rights_refusal('smoke-fixture', 'ALERT') <> 'purpose_not_permitted:alert' THEN RAISE EXCEPTION 'alert should be refused'; END IF;

  -- Excerpt storage without permission is refused at the database.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_source_observations (source_id, rights_version, source_event_id, excerpt, content_sha256, observed_category, first_seen_at, data_class)
    VALUES ('smoke-fixture', 1, 'evt-x', 'an excerpt', repeat('c', 64), 'OTHER', now(), 'SYNTHETIC');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'excerpt stored without permission'; END IF;

  -- Data class must match the source class (a synthetic fixture cannot claim licensed data).
  failed := false;
  BEGIN
    INSERT INTO vie.fi_source_observations (source_id, rights_version, source_event_id, content_sha256, observed_category, first_seen_at, data_class)
    VALUES ('smoke-fixture', 1, 'evt-y', repeat('d', 64), 'OTHER', now(), 'LICENSED_EXTERNAL');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'synthetic source accepted licensed data class'; END IF;

  -- Timestamp order: published after first seen is rejected.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_source_observations (source_id, rights_version, source_event_id, content_sha256, observed_category, published_at, first_seen_at, data_class)
    VALUES ('smoke-fixture', 1, 'evt-z', repeat('e', 64), 'OTHER', now(), now() - interval '1 minute', 'SYNTHETIC');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'published after first seen accepted'; END IF;

  -- Backdated ingestion is refused (no look-ahead via caller-supplied clocks).
  failed := false;
  BEGIN
    INSERT INTO vie.fi_source_observations (source_id, rights_version, source_event_id, content_sha256, observed_category, first_seen_at, ingested_at, data_class)
    VALUES ('smoke-fixture', 1, 'evt-old', repeat('f', 64), 'OTHER', now() - interval '3 days', now() - interval '2 days', 'SYNTHETIC');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'backdated ingestion accepted'; END IF;

  INSERT INTO vie.fi_source_observations (source_id, rights_version, source_event_id, headline, content_sha256, observed_category, published_at, first_seen_at, data_class)
  VALUES ('smoke-fixture', 1, 'evt-1', 'Synthetic listing headline', repeat('1', 64), 'CEX_LISTING', now() - interval '2 minutes', now() - interval '1 minute', 'SYNTHETIC')
  RETURNING observation_id INTO obs;

  -- Idempotency: the same source event + content cannot be stored twice.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_source_observations (source_id, rights_version, source_event_id, headline, content_sha256, observed_category, first_seen_at, data_class)
    VALUES ('smoke-fixture', 1, 'evt-1', 'Synthetic listing headline', repeat('1', 64), 'CEX_LISTING', now(), 'SYNTHETIC');
  EXCEPTION WHEN unique_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'duplicate observation accepted'; END IF;

  -- Observations are append-only.
  failed := false;
  BEGIN UPDATE vie.fi_source_observations SET headline = 'edited' WHERE observation_id = obs;
  EXCEPTION WHEN SQLSTATE '55000' THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'observation edited'; END IF;

  -- Linking to an event needs DERIVE, which this grant lacks.
  INSERT INTO vie.fi_events (event_id, canonical_key, canonical_key_version) VALUES (ev, repeat('9', 64), 'event-key-v1');
  INSERT INTO vie.fi_event_versions (event_id, version, category, status, severity, source_confidence, title, time_precision, content_sha256)
  VALUES (ev, 1, 'CEX_LISTING', 'REPORTED_UNCONFIRMED', 'MEDIUM', 'SINGLE_SOURCE', 'Synthetic listing', 'UNKNOWN', repeat('8', 64));
  failed := false;
  BEGIN INSERT INTO vie.fi_event_observations (event_id, event_version, observation_id, lineage_type) VALUES (ev, 1, obs, 'ORIGINATES');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'derive without permission accepted'; END IF;

  -- CORROBORATED requires independent or primary confidence.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_event_versions (event_id, version, category, status, severity, source_confidence, title, time_precision, content_sha256)
    VALUES (ev, 2, 'CEX_LISTING', 'CORROBORATED', 'MEDIUM', 'SINGLE_SOURCE', 'Synthetic listing', 'UNKNOWN', repeat('7', 64));
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'single-source corroboration accepted'; END IF;

  -- New full grant (version 2) permits derive and display.
  INSERT INTO vie.fi_source_rights (source_id, version, status, effective_at, expires_at, can_ingest, can_store_metadata,
    can_store_headline, can_derive, can_display_title, can_display_derived, can_retain_history, terms_reference, terms_evidence_sha256, reviewer)
  VALUES ('smoke-fixture', 2, 'APPROVED', now() - interval '1 day', now() + interval '30 days', true, true, true, true, true, true, true,
    'synthetic test grant v2', repeat('b', 64), 'smoke');
  -- The old observation still cites version 1; a new observation must cite the current version 2.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_source_observations (source_id, rights_version, source_event_id, content_sha256, observed_category, first_seen_at, data_class)
    VALUES ('smoke-fixture', 1, 'evt-2', repeat('2', 64), 'OTHER', now(), 'SYNTHETIC');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'stale rights version accepted'; END IF;

  INSERT INTO vie.fi_event_observations (event_id, event_version, observation_id, lineage_type) VALUES (ev, 1, obs, 'ORIGINATES');

  -- Asset links require a VERIFIED identity; evidence must belong to the same event version.
  INSERT INTO vie.fi_assets (asset_id, symbol, name, identity_status, identity_evidence, reviewer) VALUES
    ('smoke:unverified', 'SMK', 'Smoke Unverified', 'UNVERIFIED', 'synthetic', 'smoke'),
    ('smoke:verified', 'SMV', 'Smoke Verified', 'VERIFIED', 'synthetic contract evidence', 'smoke');
  failed := false;
  BEGIN
    INSERT INTO vie.fi_event_asset_links (link_fingerprint, event_id, event_version, asset_id, relationship, mechanism, confidence)
    VALUES (repeat('6', 64), ev, 1, 'smoke:unverified', 'DIRECT', 'synthetic mechanism text', 'HIGH');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'link to unverified asset accepted'; END IF;
  INSERT INTO vie.fi_event_asset_links (link_id, link_fingerprint, event_id, event_version, asset_id, relationship, mechanism, confidence)
  VALUES (link, repeat('5', 64), ev, 1, 'smoke:verified', 'DIRECT', 'synthetic mechanism text', 'HIGH');
  INSERT INTO vie.fi_source_observations (source_id, rights_version, source_event_id, content_sha256, observed_category, first_seen_at, data_class)
  VALUES ('smoke-fixture', 2, 'evt-3', repeat('3', 64), 'OTHER', now(), 'SYNTHETIC') RETURNING observation_id INTO obs2;
  failed := false;
  BEGIN INSERT INTO vie.fi_event_asset_link_evidence (link_id, observation_id) VALUES (link, obs2);
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'unrelated evidence accepted'; END IF;
  INSERT INTO vie.fi_event_asset_link_evidence (link_id, observation_id) VALUES (link, obs);

  -- Synthetic data never reaches the product view, even with full display rights.
  IF vie.fi_event_version_display_refusal(ev, 1) <> 'synthetic_data' THEN RAISE EXCEPTION 'synthetic event must be hidden'; END IF;
  SELECT count(*) INTO n FROM vie_app.v_fi_events WHERE event_id = ev;
  IF n <> 0 THEN RAISE EXCEPTION 'synthetic event visible to product'; END IF;
  SELECT count(*) INTO n FROM vie_app.v_fi_source_coverage WHERE source_id = 'smoke-fixture';
  IF n <> 0 THEN RAISE EXCEPTION 'fixture source listed in coverage'; END IF;
  SELECT count(*) INTO n FROM vie_app.v_fi_source_coverage WHERE source_id IN ('bls-release-calendar', 'fed-board-monetary-policy') AND NOT enabled AND ingest_refusal = 'no_rights_recorded';
  IF n <> 2 THEN RAISE EXCEPTION 'coverage must report seeded sources as disabled without rights'; END IF;

  -- Ingestion runs: one running run per source; finished runs are immutable.
  INSERT INTO vie.fi_ingestion_runs (source_id, trigger_kind) VALUES ('smoke-fixture', 'test');
  failed := false;
  BEGIN INSERT INTO vie.fi_ingestion_runs (source_id, trigger_kind) VALUES ('smoke-fixture', 'test');
  EXCEPTION WHEN unique_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'concurrent runs accepted'; END IF;
  UPDATE vie.fi_ingestion_runs SET status = 'succeeded', finished_at = clock_timestamp() WHERE source_id = 'smoke-fixture';
  failed := false;
  BEGIN UPDATE vie.fi_ingestion_runs SET inserted_count = 5 WHERE source_id = 'smoke-fixture';
  EXCEPTION WHEN SQLSTATE '55000' THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'finished run edited'; END IF;

  -- Revocation (version 3) withdraws every purpose immediately.
  INSERT INTO vie.fi_source_rights (source_id, version, status, effective_at, expires_at, revoked_at, terms_reference, terms_evidence_sha256, reviewer)
  VALUES ('smoke-fixture', 3, 'REVOKED', now() - interval '1 day', now() + interval '30 days', now() - interval '1 second', 'revoked', repeat('b', 64), 'smoke');
  refusal := vie.fi_source_rights_refusal('smoke-fixture', 'DISPLAY_TITLE');
  IF refusal <> 'rights_revoked' THEN RAISE EXCEPTION 'revocation not effective: %', refusal; END IF;
END
$$;

-- The product role reads views only; base tables are not granted to it.
DO $$
DECLARE failed BOOLEAN := false;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    IF has_table_privilege('vie_product_app', 'vie.fi_source_observations', 'SELECT') THEN RAISE EXCEPTION 'product role can read observations'; END IF;
    IF has_table_privilege('vie_product_app', 'vie.fi_source_rights', 'SELECT') THEN RAISE EXCEPTION 'product role can read rights'; END IF;
    IF NOT has_table_privilege('vie_product_app', 'vie_app.v_fi_events', 'SELECT') THEN RAISE EXCEPTION 'product role cannot read v_fi_events'; END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    IF has_table_privilege('vie_engine', 'vie.fi_source_rights', 'INSERT') THEN RAISE EXCEPTION 'engine can grant rights'; END IF;
    IF has_table_privilege('vie_engine', 'vie.fi_assets', 'INSERT') THEN RAISE EXCEPTION 'engine can register assets'; END IF;
    IF has_column_privilege('vie_engine', 'vie.fi_content_sources', 'enabled', 'UPDATE') THEN RAISE EXCEPTION 'engine can enable sources'; END IF;
    IF NOT has_table_privilege('vie_engine', 'vie.fi_source_observations', 'INSERT') THEN RAISE EXCEPTION 'engine cannot append observations'; END IF;
  END IF;
END
$$;

-- SECURITY DEFINER boundary (ADR 0016 §11). These functions must stay exactly two, read-only (STABLE),
-- search_path-pinned, owned by the migration role, never executable by PUBLIC, and reachable by the product
-- role only through the vie_app views (it has no USAGE on schema vie, so it cannot call them directly).
DO $$
DECLARE n INTEGER;
BEGIN
  SELECT count(*) INTO n FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
   WHERE ns.nspname = 'vie' AND p.proname LIKE 'fi\_%' AND p.prosecdef;
  IF n <> 2 THEN RAISE EXCEPTION 'expected exactly 2 SECURITY DEFINER CFIE functions, found %', n; END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
              WHERE ns.nspname = 'vie' AND p.proname IN ('fi_source_rights_refusal', 'fi_event_version_display_refusal')
                AND (NOT p.prosecdef OR p.provolatile <> 's' OR p.prorettype <> 'text'::regtype
                     OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
                     OR pg_get_userbyid(p.proowner) IN ('vie_product_app', 'vie_engine'))) THEN
    RAISE EXCEPTION 'CFIE SECURITY DEFINER function lost its boundary (STABLE, text, pinned search_path, migration-role owner)';
  END IF;
  IF has_function_privilege('public', 'vie.fi_source_rights_refusal(text,text,timestamptz)', 'EXECUTE')
     OR has_function_privilege('public', 'vie.fi_event_version_display_refusal(uuid,integer,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC can execute a CFIE SECURITY DEFINER function';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('anon', 'authenticated')) THEN
    IF has_function_privilege('anon', 'vie.fi_source_rights_refusal(text,text,timestamptz)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'vie.fi_source_rights_refusal(text,text,timestamptz)', 'EXECUTE') THEN
      RAISE EXCEPTION 'Supabase API roles can execute a CFIE SECURITY DEFINER function';
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app')
     AND has_schema_privilege('vie_product_app', 'vie', 'USAGE') THEN
    RAISE EXCEPTION 'product role has USAGE on schema vie: it could call the DEFINER functions directly';
  END IF;
END
$$;

ROLLBACK;
