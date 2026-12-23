-- 048 down: restore the 043 definition of vie_app.v_fi_surge_explanations (drop + recreate, since
-- CREATE OR REPLACE cannot remove columns) and its grant.
DROP VIEW vie_app.v_fi_surge_explanations;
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
REVOKE ALL ON vie_app.v_fi_surge_explanations FROM PUBLIC;
DO $g$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    GRANT SELECT ON vie_app.v_fi_surge_explanations TO vie_product_app;
  END IF;
END
$g$;
DELETE FROM vie.schema_migrations WHERE version = '048_surge_market_scope';
