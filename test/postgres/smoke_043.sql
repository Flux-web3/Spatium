-- Smoke for migration 043 (CFIE crosswalk, surge investigations, event studies). Transactional and
-- rolled back. Every row is a SYNTHETIC test fixture; no real surge, grant or market data is created.
BEGIN;

DO $$
DECLARE
  mk INTEGER; mk_perp INTEGER;
  cw UUID; cw2 UUID;
  surge UUID := gen_random_uuid();
  late_surge UUID := gen_random_uuid();
  ev UUID := gen_random_uuid();
  ev_late UUID := gen_random_uuid();
  obs UUID; obs_late UUID;
  inv UUID := gen_random_uuid();
  t_move TIMESTAMPTZ;
  failed BOOLEAN;
  n INTEGER;
  v_events JSONB;
  v_hidden INTEGER;
BEGIN
  INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', 'FISMOKEUSDT', 'FISMOKE') RETURNING market_id INTO mk;
  INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('bybit', 'linear_perpetual', 'FISMOKEUSDT', 'FISMOKE') RETURNING market_id INTO mk_perp;

  INSERT INTO vie.fi_assets (asset_id, symbol, name, identity_status, identity_evidence, reviewer) VALUES
    ('smoke:fismoke', 'FISMOKE', 'Synthetic smoke asset', 'VERIFIED', 'synthetic fixture', 'smoke'),
    ('smoke:other', 'OTHERX', 'Synthetic other asset', 'VERIFIED', 'synthetic fixture', 'smoke'),
    ('smoke:unverified', 'FISMOKE', 'Synthetic unverified', 'UNVERIFIED', 'synthetic fixture', 'smoke');

  -- Crosswalk guards: unverified asset, product mismatch and ticker mismatch are refused.
  failed := false;
  BEGIN INSERT INTO vie.fi_asset_market_crosswalk (asset_id, market_id, relationship, verification_status, evidence_url, evidence_sha256, reviewer, valid_from)
        VALUES ('smoke:unverified', mk, 'SAME_ASSET_SPOT', 'VERIFIED', 'https://example.invalid/e', repeat('a', 64), 'smoke', now() - interval '1 day');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'crosswalk to unverified asset accepted'; END IF;
  failed := false;
  BEGIN INSERT INTO vie.fi_asset_market_crosswalk (asset_id, market_id, relationship, verification_status, evidence_url, evidence_sha256, reviewer, valid_from)
        VALUES ('smoke:fismoke', mk, 'SAME_ASSET_PERPETUAL', 'VERIFIED', 'https://example.invalid/e', repeat('a', 64), 'smoke', now() - interval '1 day');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'perpetual relationship on spot market accepted'; END IF;
  failed := false;
  BEGIN INSERT INTO vie.fi_asset_market_crosswalk (asset_id, market_id, relationship, verification_status, evidence_url, evidence_sha256, reviewer, valid_from)
        VALUES ('smoke:other', mk, 'SAME_ASSET_SPOT', 'VERIFIED', 'https://example.invalid/e', repeat('a', 64), 'smoke', now() - interval '1 day');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'ticker-mismatched crosswalk accepted'; END IF;

  INSERT INTO vie.fi_asset_market_crosswalk (asset_id, market_id, relationship, verification_status, evidence_url, evidence_sha256, reviewer, valid_from)
  VALUES ('smoke:fismoke', mk, 'SAME_ASSET_SPOT', 'VERIFIED', 'https://example.invalid/e', repeat('a', 64), 'smoke', now() - interval '1 day')
  RETURNING crosswalk_id INTO cw;
  SELECT count(*) INTO n FROM vie.fi_market_crosswalks_at(mk, now(), clock_timestamp());
  IF n <> 1 THEN RAISE EXCEPTION 'expected one crosswalk, got %', n; END IF;

  -- Fundamental evidence (synthetic source with full rights, so the display gate must still hide it).
  INSERT INTO vie.fi_content_sources (source_id, display_name, source_class) VALUES ('smoke-fixture-42', 'Smoke fixture', 'SYNTHETIC_FIXTURE');
  INSERT INTO vie.fi_source_rights (source_id, version, status, effective_at, expires_at, can_ingest, can_store_metadata, can_store_headline,
    can_derive, can_display_title, can_display_derived, can_retain_history, terms_reference, terms_evidence_sha256, reviewer)
  VALUES ('smoke-fixture-42', 1, 'APPROVED', now() - interval '1 day', now() + interval '1 day', true, true, true, true, true, true, true,
    'synthetic', repeat('b', 64), 'smoke');
  UPDATE vie.fi_content_sources SET enabled = true, enabled_changed_by = 'smoke' WHERE source_id = 'smoke-fixture-42';
  INSERT INTO vie.fi_source_observations (source_id, rights_version, source_event_id, headline, content_sha256, observed_category, published_at, first_seen_at, data_class)
  VALUES ('smoke-fixture-42', 1, 'e1', 'Synthetic listing', repeat('1', 64), 'CEX_LISTING', clock_timestamp() - interval '1 minute', clock_timestamp(), 'SYNTHETIC')
  RETURNING observation_id INTO obs;
  INSERT INTO vie.fi_events (event_id, canonical_key, canonical_key_version) VALUES (ev, repeat('9', 64), 'event-key-v1');
  INSERT INTO vie.fi_event_versions (event_id, version, category, status, severity, source_confidence, title, time_precision, content_sha256)
  VALUES (ev, 1, 'CEX_LISTING', 'REPORTED_UNCONFIRMED', 'MEDIUM', 'SINGLE_SOURCE', 'Synthetic listing', 'UNKNOWN', repeat('8', 64));
  INSERT INTO vie.fi_event_observations (event_id, event_version, observation_id, lineage_type) VALUES (ev, 1, obs, 'ORIGINATES');
  INSERT INTO vie.fi_event_asset_links (link_fingerprint, event_id, event_version, asset_id, relationship, mechanism, confidence)
  VALUES (repeat('5', 64), ev, 1, 'smoke:fismoke', 'DIRECT', 'synthetic listing mechanism', 'HIGH');

  -- The move starts after the evidence was recorded; the surge window closes before the investigation.
  PERFORM pg_sleep(0.02);
  t_move := clock_timestamp();
  INSERT INTO vie.volume_surge_events (event_id, market_id, venue, product_type, symbol, window_start, window_end, window_turnover, baseline_turnover,
    multiple, severity, price_open, price_close, price_change_pct, baseline_days, settings, detected_at)
  VALUES (surge, mk, 'binance', 'spot', 'FISMOKEUSDT', t_move, t_move + interval '10 milliseconds', 500, 100, 5, 'high', 1, 1.1, 10, 7, '{}'::jsonb,
    t_move + interval '10 milliseconds');
  PERFORM pg_sleep(0.02);

  -- Evidence recorded after the move start (published after move).
  INSERT INTO vie.fi_source_observations (source_id, rights_version, source_event_id, headline, content_sha256, observed_category, published_at, first_seen_at, data_class)
  VALUES ('smoke-fixture-42', 1, 'e2', 'Synthetic late report', repeat('2', 64), 'OTHER', clock_timestamp(), clock_timestamp(), 'SYNTHETIC')
  RETURNING observation_id INTO obs_late;
  INSERT INTO vie.fi_events (event_id, canonical_key, canonical_key_version) VALUES (ev_late, repeat('7', 64), 'event-key-v1');
  INSERT INTO vie.fi_event_versions (event_id, version, category, status, severity, source_confidence, title, time_precision, content_sha256)
  VALUES (ev_late, 1, 'OTHER', 'REPORTED_UNCONFIRMED', 'LOW', 'SINGLE_SOURCE', 'Synthetic late report', 'UNKNOWN', repeat('6', 64));
  INSERT INTO vie.fi_event_observations (event_id, event_version, observation_id, lineage_type) VALUES (ev_late, 1, obs_late, 'ORIGINATES');
  INSERT INTO vie.fi_event_asset_links (link_fingerprint, event_id, event_version, asset_id, relationship, mechanism, confidence)
  VALUES (repeat('4', 64), ev_late, 1, 'smoke:fismoke', 'INDIRECT', 'synthetic late mechanism', 'LOW');

  -- Causality and direction cannot be asserted.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_surge_investigations (surge_event_id, market_id, crosswalk_id, asset_id, methodology_version, move_started_at, observed_at,
      attribution_as_of, status, causality, event_count, potential_catalyst_count, source_policy_versions, input_metrics, attribution_hash)
    VALUES (surge, mk, cw, 'smoke:fismoke', 'cfie-surge-v1', t_move, t_move + interval '10 milliseconds', clock_timestamp(),
      'POTENTIAL_CATALYST_CANDIDATE', 'ESTABLISHED', 1, 1, '[]', '{}', repeat('3', 64));
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'causality claim accepted'; END IF;

  -- A crosswalk for the wrong market is refused.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_surge_investigations (surge_event_id, market_id, crosswalk_id, asset_id, methodology_version, move_started_at, observed_at,
      attribution_as_of, status, event_count, potential_catalyst_count, source_policy_versions, input_metrics, attribution_hash)
    VALUES (surge, mk_perp, cw, 'smoke:fismoke', 'cfie-surge-v1', t_move, t_move + interval '10 milliseconds', clock_timestamp(),
      'NO_MATCHING_EVENT_CONTEXT', 0, 0, '[]', '{}', repeat('3', 64));
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'investigation on mismatched market accepted'; END IF;

  INSERT INTO vie.fi_surge_investigations (investigation_id, surge_event_id, market_id, crosswalk_id, asset_id, methodology_version, move_started_at, observed_at,
    attribution_as_of, status, event_count, potential_catalyst_count, source_policy_versions, input_metrics, attribution_hash)
  VALUES (inv, surge, mk, cw, 'smoke:fismoke', 'cfie-surge-v1', t_move, t_move + interval '10 milliseconds', clock_timestamp(),
    'POTENTIAL_CATALYST_CANDIDATE', 2, 1, '[]', '{"multiple":5}', repeat('3', 64));

  -- Known-before-move is accepted only for evidence recorded before the move.
  INSERT INTO vie.fi_surge_investigation_events (investigation_id, event_id, event_version, tier, timing, relationship, link_confidence,
    first_published_at, first_seen_at, version_recorded_at, link_recorded_at)
  SELECT inv, ev, 1, 'POTENTIAL_CATALYST', 'SCANNER_KNOWN_BEFORE_MOVE', 'DIRECT', 'HIGH', o.published_at, o.first_seen_at, v.recorded_at, l.recorded_at
    FROM vie.fi_event_versions v JOIN vie.fi_event_asset_links l ON l.event_id = v.event_id AND l.event_version = v.version
    JOIN vie.fi_source_observations o ON o.observation_id = obs
   WHERE v.event_id = ev;
  failed := false;
  BEGIN
    INSERT INTO vie.fi_surge_investigation_events (investigation_id, event_id, event_version, tier, timing, relationship, link_confidence,
      first_published_at, first_seen_at, version_recorded_at, link_recorded_at)
    SELECT inv, ev_late, 1, 'POTENTIAL_CATALYST', 'SCANNER_KNOWN_BEFORE_MOVE', 'INDIRECT', 'LOW', o.published_at, o.first_seen_at, v.recorded_at, l.recorded_at
      FROM vie.fi_event_versions v JOIN vie.fi_event_asset_links l ON l.event_id = v.event_id AND l.event_version = v.version
      JOIN vie.fi_source_observations o ON o.observation_id = obs_late
     WHERE v.event_id = ev_late;
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'late evidence labelled known-before-move'; END IF;
  INSERT INTO vie.fi_surge_investigation_events (investigation_id, event_id, event_version, tier, timing, relationship, link_confidence,
    first_published_at, first_seen_at, version_recorded_at, link_recorded_at)
  SELECT inv, ev_late, 1, 'PUBLISHED_AFTER_MOVE_CONTEXT', 'PUBLISHED_AFTER_MOVE', 'INDIRECT', 'LOW', o.published_at, o.first_seen_at, v.recorded_at, l.recorded_at
    FROM vie.fi_event_versions v JOIN vie.fi_event_asset_links l ON l.event_id = v.event_id AND l.event_version = v.version
    JOIN vie.fi_source_observations o ON o.observation_id = obs_late
   WHERE v.event_id = ev_late;

  -- Investigations are append-only.
  failed := false;
  BEGIN UPDATE vie.fi_surge_investigations SET status = 'RELATED_CONTEXT_ONLY' WHERE investigation_id = inv;
  EXCEPTION WHEN SQLSTATE '55000' THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'investigation edited'; END IF;

  -- The explanation view exists for the surge but hides synthetic events (counted, not dropped).
  SELECT events, hidden_event_count INTO v_events, v_hidden FROM vie_app.v_fi_surge_explanations WHERE surge_event_id = surge;
  IF v_events IS NULL THEN RAISE EXCEPTION 'explanation row missing'; END IF;
  IF jsonb_array_length(v_events) <> 0 OR v_hidden <> 2 THEN RAISE EXCEPTION 'synthetic events must be hidden and counted (got %, %)', v_events, v_hidden; END IF;
  SELECT count(*) INTO n FROM vie_app.v_fi_surge_explanations WHERE surge_event_id = surge AND causality = 'NOT_ESTABLISHED' AND directional_impact = 'NOT_INFERRED';
  IF n <> 1 THEN RAISE EXCEPTION 'explanation labels missing'; END IF;

  -- Retiring the crosswalk blocks further investigations (identity no longer established).
  INSERT INTO vie.fi_asset_market_crosswalk_retirements (crosswalk_id, reason, evidence_url, evidence_sha256, reviewer)
  VALUES (cw, 'synthetic retirement for smoke', 'https://example.invalid/r', repeat('c', 64), 'smoke');
  PERFORM pg_sleep(0.01);
  INSERT INTO vie.volume_surge_events (event_id, market_id, venue, product_type, symbol, rule_id, window_start, window_end, window_turnover, baseline_turnover,
    multiple, severity, price_open, price_close, price_change_pct, baseline_days, settings)
  VALUES (late_surge, mk, 'binance', 'spot', 'FISMOKEUSDT', 'smoke_rule', clock_timestamp() - interval '5 milliseconds', clock_timestamp() - interval '1 millisecond', 500, 100, 5, 'high', 1, 1.1, 10, 7, '{}'::jsonb);
  failed := false;
  BEGIN
    INSERT INTO vie.fi_surge_investigations (surge_event_id, market_id, crosswalk_id, asset_id, methodology_version, move_started_at, observed_at,
      attribution_as_of, status, event_count, potential_catalyst_count, source_policy_versions, input_metrics, attribution_hash)
    SELECT late_surge, mk, cw, 'smoke:fismoke', 'cfie-surge-v1', s.window_start, s.window_end, clock_timestamp(),
      'NO_MATCHING_EVENT_CONTEXT', 0, 0, '[]', '{}', repeat('2', 64)
      FROM vie.volume_surge_events s WHERE s.event_id = late_surge;
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'investigation with retired crosswalk accepted'; END IF;

  -- Event studies on venue data require a passing market-data entitlement; synthetic studies are labelled.
  failed := false;
  BEGIN
    INSERT INTO vie.fi_event_study_runs (study_fingerprint, methodology_version, asset_id, event_id, event_version, market_id, crosswalk_id,
      market_entitlement_id, source_policy_versions, data_class, timeframe, event_anchor_at, anchor_basis, window_spec, quality)
    VALUES (repeat('d', 64), 'cfie-event-study-v1', 'smoke:fismoke', ev, 1, mk, cw, NULL, '[]', 'VENUE_API', '15m', t_move, 'FIRST_SEEN', '{}', '{}');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION 'venue study without entitlement accepted'; END IF;
  failed := false;
  BEGIN
    INSERT INTO vie.fi_event_study_runs (study_fingerprint, methodology_version, asset_id, event_id, event_version, market_id, crosswalk_id,
      source_policy_versions, data_class, timeframe, event_anchor_at, anchor_basis, window_spec, quality)
    VALUES (repeat('e', 64), 'cfie-event-study-v1', 'smoke:fismoke', ev, 1, mk, cw, '[]', 'SYNTHETIC', '4h', t_move, 'FIRST_SEEN', '{}', '{}');
  EXCEPTION WHEN check_violation THEN failed := true; END;
  IF NOT failed THEN RAISE EXCEPTION '4h study accepted'; END IF;
  INSERT INTO vie.fi_event_study_runs (study_fingerprint, methodology_version, asset_id, event_id, event_version, market_id, crosswalk_id,
    source_policy_versions, data_class, timeframe, event_anchor_at, anchor_basis, window_spec, quality)
  VALUES (repeat('f', 64), 'cfie-event-study-v1', 'smoke:fismoke', ev, 1, mk, cw, '[]', 'SYNTHETIC', '15m', t_move, 'FIRST_SEEN', '{}', '{}');
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    IF has_table_privilege('vie_product_app', 'vie.fi_surge_investigations', 'SELECT') THEN RAISE EXCEPTION 'product role reads investigations directly'; END IF;
    IF has_table_privilege('vie_product_app', 'vie.fi_event_study_runs', 'SELECT') THEN RAISE EXCEPTION 'product role reads research studies'; END IF;
    IF NOT has_table_privilege('vie_product_app', 'vie_app.v_fi_surge_explanations', 'SELECT') THEN RAISE EXCEPTION 'product role cannot read explanations'; END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    IF has_table_privilege('vie_engine', 'vie.fi_asset_market_crosswalk', 'INSERT') THEN RAISE EXCEPTION 'engine can create crosswalks'; END IF;
  END IF;
END
$$;

-- The product role must be able to read every fundamentals view with rows present: the views evaluate rights
-- functions per row, so a missing EXECUTE grant or an invoker-rights table read fails here, not in production.
SET LOCAL ROLE vie_product_app;
SELECT count(*) AS sources, count(ingest_refusal) AS refused, count(display_refusal) AS hidden FROM vie_app.v_fi_source_coverage;
SELECT count(*) AS visible_events FROM vie_app.v_fi_events;
SELECT count(*) AS visible_links FROM vie_app.v_fi_event_assets;
SELECT count(*) AS explanations, count(market_audience) AS audience, coalesce(sum(hidden_event_count), 0) AS hidden,
       coalesce(sum(jsonb_array_length(events)), 0) AS shown FROM vie_app.v_fi_surge_explanations;
DO $$
BEGIN
  IF (SELECT count(*) FROM vie_app.v_fi_surge_explanations) = 0 THEN RAISE EXCEPTION 'expected explanation rows to exercise the view'; END IF;
END
$$;
RESET ROLE;

ROLLBACK;
