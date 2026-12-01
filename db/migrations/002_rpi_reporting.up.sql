-- Preserve exchange-reported retail price improvement (RPI) classification.
-- Existing/candle-derived aggregates default to not_reported, never to zero RPI.
ALTER TABLE vie.market_aggregates_1m
  ADD COLUMN rpi_classification_status TEXT NOT NULL DEFAULT 'not_reported'
    CHECK (rpi_classification_status IN ('not_reported', 'partial', 'complete')),
  ADD COLUMN rpi_quote_turnover NUMERIC,
  ADD COLUMN non_rpi_quote_turnover NUMERIC,
  ADD COLUMN rpi_unclassified_quote_turnover NUMERIC,
  ADD CONSTRAINT market_aggregates_rpi_values_nonnegative CHECK (
    (rpi_quote_turnover IS NULL OR rpi_quote_turnover >= 0)
    AND (non_rpi_quote_turnover IS NULL OR non_rpi_quote_turnover >= 0)
    AND (rpi_unclassified_quote_turnover IS NULL OR rpi_unclassified_quote_turnover >= 0)
  ),
  ADD CONSTRAINT market_aggregates_rpi_breakdown_consistent CHECK (
    (
      rpi_classification_status = 'not_reported'
      AND rpi_quote_turnover IS NULL
      AND non_rpi_quote_turnover IS NULL
      AND rpi_unclassified_quote_turnover IS NULL
    )
    OR
    (
      rpi_classification_status IN ('partial', 'complete')
      AND provenance = 'trade_derived'
      AND quote_turnover IS NOT NULL
      AND rpi_quote_turnover IS NOT NULL
      AND non_rpi_quote_turnover IS NOT NULL
      AND rpi_unclassified_quote_turnover IS NOT NULL
      AND rpi_quote_turnover + non_rpi_quote_turnover + rpi_unclassified_quote_turnover = quote_turnover
      AND (
        (rpi_classification_status = 'complete' AND rpi_unclassified_quote_turnover = 0)
        OR
        (rpi_classification_status = 'partial' AND rpi_unclassified_quote_turnover > 0)
      )
    )
  );
