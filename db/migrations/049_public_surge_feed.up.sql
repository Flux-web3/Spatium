-- 049: a public, bounded volume-surge feed for the Mini App dashboard and /surges (Build 20).
--
-- vie_app.v_public_volume_surges exposes only what grouped Telegram alerts already carry (venue, product,
-- symbol, window, multiple, severity, price change, turnover, detection time) for surges detected in the
-- last 48 hours on markets whose data may be shown to everyone (vie.market_alert_audience = 'public').
-- It adds the latest fundamental-investigation status of each surge; the product shows that status only
-- to users for whom surge context is enabled. No rows are written; vie_product_app gets SELECT only.

DO $pre$
BEGIN
  IF to_regclass('vie.fi_surge_investigations') IS NULL THEN RAISE EXCEPTION '049 requires migration 043'; END IF;
  IF to_regprocedure('vie.market_alert_audience(text,text,timestamptz)') IS NULL THEN RAISE EXCEPTION '049 requires vie.market_alert_audience'; END IF;
END
$pre$;

CREATE VIEW vie_app.v_public_volume_surges AS
  SELECT s.event_id, s.venue, s.product_type, s.symbol, s.window_minutes, s.window_start, s.window_end,
         s.multiple, s.severity, s.price_change_pct, s.window_turnover, s.detected_at,
         (SELECT i.status FROM vie.fi_surge_investigations i
           WHERE i.surge_event_id = s.event_id ORDER BY i.created_at DESC LIMIT 1) AS investigation_status
    FROM vie.volume_surge_events s
   WHERE s.detected_at >= now() - interval '48 hours'
     AND vie.market_alert_audience(s.venue, s.product_type, now()) = 'public';
COMMENT ON VIEW vie_app.v_public_volume_surges IS
  'Public-audience scanner surges detected in the last 48 hours (049). Not a signal; causality of any attached context is NOT_ESTABLISHED.';

REVOKE ALL ON vie_app.v_public_volume_surges FROM PUBLIC;
DO $g$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    GRANT SELECT ON vie_app.v_public_volume_surges TO vie_product_app;
  END IF;
END
$g$;

INSERT INTO vie.schema_migrations(version) VALUES ('049_public_surge_feed');
