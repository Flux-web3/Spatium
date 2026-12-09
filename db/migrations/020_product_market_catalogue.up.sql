-- Migration 020: expose a read-only, rights-scoped scanner catalogue to the product API.
-- The view intentionally omits prices, turnover, candle values and ticker fields.
-- Owner risk acceptance remains distinct from provider permission; this does not expand that scope.

CREATE OR REPLACE VIEW vie_app.v_market_catalogue AS
SELECT sm.venue,
       sm.product_type,
       sm.symbol,
       COALESCE(bars.last_success_at,sm.evaluated_through,cs.last_success_at) AS last_success_at
  FROM vie.scan_markets sm
  JOIN vie.candle_series cs ON cs.series_id = sm.series_1d_id
  LEFT JOIN LATERAL (
    SELECT max(b.fetched_at) AS last_success_at
      FROM vie.scan_bars b
     WHERE b.market_id = sm.market_id
  ) bars ON true
 WHERE sm.active = true
   AND cs.collection_enabled = true
   AND cs.forward_evaluation_enabled = true
   AND cs.source_kind = 'exchange_rest'
   AND cs.venue IN ('binance','bybit')
   AND cs.product_type IN ('spot','linear_perpetual');

REVOKE ALL ON vie_app.v_market_catalogue FROM PUBLIC;
GRANT SELECT ON vie_app.v_market_catalogue TO vie_product_app;

COMMENT ON VIEW vie_app.v_market_catalogue IS
  'Read-only scanner universe for product catalogue/watchlists. Symbol metadata only; excludes prices, turnover and candle data.';

INSERT INTO vie.schema_migrations(version) VALUES ('020_product_market_catalogue');
