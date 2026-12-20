-- 048: market-move scope for surge explanations (Build 18).
--
-- Appends two columns to vie_app.v_fi_surge_explanations (CREATE OR REPLACE keeps existing columns and
-- grants): the surge's own price change, and a count-only summary of other scanner surges whose window
-- of the same length overlaps it. The product classifies the move as asset-specific, exchange-specific or
-- market-wide from these counts. Only surges whose market data is public (market_alert_audience) are
-- counted, so no non-public market contributes even a count. No rows are written; no grants change.

DO $pre$
BEGIN
  IF to_regclass('vie_app.v_fi_surge_explanations') IS NULL THEN
    RAISE EXCEPTION '048 requires migration 043 (vie_app.v_fi_surge_explanations)';
  END IF;
  IF to_regprocedure('vie.market_alert_audience(text,text,timestamptz)') IS NULL THEN
    RAISE EXCEPTION '048 requires vie.market_alert_audience(text,text,timestamptz)';
  END IF;
END
$pre$;

CREATE OR REPLACE VIEW vie_app.v_fi_surge_explanations AS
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
             AND vie.fi_event_version_display_refusal(ie.event_id, ie.event_version, now()) IS NOT NULL)::INTEGER AS hidden_event_count,
         s.price_change_pct,
         (SELECT jsonb_build_object(
                   'windowMinutes', s.window_minutes,
                   'sameInstrumentOtherVenues', count(DISTINCT c.venue) FILTER (WHERE c.instrument_key = upper(regexp_replace(s.symbol, '[-_/:. ]', '', 'g')) AND c.product_type = s.product_type AND c.venue <> s.venue),
                   'sameVenueOtherInstruments', count(DISTINCT c.instrument_key || '|' || c.product_type) FILTER (WHERE c.venue = s.venue AND NOT (c.instrument_key = upper(regexp_replace(s.symbol, '[-_/:. ]', '', 'g')) AND c.product_type = s.product_type)),
                   'otherInstruments', count(DISTINCT c.instrument_key || '|' || c.product_type) FILTER (WHERE NOT (c.instrument_key = upper(regexp_replace(s.symbol, '[-_/:. ]', '', 'g')) AND c.product_type = s.product_type)),
                   'venuesWithSurges', count(DISTINCT c.venue),
                   'basis', 'public-audience scanner surges whose window of the same length overlaps this one')
            FROM (SELECT x.venue, x.product_type, upper(regexp_replace(x.symbol, '[-_/:. ]', '', 'g')) AS instrument_key
                    FROM vie.volume_surge_events x
                   WHERE x.event_id <> s.event_id AND x.window_minutes = s.window_minutes
                     AND x.window_start < s.window_end AND x.window_end > s.window_start
                     AND vie.market_alert_audience(x.venue, x.product_type, now()) = 'public') c) AS market_concurrency
    FROM vie.fi_surge_investigations i
    JOIN vie.volume_surge_events s ON s.event_id = i.surge_event_id
    JOIN vie.fi_assets a ON a.asset_id = i.asset_id
   WHERE i.created_at = (SELECT max(x.created_at) FROM vie.fi_surge_investigations x WHERE x.surge_event_id = i.surge_event_id);

COMMENT ON VIEW vie_app.v_fi_surge_explanations IS
  'Retrospective fundamental context for scanner surges. causality=NOT_ESTABLISHED and directional_impact=NOT_INFERRED always. market_concurrency counts public-audience overlapping surges only (048).';

INSERT INTO vie.schema_migrations(version) VALUES ('048_surge_market_scope');
