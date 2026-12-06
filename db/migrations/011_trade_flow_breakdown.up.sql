-- SPATIUM migration 011: exact aggressor (taker-side) breakdown per one-minute
-- trade-derived aggregate. Before this, a window with any unknown-side trade
-- dropped BOTH known sides (taker_buy/sell = NULL) and kept no unknown total.
-- Additive. Rows written before 011 keep aggressor_classification_status NULL
-- ("not recorded by this aggregation version"), never zero.
ALTER TABLE vie.market_aggregates_1m
  ADD COLUMN aggressor_classification_status TEXT
    CHECK (aggressor_classification_status IS NULL OR aggressor_classification_status IN ('not_reported', 'partial', 'complete')),
  ADD COLUMN aggressor_buy_quote_turnover NUMERIC CHECK (aggressor_buy_quote_turnover IS NULL OR aggressor_buy_quote_turnover >= 0),
  ADD COLUMN aggressor_sell_quote_turnover NUMERIC CHECK (aggressor_sell_quote_turnover IS NULL OR aggressor_sell_quote_turnover >= 0),
  ADD COLUMN aggressor_unknown_quote_turnover NUMERIC CHECK (aggressor_unknown_quote_turnover IS NULL OR aggressor_unknown_quote_turnover >= 0),
  ADD COLUMN aggressor_buy_trade_count BIGINT CHECK (aggressor_buy_trade_count IS NULL OR aggressor_buy_trade_count >= 0),
  ADD COLUMN aggressor_sell_trade_count BIGINT CHECK (aggressor_sell_trade_count IS NULL OR aggressor_sell_trade_count >= 0),
  ADD COLUMN aggressor_unknown_trade_count BIGINT CHECK (aggressor_unknown_trade_count IS NULL OR aggressor_unknown_trade_count >= 0),
  ADD COLUMN duplicate_event_count INTEGER CHECK (duplicate_event_count IS NULL OR duplicate_event_count >= 0),
  -- Explicitly two-valued: COALESCE(..., false) makes the result TRUE or FALSE, never UNKNOWN. A CHECK accepts UNKNOWN,
  -- so without it a NULL anywhere could let a malformed row through. Inside, every reported component is also required
  -- to be NOT NULL before any arithmetic or comparison.
  ADD CONSTRAINT market_aggregates_aggressor_breakdown_consistent CHECK (COALESCE(
    -- Pre-011 (legacy) rows: no breakdown recorded; the feature layer reports them as not_reported, never as zero.
    (aggressor_classification_status IS NULL
      AND aggressor_buy_quote_turnover IS NULL AND aggressor_sell_quote_turnover IS NULL AND aggressor_unknown_quote_turnover IS NULL
      AND aggressor_buy_trade_count IS NULL AND aggressor_sell_trade_count IS NULL AND aggressor_unknown_trade_count IS NULL)
    OR (
      aggressor_classification_status = 'not_reported'
      AND aggressor_buy_quote_turnover IS NULL AND aggressor_sell_quote_turnover IS NULL AND aggressor_unknown_quote_turnover IS NULL
      AND aggressor_buy_trade_count IS NULL AND aggressor_sell_trade_count IS NULL AND aggressor_unknown_trade_count IS NULL
    )
    OR (
      aggressor_classification_status IN ('partial', 'complete')
      AND provenance = 'trade_derived'
      AND quote_turnover IS NOT NULL AND trade_count IS NOT NULL
      AND aggressor_buy_quote_turnover IS NOT NULL AND aggressor_sell_quote_turnover IS NOT NULL AND aggressor_unknown_quote_turnover IS NOT NULL
      AND aggressor_buy_trade_count IS NOT NULL AND aggressor_sell_trade_count IS NOT NULL AND aggressor_unknown_trade_count IS NOT NULL
      AND aggressor_buy_quote_turnover + aggressor_sell_quote_turnover + aggressor_unknown_quote_turnover = quote_turnover
      AND aggressor_buy_trade_count + aggressor_sell_trade_count + aggressor_unknown_trade_count = trade_count
      AND (
        -- complete: nothing unclassified, by count AND by amount; the legacy taker columns are both present and carry
        -- exactly the known buy/sell split.
        (aggressor_classification_status = 'complete'
          AND aggressor_unknown_trade_count = 0 AND aggressor_unknown_quote_turnover = 0
          AND taker_buy_quote_turnover IS NOT NULL AND taker_sell_quote_turnover IS NOT NULL
          AND taker_buy_quote_turnover = aggressor_buy_quote_turnover AND taker_sell_quote_turnover = aggressor_sell_quote_turnover)
        OR
        -- partial: at least one trade with an unknown aggressor side. Its turnover may be zero: an unknown trade is
        -- classified by count, never inferred away from a zero amount. The legacy complete-only taker columns are both NULL.
        (aggressor_classification_status = 'partial'
          AND aggressor_unknown_trade_count > 0
          AND taker_buy_quote_turnover IS NULL AND taker_sell_quote_turnover IS NULL)
      )
    ),
    false));

INSERT INTO vie.schema_migrations (version) VALUES ('011_trade_flow_breakdown');
